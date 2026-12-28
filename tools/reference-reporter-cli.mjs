import { createServer } from 'node:http';
import { once } from 'node:events';
import { extname } from 'node:path';
import { ZipArchive } from '../client/har-zip.js';

async function showReport(file, port) {
  if (extname(file) !== '.zip') throw Error('No report found at "' + file + '"');
  const zip = await ZipArchive.open(file);
  const names = new Set(zip.names());
  if (!names.has('index.html')) throw Error('No "index.html" found at the top level of "' + file + '"');
  const types = {'.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.json':'application/json'};
  const server = createServer(async (req, res) => {
    try {
      const name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.slice(1)) || 'index.html';
      if (!names.has(name)) return res.writeHead(404).end();
      const data = await zip.read(name, 64 << 20);
      res.writeHead(200, {'content-type':types[extname(name)] ?? 'application/octet-stream'}).end(data);
    } catch { res.writeHead(400).end(); }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log('Serving HTML report at http://127.0.0.1:' + server.address().port);
}

try {
  const [command, file, option = '--port=0'] = process.argv.slice(2);
  if (command !== 'show-report' || !/^--port=\d+$/.test(option)) throw Error('Unsupported report command');
  await showReport(file, Number(option.slice(7)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
