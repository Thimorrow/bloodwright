// Runs beside the owning Browser. Page ids stay stable when another tab closes.
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ids = new WeakMap();
function id(page) {
  if (!ids.has(page)) ids.set(page, randomUUID());
  return ids.get(page);
}

export async function dashboardCommand(browser, {action, tab, key, url}) {
  const contexts = browser.contexts();
  if (action === 'list') return {contexts:contexts.map(context => context.pages().map(page =>
    ({id:id(page), url:page.url()})))};
  const page = contexts.flatMap(context => context.pages()).find(item => id(item) === tab);
  if (!page) throw Error('Tab closed');
  if (action === 'capture')
    return {url:page.url(), title:await page.title(), png:(await page.screenshot()).toString('base64')};
  if (action === 'frame') return {image:(await page.screenshot({type:'jpeg', quality:70, timeout:3000})).toString('base64')};
  if (action === 'navigate') {
    const target = new URL(/^https?:\/\//i.test(url) ? url : 'http://' + url);
    if (!['http:', 'https:'].includes(target.protocol)) throw Error('Expected HTTP or HTTPS');
    await page.goto(target.href, {timeout:10000});
    return {url:page.url()};
  }
  if (typeof key !== 'string' || key.length > 40) throw Error('Invalid keyboard event');
  if (action === 'text') await page.keyboard.insertText(key);
  else if (action === 'down') await page.keyboard.down(key);
  else if (action === 'up') await page.keyboard.up(key);
  else throw Error('Unknown dashboard command');
  return {};
}

// The binding's directory is private to the browser owner. Never expose this
// interface on a TCP binding or send the browser endpoint to the web page.
export function dashboardSocket(endpoint) {
  return join(dirname(endpoint), 'dashboard.sock');
}
export async function serveDashboard(browser, endpoint) {
  const server = createServer(socket => {
    let line = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', chunk => {
      line += chunk;
      if (line.length > 16384) return socket.destroy();
      if (!line.endsWith('\n')) return;
      socket.pause();
      Promise.resolve().then(() => dashboardCommand(browser, JSON.parse(line)))
        .catch(error => ({error:error.message})).then(reply => socket.end(JSON.stringify(reply) + '\n'));
    });
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(dashboardSocket(endpoint), ok));
  return server;
}
