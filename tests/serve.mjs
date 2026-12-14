// Minimal static server that mimics GitHub Pages closely enough for the
// test lab: the site lives under /easytranslator/, and every file type the
// offline engine depends on gets an explicit Content-Type (above all .wasm,
// which WebAssembly.instantiateStreaming refuses without application/wasm).
//
//   node tests/serve.mjs [rootDir=_site] [port=8080]
//
// Also importable: `startServer({ root, port })` returns { url, close }.
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = '/easytranslator/';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.bin': 'application/octet-stream', '.spm': 'application/octet-stream', '.gz': 'application/octet-stream',
};

export function startServer({ root = '_site', port = 8080, log = false } = {}) {
  const absRoot = path.resolve(root);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith(BASE)) { res.writeHead(302, { Location: BASE }); return res.end(); }
    let rel = decodeURIComponent(url.pathname.slice(BASE.length)) || 'index.html';
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(absRoot, rel);
    if (!file.startsWith(absRoot)) { res.writeHead(403); return res.end(); }
    let st;
    try { st = statSync(file); } catch { st = null; }
    if (!st || !st.isFile()) { if (log) console.log('404', url.pathname); res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'max-age=600', // like Pages
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({ url: `http://127.0.0.1:${actual}${BASE}`, port: actual, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root = '_site', port = '8080'] = process.argv.slice(2);
  startServer({ root, port: Number(port), log: true }).then(({ url }) => console.log(`Serving ${root} at ${url}`));
}
