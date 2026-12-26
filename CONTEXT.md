# Architecture

The executable built from [main.blood](main.blood) owns one browser. The browser has separate renderer processes. The connection is a private pair of pipes. There is no public debug port. Two Chromium modes differ: `launch({ args: ['--remote-debugging-port=PORT'] })` also opens a loopback port for a test, and `connectOverCDP` uses a browser that another process owns.

| Layer | Entry point | Responsibility |
| --- | --- | --- |
| Commands | [pw](pw) | Build, install, test and compare |
| Test scheduling | [runner/main.blood](runner/main.blood) | Discovery, filters, attempts, timeout and reports |
| Test callbacks | [client/spec-host.mjs](client/spec-host.mjs) | Load user TypeScript and inject fixtures |
| Compatibility client | [client/index.js](client/index.js) | Browser, context, page and locator interfaces |
| Standard I/O | [driver.blood](driver.blood) | Serialized commands and replies |
| Agent tools | [agent.blood](agent.blood), [mcp.blood](mcp.blood), [mcp_reference.blood](mcp_reference.blood) | Batch commands and optional local MCP tools with inline results |
| Chromium tracing | [performance_trace.blood](performance_trace.blood) | Start and drain a CDP performance trace independently of context archives |
| Video | [video.blood](video.blood) and [client/video.js](client/video.js) | Pass acknowledged screencast frames to the client, which runs one ffmpeg process per recorded page |
| Protocols | [browser.blood](browser.blood) and [engines.blood](engines.blood) | CDP, Firefox Juggler and WebKit Inspector |
| Default contexts | [attach.blood](attach.blood) and [client/attachment.js](client/attachment.js) | Persistent profiles, debugging ports and existing pages of a connected browser |
| CDP socket | [client/cdp-transport.mjs](client/cdp-transport.mjs) | Copy frames between the driver's pipe and one loopback WebSocket |
| Interaction | [actions.blood](actions.blood) | Wait for actionable elements and send trusted input |
| Network | [network.blood](network.blood), [client/network.js](client/network.js) and [client/routes.js](client/routes.js) | Intercept requests in each engine, pair redirect events and expose responses |
| HTTP client | [api/](api/) and [client/api.js](client/api.js) | Make API requests and exchange cookie updates with a browser context |

Each TypeScript test gets an isolated context. A context can contain multiple tabs sharing storage. Page helpers are tied to the document and must be invalidated at navigation. Browser messages can interleave with command results. The Chromium path associates completion with the correct navigation loader.

The `bench/` dependency tree is for tools and upstream comparisons. It is separate from the driver. To compare the implementations use the [benchmark guide](bench/README.md).
