# Standalone Blood APIRequestContext Service (`api/`)

Implements Playwright-compatible `APIRequestContext` and `APIResponse` transport natively in Blood without launching a browser.

## Build and Test

```sh
cd api
blood check
blood lint
blood test
blood build --release -o api
```

From the repository root, run the end-to-end Node client tests against a local loopback server:

```sh
node --test client/test/api.test.js
```

## Transport Design

- **`http://` (primary):** 100% native Blood HTTP/1.1 client over `std.sys.Net`, `std.sys.Dns`, `std.sys.Poll`, and `std.sys.Clock`. No subprocesses. Supports IPv4/IPv6 (including loopback failover), non-blocking connect/read/write deadlines, `1xx` informational skip, `Content-Length`, `Transfer-Encoding: chunked` (extensions and trailers), EOF-delimited bodies, binary payloads, and `Content-Encoding: gzip` via `std.compress.gzip`.
- **`https://` (TLS fallback):** Blood 0.0.23's standard library does not ship a userspace TLS handshake or X.509 stack (only `ktls_*` kernel record primitives after an external handshake). For `https://` URLs only, Blood invokes `curl` directly via `std.sys.spawn_io` with constant argv flags (`-q --disable --silent --show-error --http1.1 --proto =https --max-redirs 0 --include --config -`) and passes URL, method, and headers over stdin (zero shell invocation; non-empty request bodies use a private temporary file removed via `defer`). Blood still owns URL resolution, query params, cookies, redirects, `ignoreHTTPSErrors` (`--insecure`), header validation, status parsing, gzip decompression, timeouts, and error mapping.
- **No browser launch:** `api` runs as an independent JSON-lines stdio process.

## JSON-Lines Protocol

One JSON request per line on stdin, one JSON response per line on stdout (up to 64 MiB per line):

- Request: `{"id":"1","method":"<op>","context":"api1","payload":"<json string>"}`
- Success: `{"id":"1","ok":true,"value":<json>}`
- Error: `{"id":"1","ok":false,"code":"<code">","error":"<message>"}`

Supported methods:

- `newContext` — create an isolated context with its own `baseURL`, `extraHTTPHeaders`, `timeout`, `maxRedirects`, `failOnStatusCode`, `ignoreHTTPSErrors`, and optional `storageState`.
- `fetch` — execute an HTTP/HTTPS request (`url`, `method`, `headers`, `params`, `bodyBase64`, `hasBody`, `timeout`, `maxRedirects`, `failOnStatusCode`, `ignoreHTTPSErrors`, `maxRetries`). Returns `{ url, status, statusText, headers, bodyBase64 }`.
- `storageState` — export non-expired cookies as `{ cookies, origins: [] }`.
- `addCookies` — import Playwright-format cookies into the context jar (integration hook for browser context cookie sharing).
- `clearCookies` — clear all cookies in the context jar.
- `disposeContext` — remove the context and its cookie jar.
- `shutdown` — acknowledge and exit with code 0.

## Integration Hooks (No Other Files Modified)

This package and `client/api.js` / `client/api.d.ts` are intentionally standalone. To integrate into the rest of the repository later:

1. **Build step (`pw`):** Add `(cd api && blood build --release -o api) >&2` to `build_blood()` in `pw`.
2. **Public client export (`client/index.js` & `client/index.d.ts`):** Re-export `{ request, APIRequestContext, APIResponse } from './api.js'` (and matching types from `./api.d.ts`).
3. **Test runner fixture (`client/spec-host.mjs`):** Expose `request` in the Playwright-compatible module shim and optionally inject a per-test `request` fixture that calls `context.dispose()` in teardown.
4. **CI (`.github/workflows/ci.yml`):** Add `(cd api && blood check && blood lint && BLOOD_NO_VERDICT_CACHE=1 blood test && blood build --release -o api)` and `node --test client/test/api.test.js`.
5. **Browser context cookie sharing (`BrowserContext.request`):**
   - `driver.blood` / `browser.blood` do not currently expose CDP `Network.getCookies` / `Network.setCookies` (or Juggler/WebKit equivalents).
   - Once the browser driver exposes `getCookies(contextId)` and `setCookies(contextId, cookies)`, a `BrowserContext.request` getter can:
     1. Create an `APIRequestContext` via `request.newContext({ storageState: { cookies: await browserContext.cookies(), origins: [] } })` (or push updates via `apiContext._addCookies(cookies)`).
     2. After each `APIRequestContext` request (or on demand), diff `await apiContext.storageState()` and push updated cookies back to the browser context.
   - Until then, `storageState()` and `newContext({ storageState })` provide explicit Playwright-compatible cookie export/import between standalone API contexts and persisted files.

## Known Limitations

- **HTTPS requires `curl` in `PATH`:** Pure Blood TLS is not available in Blood 0.0.23 stdlib. Passing a request body on `https://` writes a temporary file (0600, deleted immediately via `defer`) because `--config -` occupies stdin; header secrets stay off argv.
- **HTTP/1.1 only:** No HTTP/2 multiplexing or persistent connection keep-alive pooling (`Connection: close` per request).
- **Compression:** Supports `gzip` / `x-gzip` response decompression; `deflate` / `br` / `zstd` are not advertised or automatically decompressed.
- **Response/request size cap:** 64 MiB per message/body.
- **Cookie jar:** Implements domain/path/secure/expires/max-age/httpOnly/sameSite storage and matching, but does not include a public suffix list (PSL) check.
- **Body options:** `data` (JSON/string/Buffer/Uint8Array), `form`, and `multipart` (scalars + file objects) are supported; streams and `File`/`ReadStream` inputs are not.
- **Proxy / client certs / `failOnStatusCode` / `maxRetries`:** `proxy` and `clientCertificates` are not implemented yet. `maxRetries` retries only `connection_reset` before response headers.
