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
node --test client/test/api.test.js client/test/api-form-native.test.js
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
- `fetch` — execute an HTTP/HTTPS request (`url`, `method`, `headers`, `params`, `bodyBase64`, `hasBody`, `defaultContentType`, `timeout`, `maxRedirects`, `failOnStatusCode`, `ignoreHTTPSErrors`, `maxRetries`). Returns `{ url, status, statusText, headers, bodyBase64 }`.
- `storageState` — export non-expired cookies as `{ cookies, origins: [] }`.
- `addCookies` — import Playwright-format cookies into the context jar (integration hook for browser context cookie sharing).
- `clearCookies` — clear all cookies in the context jar.
- `disposeContext` — remove the context and its cookie jar.
- `shutdown` — acknowledge and exit with code 0.

## Browser and test integration

`./pw build` compiles this service with the browser driver and runner. The `request` fixture creates a separate API context for each test, takes its base URL, headers, TLS option, storage state and user agent from the test options, and disposes it at teardown. A test using just this fixture can run without a browser process.

`page.request` and `context.request` share browser cookies. The client reads the current jar before each HTTP call and applies the changes back to the browser. Simultaneous calls are independent.

## Request Bodies

Use `data` for JSON, strings, or binary buffers. Use `form` for URL-encoded fields from a record, `URLSearchParams`, or text-only `FormData`. Use `multipart` for a record with scalars, `File`, binary `fs.ReadStream`, or file payloads, or for `FormData` with files. `FormData` preserves repeated names and entry order. The client buffers multipart files before sending the request to Blood. When a file has no supplied MIME type, the client infers it from common extensions and falls back to `application/octet-stream`.

Blood supplies the generated form or multipart Content-Type unless the context or request supplies an explicit value. Leave that header unset to use the generated multipart boundary.

## Known Limitations

- **HTTPS requires `curl` in `PATH`:** Pure Blood TLS is not available in Blood 0.0.23 stdlib. Passing a request body on `https://` writes a temporary file (0600, deleted immediately via `defer`) because `--config -` occupies stdin; header secrets stay off argv.
- **HTTP/1.1 only:** No HTTP/2 multiplexing or persistent connection keep-alive pooling (`Connection: close` per request).
- **Compression:** Supports `gzip` / `x-gzip` response decompression; `deflate` / `br` / `zstd` are not advertised or automatically decompressed.
- **Response/request size cap:** 64 MiB per message/body.
- **Cookie jar:** Implements domain/path/secure/expires/max-age/httpOnly/sameSite storage and matching, but does not include a public suffix list (PSL) check.
- **Proxy / client certs / `failOnStatusCode` / `maxRetries`:** `proxy` and `clientCertificates` are not implemented yet. `maxRetries` retries only `connection_reset` before response headers.
