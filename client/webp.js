import { execFile } from 'node:child_process';

// Only used for WebKit on macOS. Pass the pixels over pipes. A user-supplied
// output filename must never be treated as an encoder option.
export function encodeWebP(png, quality = 100) {
  const mode = quality === 100 ? ['-lossless'] : ['-q', String(quality)];
  return new Promise((resolve, reject) => {
    const child = execFile('cwebp', ['-quiet', ...mode, '-o', '-', '--', '-'],
      {encoding:'buffer', timeout:30000, maxBuffer:256 * 1024 * 1024}, (error, output) => {
        if (error?.code === 'ENOENT')
          return reject(Error('WebP screenshots with WebKit on macOS require cwebp (brew install webp)'));
        if (error) return reject(error);
        if (output.toString('ascii', 0, 4) !== 'RIFF' || output.toString('ascii', 8, 12) !== 'WEBP')
          return reject(Error('cwebp returned an invalid WebP image'));
        resolve(output);
      });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(png);
  });
}
