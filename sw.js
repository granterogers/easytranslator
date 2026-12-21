// App-shell service worker. Caches this app's own static files so the UI
// and saved history stay usable offline; translation requests to the
// providers always go straight to the network (never cached, never
// intercepted here).
//
// Strategy is network-first with `cache: 'no-store'` for every shell file:
// when online, each launch always fetches the current files straight from
// GitHub Pages (bypassing the HTTP cache too, not just the SW cache) so a
// new deploy is picked up immediately. The cache is purely an offline
// fallback for when the network is unreachable.
//
// Offline translation files are handled separately (see below) and live
// in MODELS_CACHE, which deliberately does NOT start with CACHE_PREFIX —
// a deploy's cleanup must never delete downloaded language packs (43d9932).
//
// Keep APP_VERSION in sync with js/version.js (this file can't import it —
// it runs as a classic worker script, not a module) — bump both on deploy.
const APP_VERSION = '3.1.0';
const CACHE_PREFIX = 'translate-history-v';
const CACHE_NAME = `${CACHE_PREFIX}${APP_VERSION}`;
const MODELS_CACHE = 'offline-models-v1';

const APP_SHELL = [
  './',
  './index.html',
  './css/styles.css',
  './js/main.js',
  './js/db.js',
  './js/api.js',
  './js/version.js',
  './js/transliterate.js',
  './js/data/pinyin.json', // Chinese romanization when offline (~40 KB compressed)
  './js/dictionary.js',
  './js/diag.js',
  './js/offline/index.js',
  './js/offline/storage.js',
  './js/offline/bergamot.js',
  './js/offline/native.js',
  './js/offline/sha256.js',
  './manifest.webmanifest',
  './icons/icon-192.png', // also the apple-touch-icon
  './icons/icon-512.png',
];

const scopePath = () => new URL(self.registration.scope).pathname;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // Only ever delete OUR OWN old versioned shell caches — never touch a
      // Cache Storage entry that doesn't start with our own prefix (that
      // includes MODELS_CACHE, which must survive every deploy).
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// Model files and the vendored engine: cache-first from MODELS_CACHE,
// returned exactly as stored (the .wasm keeps application/wasm). A miss
// passes straight through to the network and is NEVER stored here — only
// the app's own download code (js/offline/storage.js) stores, after
// verifying hashes, so a half-finished or unverified file can't end up
// looking "installed".
function offlineAsset(request) {
  return caches.open(MODELS_CACHE)
    .then((cache) => cache.match(request))
    .then((hit) => hit || fetch(request));
}

// The public catalogue: network-first so update checks see the newest one,
// with the last good copy as the offline fallback. A 404 passes through
// untouched (offline translation simply isn't offered).
function catalogue(request) {
  return fetch(request, { cache: 'no-store' })
    .then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(MODELS_CACHE).then((cache) => cache.put(request.url, copy)).catch(() => {});
      }
      return res;
    })
    .catch(() => caches.open(MODELS_CACHE).then((cache) => cache.match(request.url)).then((hit) => hit || Response.error()));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never touch the translation API

  const base = scopePath();
  const rel = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : null;
  if (rel !== null && (rel.startsWith('models/v1/') || rel.startsWith('vendor/bergamot/'))) {
    if (request.headers.has('range')) return; // leave Range requests to the browser
    // An explicit download (js/offline/storage.js adds `download=1`, and
    // asks for `no-store`) goes straight to the network: it verifies and
    // stores the file itself, and passing a 30 MB stream through this
    // worker only adds a place for a dropped connection to fail differently
    // (Safari reports it as a page error) — and, in Chromium, an update
    // waiting behind those long fetches might never activate. The marker
    // is what's checked: Chromium can report a no-store request here as
    // 'reload'. Everything else — the engine loading installed files — is
    // served from the cache here.
    if (url.searchParams.has('download') || request.cache === 'no-store') return;
    event.respondWith(offlineAsset(request));
    return;
  }
  if (rel === 'models/registry.json') {
    event.respondWith(catalogue(request));
    return;
  }
  if (rel !== null && rel.startsWith('models/')) return; // anything else under models/: plain network

  const isNavigation = request.mode === 'navigate';

  event.respondWith(
    fetch(request, { cache: 'no-store' })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        return res;
      })
      .catch(() => caches.match(request).then((cached) => cached || (isNavigation ? caches.match('./index.html') : undefined)))
  );
});
