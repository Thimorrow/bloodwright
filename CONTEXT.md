# Architecture

The executable built from [main.blood](main.blood) owns one browser. The browser has separate renderer processes. The connection is a private pair of pipes. There is no public debug port. Two Chromium modes differ: `launch({ args: ['--remote-debugging-port=PORT'] })` also opens a loopback port for a test, and `connectOverCDP` uses a browser that another process owns.

| Layer | Entry point | Responsibility |
| --- | --- | --- |
| Commands | [pw](pw) | Build, install, test and compare |
| Test scheduling | [runner/main.blood](runner/main.blood) | Discovery, filters, attempts, timeout and reports |
| Test callbacks | [client/spec-host.mjs](client/spec-host.mjs), [client/spec-worker.mjs](client/spec-worker.mjs) | Load user TypeScript and inject fixtures |
| Compatibility client | [client/index.js](client/index.js) | Browser, context, page and locator interfaces |
| Standard I/O | [driver.blood](driver.blood) | Serialized commands and replies |
| Agent tools | [agent.blood](agent.blood), [mcp.blood](mcp.blood), [mcp_reference.blood](mcp_reference.blood) | Batch commands and optional local MCP tools with inline results |
| Context tracing | [tracing.blood](tracing.blood), [trace_actions.blood](trace_actions.blood) and [client/tracing.js](client/tracing.js) | Record actions, caller locations, snapshots and network resources by browser context |
| Chromium tracing | [performance_trace.blood](performance_trace.blood) | Start and drain a CDP performance trace independently of context archives |
| Video | [video.blood](video.blood) and [client/video.js](client/video.js) | Pass acknowledged screencast frames to the client, which runs one ffmpeg process per recorded page |
| Protocols | [browser.blood](browser.blood) and [engines.blood](engines.blood) | CDP, Firefox Juggler and WebKit Inspector |
| Default contexts | [attach.blood](attach.blood) and [client/attachment.js](client/attachment.js) | Persistent profiles, debugging ports and existing pages of a connected browser |
| Browser servers | [client/browser-server.js](client/browser-server.js), [client/shared-relay.js](client/shared-relay.js) and [client/run-server.mjs](client/run-server.mjs) | Relay WebSocket clients to a browser, coordinate clients that share contexts, and start one browser per client |
| CDP socket | [client/cdp-transport.mjs](client/cdp-transport.mjs) | Copy frames between the driver's pipe and one loopback WebSocket |
| Interaction | [actions.blood](actions.blood) | Wait for actionable elements and send trusted input |
| Network | [network.blood](network.blood), [client/network.js](client/network.js) and [client/routes.js](client/routes.js) | Intercept requests in each engine, pair redirect events and expose responses |
| Client certificates | [client/client-certificates.js](client/client-certificates.js) and [client/proxy-connect.js](client/proxy-connect.js) | Run one loopback SOCKS proxy per context that verifies servers and adds the certificate of the matching origin |
| HTTP client | [api/](api/) and [client/api.js](client/api.js) | Make API requests and exchange cookie updates with a browser context |

The inline runner connects to local Chromium servers over loopback WebSockets (ws or wss with an explicit port). The handshake carries the server's browser ID and any diagnostic headers. Each connected client owns its contexts and disconnects without shutting down the server. UI mode streams step boundaries and completed DOM snapshots through the inline worker journal. Navigation snapshots wait for the requested load state.

A CDP connection reads the frame tree of each existing page because its frames may have loaded before the connection opened.

Chromium tabs use focus emulation so that background pages can run the animation frames needed for actionability checks. Closing a context accepts pending beforeunload dialogs so Chromium can finish the unload during teardown.

Each TypeScript test gets an isolated context. A context can contain multiple tabs sharing storage. Page helpers are tied to the document and must be invalidated at navigation; the hot path injects only the core DOM probe and loads highlight/multi-language codegen helpers on demand. Browser messages can interleave with command results; on POSIX hosts, the browser writes to a private FIFO and the driver waits for it and its standard input in one poll, without reader threads. The Chromium path associates completion with the correct navigation loader.

The `bench/` dependency tree is for tools and upstream comparisons. It is separate from the driver. To compare the implementations use the [benchmark guide](bench/README.md).

## Electron conformance

The Electron adapter is private to the upstream test host. It runs the pinned
`tests/electron/electronTest.ts` fixtures, including their packaged-app copies.
The fixture launches a local Electron executable with a fresh profile,
`--enable-sandbox` and ephemeral loopback inspector ports. The Node inspector
runs trusted main-process callbacks. Blood owns the renderer connection,
default context, page events, input, downloads and trace recording. The
trace fixture opens saved archives in a separate sandboxed window using the
inline UI renderer. Named trace exports also retain the trace and network
streams in the supplied traces directory.

Use Node 25.9.0, Blood 0.0.26, the reference checkout at Playwright v1.66.1
and its locked Electron 42.11.16 package and matching binary under
`.reference/playwright/node_modules/electron`. The package needs its installed
`path.txt` and `dist` directory. Linux requires a display and working Chromium
sandbox. Video recording requires FFmpeg build 1013. Run from the repository root
after installing the reference dependencies and building with `./pw build`.

```sh
export BLOOD_NO_VERDICT_CACHE=1
node --test tools/reference-electron-test.mjs
for suite in app window packaged webcontentsview tracing; do
  python3 tools/conformance.py --browser chromium --workers 1 --timeout 15000 \
    --report "electron-$suite" "electron/electron-$suite.spec.ts"
done
```

The Chromium label selects the CDP backend. Electron supplies the actual
Chromium build. Initial WebContents must load a document within the launch
timeout. The adapter rejects application arguments beginning with a dash.

## Trace archives

Start a browser context trace with `context.tracing.start({ snapshots: true })` and export it with `context.tracing.stop({ path: 'trace.zip' })`. Set `tracesDir` on browser launch and pass a file name in `start({ name })` or `startChunk({ name })` to locate the intermediate files. Relative directories resolve from the client working directory. Names must be single file names. Console events can remain buffered until an action completes or the trace is exported.

Each chunk owns its action IDs, stacks, screenshots, ARIA snapshots and stylesheet overrides. Network resources persist across chunks in the same tracing session. WebSocket messages are stored as complete JSON lines. A wait that started in a previous chunk cannot finish an action in the current chunk.

API requests have an independent recorder. Use `request.tracing.start({ snapshots: true })` and `request.tracing.stop({ path: 'api.zip' })` for standalone requests or the request context attached to a browser context. The client shares the native HTTP exchange with HAR recording and writes separate archives. API tracing supports start and stop with an optional title and network snapshots.

Treat archives and intermediate files as sensitive. They can contain source paths, page text, keyboard insertions, console output, HTTP headers and bodies, and WebSocket payloads.

## Chromium extension conformance

The two extension suites use the extension built from the pinned Playwright checkout. From the repository root, install the pinned development dependencies with `npm ci --prefix .reference/playwright --ignore-scripts` and build with `(cd .reference/playwright/packages/extension && ../../node_modules/.bin/vite build --app)`. Set `CHROMIUM` to the full Chromium build and `BLOOD_FFMPEG` to the pinned ffmpeg executable for video. Run `python3 tools/conformance.py --browser chromium --workers 1 --timeout 20000 --report extcli extension/cli` and repeat with `--report extension extension/extension`.

The reference host uses a new temporary profile per test. It checks the extension copy against the build, allowing the fixture to vary the manifest version. The browser starts through Blood with its sandbox enabled. The upstream Chrome stub only opens the approval page in that running fixture. The profile argument tests use the upstream recorder without launching another browser.

The CLI and MCP share a loopback WebSocket transport in [tools/extension-transport.mjs](tools/extension-transport.mjs). The extension opens the connection after the test selects tabs and clicks Allow. Blood uses the sessions the extension announces for those tabs. Closing the approval page ends the attempt. A retry requires fresh approval. WebM recording uses the approved tab's screencast frames and the existing client encoder.

This integration is confined to the reference fixtures. Personal profiles, credential-based attachment, token management, session restoration and arbitrary Playwright script execution are outside this mode.
