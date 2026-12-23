// App-shell service worker. Keeps a saved copy of this app's own files so
// the app opens instantly and works offline; translation requests to the
// providers always go straight to the network (never cached, never
// intercepted here).
//
// Strategy (v3.1.3): the app opens from its saved copy, always — no
// waiting on the network, whatever the connection is like. Network-first
// (every launch fetching index.html, then main.js, then its modules, one
// round trip after another) made every online launch wait 1–3 s on a
// phone, and a weak signal longer. Updates still arrive on their own: the
// browser re-checks sw.js on every launch, and a deploy changes it (the
// version, and SHELL_HASH, the app's fingerprint stamped in by
// scripts/build-site.mjs). The new worker saves the new files into a new
// cache while this one keeps serving the old, then takes over, and
// js/main.js reloads the page once onto the new version.
//
// Offline translation files are handled separately (see below) and live
// in MODELS_CACHE, which deliberately does NOT start with CACHE_PREFIX —
// a deploy's cleanup must never delete downloaded language packs (43d9932).
//
// Keep APP_VERSION in sync with js/version.js (this file can't import it —
// it runs as a classic worker script, not a module) — bump both on deploy.
const APP_VERSION = '3.1.3';
const CACHE_PREFIX = 'translate-history-v';
// Replaced at build time with a hash of every app file; 'dev' when served
// straight from the repository.
const SHELL_HASH = 'dev';
const CACHE_NAME = `${CACHE_PREFIX}${APP_VERSION}+${SHELL_HASH}`;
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
      // `reload` skips the browser's HTTP cache (Pages sends max-age=600):
      // without it, an install right after a deploy could store a stale
      // main.js next to a fresh api.js, and that mix is what an offline
      // launch would then run — a module that fails to link is a dead app.
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' }))))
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

// The page asks which version this worker serves (js/main.js): WebKit can
// hand a page over to a new worker without firing controllerchange, so the
// page checks for itself and reloads once when it's behind.
self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'version') return;
  const reply = { type: 'version', version: APP_VERSION, shell: SHELL_HASH };
  if (event.ports && event.ports[0]) event.ports[0].postMessage(reply);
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

// The public catalogue: the saved copy at once when there is one (the
// download button never waits on the network), refreshed in the background
// so an update shows from the next check on. With no saved copy it's a
// plain network request; a 404 passes through untouched (offline
// translation simply isn't offered).
function catalogue(event) {
  const { request } = event;
  const refresh = fetch(request, { cache: 'no-store' }).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(MODELS_CACHE).then((cache) => cache.put(request.url, copy)).catch(() => {});
    }
    return res;
  });
  event.waitUntil(refresh.catch(() => {})); // keep the worker alive for the refresh
  return caches.open(MODELS_CACHE).then((cache) => cache.match(request.url))
    .then((hit) => hit || refresh.catch(() => Response.error()));
}

// ---------- The app's own files: the saved copy first ----------
//
// Only this version's own cache is read, never an older one's, so a page
// always gets one consistent set of files (ES modules from two versions
// fail to link). A file that isn't saved — the very first visit, or a
// cache the browser evicted — comes from the network, and a plain
// same-origin 200 is saved for next time. An error page or a redirect
// elsewhere is never saved.

function usable(res) {
  return res && res.ok && res.type === 'basic' && !res.redirected;
}

function fromNetwork(request) {
  return fetch(request).then((res) => {
    if (usable(res)) {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return res;
  });
}

function appFile(request, isNavigation) {
  return caches.open(CACHE_NAME).then((cache) => {
    // ignoreSearch: the build puts the app's fingerprint in every module
    // URL (main.js?v=…, see scripts/build-site.mjs); the saved copy is
    // stored under the plain path.
    const saved = isNavigation
      ? cache.match(request, { ignoreSearch: true })
        .then((hit) => hit || cache.match('./index.html'))
        .then((hit) => hit || cache.match('./'))
      : cache.match(request, { ignoreSearch: true });
    return saved.then((hit) => hit || fromNetwork(request));
  }).catch(() => fetch(request));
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
    event.respondWith(catalogue(event));
    return;
  }
  if (rel !== null && rel.startsWith('models/')) return; // anything else under models/: plain network

  event.respondWith(appFile(request, request.mode === 'navigate'));
});
