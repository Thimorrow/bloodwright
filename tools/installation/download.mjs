import http from 'node:http';
import https from 'node:https';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

function endpoint(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Expected HTTP(S) URL without credentials');
  url.hash = '';
  return url;
}

function local(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function routeFor(url, { env, proxy, ca, timeout }) {
  const secure = url.protocol === 'https:';
  const client = secure ? https : http;
  const options = { ca, timeout, keepAlive: false };
  // An explicit proxy also permits routing local fixtures through a test proxy.
  const key = secure ? 'HTTPS_PROXY' : 'HTTP_PROXY';
  const address = proxy ?? (local(url) ? undefined :
    env[key.toLowerCase()] || env[key] || env.all_proxy || env.ALL_PROXY);
  if (address) {
    const target = endpoint(address);
    if (!local(target) || target.pathname !== '/' || target.search)
      throw new Error('Expected a loopback test proxy');
    if (!secure) {
      // The HTTP agent does not pass a custom CA to an HTTPS forward proxy.
      const transport = target.protocol === 'https:' ? https : http;
      return {
        client: transport, target, agent: new transport.Agent(options),
        requestOptions: { servername: target.hostname === 'localhost' ? 'localhost' : '', path: url.href, headers: { Host: url.host } },
      };
    }
    options.proxyEnv = { [key]: target.href, NO_PROXY: proxy ? '' : env.no_proxy || env.NO_PROXY || '' };
  }
  return { client, target: url, agent: new client.Agent(options) };
}

async function transfer(url, file, options) {
  const { maxBytes, timeout, progress } = options;
  for (let redirects = 0; ; ++redirects) {
    if (options.allowEndpoint && !options.allowEndpoint(url))
      throw Error('Unexpected browser download endpoint: ' + url.origin);
    const { client, agent, target, requestOptions } = routeFor(url, options);
    // For HTTP over a local forward proxy, target is the actual socket peer.
    // Recheck on each redirect and never fall back to a direct connection.
    if (options.loopbackOnly && !local(target)) {
      agent.destroy();
      throw Error('A local browser mirror is required');
    }
    const expired = new Error(`Request to ${url.origin} timed out after ${timeout}ms`);
    let request, response, timer, timedOut = false;
    try {
      response = await new Promise((resolve, reject) => {
        request = client.get(target, { agent, timeout, ...requestOptions }, resolve);
        request.on('error', reject);
        const expire = () => {
          timedOut = true;
          request.destroy(expired);
          reject(expired);
        };
        request.once('timeout', expire);
        timer = setTimeout(expire, timeout);
      });
      clearTimeout(timer);
      const { statusCode, headers } = response;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        if (redirects >= 10)
          throw new Error('Too many redirects');
        url = endpoint(headers.location, url);
        continue;
      }
      if (statusCode !== 200)
        throw new Error(`Download failed: server returned code ${statusCode} from ${url.origin}`);
      const total = Number(headers['content-length'] ?? 0);
      if (total > maxBytes)
        throw new Error(`Download exceeds ${maxBytes} bytes`);
      let bytes = 0, lastStep = -1;
      async function* count(source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > maxBytes)
            throw new Error(`Download exceeds ${maxBytes} bytes`);
          const step = total ? Math.floor(bytes / total * 10) : Math.floor(bytes / 1048576);
          if (step > lastStep) {
            lastStep = step;
            const size = ((total || bytes) / 1048576).toFixed(1);
            progress(total ? `|${'■'.repeat(step * 8).padEnd(80)}| ${step * 10}% of ${size} MiB` : `${size} MiB downloaded`);
          }
          yield chunk;
        }
      }
      try {
        await pipeline(response, count, createWriteStream(file, { mode: 0o600 }));
      } catch (error) {
        if (['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))
          throw new Error('Download failed: server closed connection', { cause: error });
        throw error;
      }
      if (!bytes || !response.complete || (total && bytes !== total))
        throw new Error('Download failed: incomplete or empty response');
      return { url: url.href, bytes, total, chunked: headers['transfer-encoding'] === 'chunked' };
    } catch (error) {
      throw timedOut ? expired : error;
    } finally {
      clearTimeout(timer);
      response?.destroy();
      request?.destroy();
      agent.destroy();
    }
  }
}

/**
 * Download one archive to an existing parent directory, replacing destination
 * atomically on success. urls is a URL string or ordered list of mirror URLs.
 * The installer resolves host overrides and archive paths before calling this.
 * Returns { url (final), bytes, total (0 if unknown), chunked, attempt }.
 *
 * Options: title (include Playwright revision for DEBUG logs), attempts (5),
 * maxBytes (1 GiB), timeout (connect/header and idle ms), noProgress, env
 * (defaults to process.env), log and warn (synchronous line sinks). Each failed
 * attempt is warned once. On exhaustion the last error is the rejection cause.
 * allowEndpoint checks each initial URL and each redirect before connecting.
 * Only loopback HTTP(S) proxies are supported. Set proxy to override env routing
 * (empty string disables proxies), ca to trust a fixture CA. No extraction.
 */
export async function download(urls, destination, {
  title = 'browser', attempts = 5, maxBytes = 2 ** 30, env = process.env,
  timeout = Number(env.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT || 30000),
  loopbackOnly = false, allowEndpoint, noProgress = false, log = console.log, warn = console.error, proxy, ca,
} = {}) {
  const mirrors = (Array.isArray(urls) ? urls : [urls]).map(value => endpoint(value));
  if (!mirrors.length || ![attempts, maxBytes, timeout].every(n => Number.isSafeInteger(n) && n > 0) || timeout > 2147483647)
    throw new RangeError('Expected mirrors and positive download limits');
  const silent = noProgress || /^(1|true)$/i.test(env.PLAYWRIGHT_DOWNLOAD_NO_PROGRESS);
  const progress = silent ? () => {} : log;
  const debug = env.DEBUG?.split(/[ ,]+/).some(s => ['*', 'pw:*', 'pw:install'].includes(s));
  const directory = await mkdtemp(join(dirname(destination), '.download-'));
  const file = join(directory, 'archive');
  try {
    let cause;
    for (let attempt = 1; attempt <= attempts; ++attempt) {
      const url = mirrors[(attempt - 1) % mirrors.length];
      log(`Downloading ${title} from ${url.href}`);
      let result;
      try {
        result = await transfer(url, file, { loopbackOnly, allowEndpoint, maxBytes, timeout, progress, env, proxy, ca });
      } catch (error) {
        cause = error;
        warn(error.message);
        continue;
      }
      await rename(file, destination);
      if (debug) {
        for (const line of [`from url: ${url.href}`, `to location: ${destination}`, 'response status code: 200',
          `is chunked: ${result.chunked}`, `total bytes: ${result.total}`, `download complete, size: ${result.bytes}`,
          `SUCCESS downloading ${title}`])
          log(`pw:install ${line}`);
      }
      return { ...result, attempt };
    }
    throw new Error(`Failed to download ${title} after ${attempts} attempts`, { cause });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
