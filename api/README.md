# Standalone Blood APIRequestContext Service (`api/`)

Implements Playwright-compatible `APIRequestContext` and `APIResponse` transport natively in Blood without launching a browser.

## Build and Test

```sh
cd api
blood pkg fetch
blood check
blood lint
blood test
blood build --release -o api
```

From the repository root, run the end-to-end Node client tests against a local loopback server:

```sh
node --test client/test/api.test.js client/test/api-form-native.test.js client/test/api-response-parity.test.js
```

## Transport Design

- **`http://` (primary):** 100% native Blood HTTP/1.1 client over `std.sys.Net`, `std.sys.Dns`, `std.sys.Poll`, and `std.sys.Clock`. No subprocesses. Supports IPv4/IPv6 (including loopback failover), non-blocking connect/read/write deadlines, `1xx` informational skip, `Content-Length`, `Transfer-Encoding: chunked` (extensions and trailers), EOF-delimited bodies, binary payloads, and `Content-Encoding: gzip` or `deflate` via `std.compress`. The Blood driver decodes Brotli (`br`) with the pinned `brotli` package and the same 64 MiB output limit. Names below `.localhost` resolve to loopback without DNS.
- **Proxied requests:** With `proxy`, `curl` also carries `http://` URLs. HTTP proxies always get a `CONNECT` request, as in Playwright, and SOCKS proxies resolve the target name. The proxy address and credentials go to stdin, and proxy variables in the environment are ignored. Blood checks `bypass` again for every redirect target.
- **`https://` (TLS fallback):** For `https://` URLs, Blood invokes `curl` directly via `std.sys.spawn_io` with constant argv flags (`-q --silent --show-error --verbose --http1.1 --proto =https --max-redirs 0 --include --write-out FORMAT --config -`) and passes URL, method, and headers over stdin (zero shell invocation; non-empty request bodies use a private temporary file removed via `defer`). Blood still owns URL resolution, query params, cookies, redirects, `ignoreHTTPSErrors` (`--insecure`), header validation, status parsing, decompression, timeouts, and error mapping. The write-out report on stderr supplies timings and the certificate chain.
- **No browser launch:** `api` runs as an independent JSON-lines stdio process.

## JSON-Lines Protocol

One JSON request per line on stdin, one JSON response per line on stdout (up to 64 MiB per line):

- Request: `{"id":"1","method":"<op>","context":"api1","payload":"<json string>"}`
- Success: `{"id":"1","ok":true,"value":<json>}`
- Error: `{"id":"1","ok":false,"code":"<code">","error":"<message>"}`

Supported methods:

- `newContext` — create an isolated context with its own `baseURL`, `extraHTTPHeaders`, `timeout`, `maxRedirects`, `failOnStatusCode`, `ignoreHTTPSErrors`, optional `proxy` (`server`, `bypass`, `username`, `password`) and optional `storageState`.
- `fetch` — execute an HTTP/HTTPS request (`url`, `method`, `headers`, `params`, `bodyBase64`, `hasBody`, `defaultContentType`, `timeout`, `maxRedirects`, `failOnStatusCode`, `ignoreHTTPSErrors`, `maxRetries`). Returns `{ url, status, statusText, headers, bodyBase64, serverAddr, timing, tls }`. An HTTP status error may include a bounded `bodyPreviewBase64` field. Two event lines can precede the reply: `{"event":"child","pid":N}` names the curl process, and with `lookup: true`, `{"event":"lookup","host":"..."}` asks the client for `{"addresses":[...]}` or `{"error":"..."}` on the next stdin line.
- `storageState` — export non-expired cookies as `{ cookies, origins: [] }`.
- `addCookies` — import Playwright-format cookies into the context jar (integration hook for browser context cookie sharing).
- `clearCookies` — clear all cookies in the context jar.
- `disposeContext` — remove the context and its cookie jar.
- `shutdown` — acknowledge and exit with code 0.

## Browser and test integration

`./pw build` compiles this service with the browser driver and runner. The `request` fixture creates a separate API context for each test, takes its base URL, headers, TLS option, storage state and user agent from the test options, and disposes it at teardown. A test using just this fixture can run without a browser process.

`page.request` and `context.request` share browser cookies. The client reads the current jar before each HTTP call and applies the changes back to the browser. Contexts without a browser keep their jar in the client and use the same steps.

Each request in flight has its own driver process, up to 32. Further requests wait. Disposing a context or closing its browser context kills the processes of its unfinished requests, including curl. Up to four idle processes stay ready while a context is open.

## Response Metadata and Disposal

`APIResponse.serverAddr()` reports the final connection's IP address and port, or `null` if unavailable. The URL, status and headers remain available after disposal. `APIResponse.dispose()` releases one body. Disposing its request context releases all associated bodies.

`failOnStatusCode` rejects statuses outside 200–399 and includes up to 1000 UTF-16 code units of response text in the error. A request can override the context option.

## Request Bodies

Use `data` for JSON, strings, or binary buffers. Use `form` for URL-encoded fields from a record, `URLSearchParams`, or text-only `FormData`. Use `multipart` for a record with scalars, `File`, binary `fs.ReadStream`, or file payloads, or for `FormData` with files. `FormData` preserves repeated names and entry order. The client buffers multipart files before sending the request to Blood. When a file has no supplied MIME type, the client infers it from common extensions and falls back to `application/octet-stream`.

Blood supplies the generated form or multipart Content-Type unless the context or request supplies an explicit value. Leave that header unset to use the generated multipart boundary.

## Known Limitations

- **HTTPS requires `curl` in `PATH`:** Passing a request body on `https://` writes a temporary file (0600, deleted immediately via `defer`) because `--config -` occupies stdin; header secrets stay off argv.
- **HTTP/1.1 only:** No HTTP/2 multiplexing or persistent connection keep-alive pooling (`Connection: close` per request).
- **Compression:** Supports `gzip` / `x-gzip`, `deflate` (zlib or raw) and `br`. `zstd` is not advertised or decompressed.
- **Response/request size cap:** 64 MiB per message/body.
- **Cookie jar:** Implements domain/path/secure/expires/max-age/httpOnly/sameSite storage and matching, but does not include a public suffix list (PSL) check.
- **Credentials:** Basic authentication only. By default the header is sent after a 401 Basic challenge. Set `send` to `always` for preemptive authentication.
- **Proxy:** If the proxy refuses a tunnel, the response has its status and headers but no body. Certificates of HTTPS proxies are always checked, and no ALPN protocol is offered to them for `http://` URLs.
- **Client certificates:** curl reads the certificate and key of the exact origin. Redirects to other origins never get them.
- **`maxRetries`:** `maxRetries` retries only connection resets, before or during the response.

On Windows, curl builds vary in TLS metadata support. To use a trusted alternative, set `BLOOD_API_CURL` to an absolute executable path. The driver invokes it directly without a shell. An invalid override fails the request.
