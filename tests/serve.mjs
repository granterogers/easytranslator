// Minimal static server that mimics GitHub Pages closely enough for the
// test lab: the site lives under /easytranslator/, and every file type the
// offline engine depends on gets an explicit Content-Type (above all .wasm,
// which WebAssembly.instantiateStreaming refuses without application/wasm).
//
//   node tests/serve.mjs [rootDir=_site] [port=8080]
//
// Also importable: `startServer({ root, port, control })` returns
// { url, port, close, setRoot, setModelDelay, setFaults, setUnreachable,
// setHanging, stats, resetStats }.
// With `control: true`, tests can also flip it over HTTP at /__control
// (?root=…&modelDelayMs=…&reset=1) — never enabled from the CLI.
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
  '.fake': 'application/octet-stream',
};

export function startServer({ root = '_site', port = 8080, log = false, control = false, upstream = null } = {}) {
  const state = { root: path.resolve(root), modelDelayMs: 0, hits: new Map(), unreachable: false, hanging: false, held: new Set(), faults: [] };
  const count = (p) => state.hits.set(p, (state.hits.get(p) || 0) + 1);

  const server = http.createServer(async (req, res) => {
    // "Offline" for browsers where Playwright's setOffline can't be used
    // with a service worker (WebKit): the origin simply stops answering,
    // exactly like a phone with no signal — the connection just dies.
    if (state.unreachable) { req.socket.destroy(); return; }
    // "Weak signal": the connection opens but nothing ever comes back —
    // one bar of signal, or Wi-Fi with no internet behind it. Requests
    // neither answer nor fail; they're released (cut) when this is lifted.
    if (state.hanging) { state.held.add(req.socket); return; }
    const url = new URL(req.url, 'http://x');
    if (control && url.pathname === '/__control') {
      if (url.searchParams.has('root')) state.root = path.resolve(url.searchParams.get('root'));
      if (url.searchParams.has('modelDelayMs')) state.modelDelayMs = Number(url.searchParams.get('modelDelayMs')) || 0;
      if (url.searchParams.get('reset') === '1') state.hits.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ root: state.root, modelDelayMs: state.modelDelayMs, hits: Object.fromEntries(state.hits) }));
    }
    if (!url.pathname.startsWith(BASE)) { res.writeHead(302, { Location: BASE }); return res.end(); }
    let rel = decodeURIComponent(url.pathname.slice(BASE.length)) || 'index.html';
    count(rel);
    if (upstream) return proxy(upstream, url, req, res);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(state.root, rel);
    if (!file.startsWith(state.root)) { res.writeHead(403); return res.end(); }
    let st;
    try { st = statSync(file); } catch { st = null; }
    if (!st || !st.isFile()) { if (log) console.log('404', url.pathname); res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    if (state.modelDelayMs && rel.startsWith('models/v1/')) await new Promise((r) => setTimeout(r, state.modelDelayMs));
    // Injected faults (download-resilience tests): the first rule whose
    // `match` is in the path and still has `times` left fires.
    //   drop   — send the headers and half the file, then cut the connection
    //            (a phone losing signal mid-download)
    //   status — answer with that HTTP status instead of the file
    const fault = state.faults.find((f) => rel.includes(f.match) && f.times > 0);
    if (fault) {
      fault.times -= 1;
      if (fault.mode === 'status') {
        res.writeHead(fault.status || 503, { 'Content-Type': 'text/plain' });
        return res.end('Injected fault');
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size });
      const half = Math.max(1, Math.floor(st.size / 2));
      const stream = createReadStream(file, { start: 0, end: half - 1 });
      stream.on('data', (chunk) => res.write(chunk));
      stream.on('end', () => setTimeout(() => req.socket.destroy(), 50));
      return;
    }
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
      resolve({
        url: `http://127.0.0.1:${actual}${BASE}`,
        origin: `http://127.0.0.1:${actual}`,
        port: actual,
        close: () => new Promise((r) => { for (const sock of state.held) sock.destroy(); server.closeAllConnections && server.closeAllConnections(); server.close(r); }),
        setRoot: (r) => { state.root = path.resolve(r); },
        setModelDelay: (ms) => { state.modelDelayMs = ms; },
        stats: () => Object.fromEntries(state.hits),
        resetStats: () => state.hits.clear(),
        setFaults: (faults) => { state.faults = (faults || []).map((f) => ({ times: Infinity, ...f })); },
        setHanging: (flag) => {
          state.hanging = Boolean(flag);
          if (!flag) { for (const sock of state.held) sock.destroy(); state.held.clear(); }
        },
        setUnreachable: (flag) => {
          state.unreachable = Boolean(flag);
          if (flag && server.closeAllConnections) server.closeAllConnections();
        },
      });
    });
  });
}

// Pass-through to a deployed copy (live-smoke on WebKit): the bytes and
// headers are the live site's, only the origin is local so the test can
// make it unreachable.
async function proxy(upstream, url, req, res) {
  try {
    const target = new URL(url.pathname.slice(BASE.length) + url.search, upstream);
    const up = await fetch(target, { method: req.method, redirect: 'follow' });
    const headers = {};
    for (const h of ['content-type', 'cache-control', 'last-modified', 'etag']) {
      const v = up.headers.get(h);
      if (v) headers[h] = v;
    }
    const body = Buffer.from(await up.arrayBuffer()); // fetch already undid any Content-Encoding
    headers['content-length'] = body.length;
    res.writeHead(up.status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(String(err));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root = '_site', port = '8080'] = process.argv.slice(2);
  startServer({ root, port: Number(port), log: true }).then(({ url }) => console.log(`Serving ${root} at ${url}`));
}
