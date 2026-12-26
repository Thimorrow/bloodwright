// Copy CDP messages between the Blood driver's pipe and one loopback socket.
// The driver frames messages with NUL bytes, like Chromium's debugging pipe.
// This process neither interprets the protocol nor starts a browser.
import { checkEndpoint } from './cdp-endpoint.js';

const { endpoint, headers = {}, timeout = 30000 } = JSON.parse(process.env.BLOOD_BROWSER_SETUP);
const write = text => process.stdout.write(text + '\0');
const report = (method, reason = '') => write(JSON.stringify({method:'Transport.' + method, params:{reason}}));

let finished = false;
function finish(reason) {
  if (finished) return;
  finished = true;
  if (reason !== undefined) report('closed', reason);
  // Flush the last frame before ending the driver's side of the pipe.
  process.stdout.end(() => process.exit(0));
}

// The driver can exit first. There is nobody left to report to.
process.stdout.on('error', () => process.exit(0));

const socket = new WebSocket(checkEndpoint(endpoint, ['ws:', 'wss:']), {headers});
socket.binaryType = 'arraybuffer';
const queue = [];
let failure = '';
const timer = timeout && setTimeout(() => finish('Timeout ' + timeout + 'ms exceeded while connecting to ' + endpoint), timeout);
socket.onopen = () => {
  clearTimeout(timer);
  report('opened');
  for (const message of queue.splice(0)) socket.send(message);
};
socket.onmessage = ({data}) => write(typeof data === 'string' ? data : Buffer.from(data).toString());
socket.onerror = event => { failure = event.error?.cause?.message || event.error?.message || event.message || 'WebSocket error'; };
socket.onclose = ({code, reason}) => finish(reason || failure || 'WebSocket closed with code ' + code);

let pending = [];
process.stdin.on('data', chunk => {
  let start = 0;
  for (let end; (end = chunk.indexOf(0, start)) >= 0; start = end + 1) {
    pending.push(chunk.subarray(start, end));
    const message = Buffer.concat(pending).toString();
    pending = [];
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
    else if (socket.readyState === WebSocket.CONNECTING) queue.push(message);
  }
  if (start < chunk.length) pending.push(chunk.subarray(start));
});
process.stdin.on('end', () => {
  // The driver disconnects by closing its pipe. The browser keeps running.
  if (socket.readyState === WebSocket.OPEN) socket.close();
  setTimeout(() => finish(), socket.readyState === WebSocket.CONNECTING ? 0 : 1000);
});
