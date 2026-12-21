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
const APP_VERSION = '3.1.1';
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
function catalogue(request, clientId) {
  // A page that opened from the cache (no usable network) reads the saved
  // catalogue rather than waiting on a request that may never answer.
  const saved = () => caches.open(MODELS_CACHE).then((cache) => cache.match(request.url));
  if (launchedFromCache(clientId)) {
    return saved().then((hit) => hit || fetch(request, { cache: 'no-store' }));
  }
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

// ---------- The app's own files (network-first, never a hung launch) ----------
//
// Online, every launch gets the deployed files fresh (see the top of this
// file). Offline is two different things on a phone, and both must open
// the app:
// - no connection at all (airplane mode): fetch fails at once → cache.
// - a connection that goes nowhere (one bar of signal, Wi-Fi with no
//   internet behind it, a captive portal): fetch neither answers nor
//   fails, for a minute or more. Network-first with no time limit meant
//   a blank screen for all of that time — so the launch only waits
//   LAUNCH_TIMEOUT_MS for the network before opening the saved copy.
//
// The choice is made ONCE per launch, at the page itself, and every file
// that page then asks for follows it: a page opened from the cache gets
// its scripts from the cache too (falling back to the network only for a
// file that was never saved). Deciding per file would let a slow network
// hand a fresh main.js to a page whose other modules came from an older
// saved version, and ES modules that don't match fail to link — the app
// would be dead instead of offline.
const LAUNCH_TIMEOUT_MS = 3000;
// Remembered for this worker's lifetime. A client id can be missing on
// older browsers, so the last cached launch also opens a short window.
const cachedClients = new Set();
let cachedLaunchAt = 0;
const CACHED_LAUNCH_WINDOW_MS = 60000;

function offlineNow() {
  return self.navigator && self.navigator.onLine === false;
}

// A response worth showing and saving: a plain same-origin 200. Anything
// else (an error page, a redirect somewhere else) is never saved over a
// good copy, and loses to the saved copy when there is one.
function usable(res) {
  return res && res.ok && res.type === 'basic' && !res.redirected;
}

function saveCopy(request, res) {
  const copy = res.clone();
  caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
}

function savedPage(request) {
  return caches.match(request, { ignoreSearch: true })
    .then((hit) => hit || caches.match('./index.html'))
    .then((hit) => hit || caches.match('./'));
}

function launch(request, clientId) {
  const fromCache = (hit) => {
    if (clientId) cachedClients.add(clientId);
    cachedLaunchAt = Date.now();
    return hit;
  };
  if (offlineNow()) {
    return savedPage(request).then((hit) => (hit ? fromCache(hit) : fetch(request)));
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
    const network = fetch(request, { cache: 'no-store' });
    const useSaved = () => savedPage(request).then((hit) => {
      if (hit && !settled) finish(fromCache(hit));
      return hit;
    });
    const timer = setTimeout(useSaved, LAUNCH_TIMEOUT_MS);
    network.then((res) => {
      clearTimeout(timer);
      if (usable(res)) {
        saveCopy(request, res);
        // Too late (the saved copy is already showing): leave that page's
        // choice alone, or its remaining scripts would switch versions.
        if (!settled) {
          if (clientId) cachedClients.delete(clientId);
          cachedLaunchAt = 0;
          finish(res);
        }
        return;
      }
      // A real 404/500 still beats nothing, but not a good saved copy.
      useSaved().then((hit) => { if (!hit) finish(res); });
    }, () => {
      clearTimeout(timer);
      useSaved().then((hit) => { if (!hit) finish(Response.error()); });
    });
  });
}

function launchedFromCache(clientId) {
  if (offlineNow()) return true;
  if (clientId && cachedClients.has(clientId)) return true;
  return !clientId && Date.now() - cachedLaunchAt < CACHED_LAUNCH_WINDOW_MS;
}

function shellFile(request, clientId) {
  if (launchedFromCache(clientId)) {
    return caches.match(request).then((hit) => hit || fetch(request));
  }
  return fetch(request, { cache: 'no-store' })
    .then((res) => {
      if (usable(res)) { saveCopy(request, res); return res; }
      return caches.match(request).then((hit) => hit || res);
    }, () => caches.match(request).then((hit) => hit || Response.error()));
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
    event.respondWith(catalogue(request, event.clientId));
    return;
  }
  if (rel !== null && rel.startsWith('models/')) return; // anything else under models/: plain network

  const isNavigation = request.mode === 'navigate';
  if (isNavigation) {
    event.respondWith(launch(request, event.resultingClientId));
    return;
  }
  event.respondWith(shellFile(request, event.clientId));
});
