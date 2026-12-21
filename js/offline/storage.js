// Offline language packs: the public catalogue (models/registry.json),
// what's installed on this device, the storage budget, and the download /
// remove mechanics. No engine code here — see bergamot.js / native.js.
//
// Storage layout:
//   - Cache Storage `offline-models-v1` holds every model file (keyed by its
//     absolute URL) plus the vendored engine (/vendor/bergamot/*). The name
//     deliberately does NOT start with sw.js's CACHE_PREFIX, so a deploy's
//     cache cleanup never touches it (the bug fixed in 43d9932).
//   - localStorage `lt_offline_packs` records each installed language:
//     {code: {bytes, variant, modelVersion, files:[absolute URLs],
//             registryEntries, downloadedAt, lastUsed}}
//     A pack is only recorded after every one of its files is verified and
//     stored; a failed download deletes whatever it had already stored.

import { Sha256 } from './sha256.js';

export const MODELS_CACHE = 'offline-models-v1';
const PACKS_KEY = 'lt_offline_packs';
const MB = 1024 * 1024;
const MAX_BUDGET = 400 * MB;
const MAX_MODEL_FILE = 60 * MB;
const LAST_USED_THROTTLE_MS = 60 * 1000;

export const VENDOR_FILES = [
  'vendor/bergamot/translator.js',
  'vendor/bergamot/worker/translator-worker.js',
  'vendor/bergamot/worker/bergamot-translator-worker.js',
  'vendor/bergamot/worker/bergamot-translator-worker.wasm',
];

const abs = (rel) => new URL(rel, document.baseURI).href;
const PAIR_KEY_RE = /^[a-z]{2}[a-z]{2}$/;

let budgetOverrideBytes = null;
export function setBudgetOverrideMB(mb) {
  budgetOverrideBytes = Number.isFinite(mb) && mb > 0 ? mb * MB : null;
}

// ---------- Catalogue ----------

let cataloguePromise = null;
let lastGoodCatalogue = null;

// The public catalogue — only ever used for the download UI and update
// checks, never handed to the engine. A 404 (or any failure) means offline
// translation simply isn't offered: `null`, no error shown anywhere. A
// failed load isn't remembered (the next call tries again — the app may
// have started with no signal), and a failed refresh keeps the last good one.
export function loadCatalogue({ refresh = false } = {}) {
  if (!cataloguePromise || refresh) {
    const p = fetch(abs('models/registry.json'), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => (json && typeof json === 'object' && json.$languages ? json : null))
      .catch(() => null)
      .then((cat) => {
        if (cat) lastGoodCatalogue = cat;
        else if (cataloguePromise === p) cataloguePromise = null;
        return cat || lastGoodCatalogue;
      });
    cataloguePromise = p;
  }
  return cataloguePromise;
}

export function catalogueLanguages(catalogue) {
  return catalogue && catalogue.$languages ? catalogue.$languages : {};
}

// Registry entries for one language (xx->en and en->xx), with every file
// name resolved to an absolute URL — what gets saved with the pack and
// later fed to the engine inside an installed-only registry.
function resolvedEntriesFor(catalogue, code) {
  const meta = catalogueLanguages(catalogue)[code];
  if (!meta) return null;
  const entries = {};
  for (const pair of meta.pairs || [`${code}en`, `en${code}`]) {
    const entry = catalogue[pair];
    if (!PAIR_KEY_RE.test(pair) || !entry) return null;
    const resolved = {};
    for (const [part, file] of Object.entries(entry)) {
      if (part === 'config') { resolved.config = file; continue; }
      if (!file || !file.name) continue;
      if (part === 'model' && file.size > MAX_MODEL_FILE) return null; // never a large model
      resolved[part] = { ...file, name: new URL(file.name, document.baseURI).href };
    }
    entries[pair] = resolved;
  }
  return entries;
}

function filesOf(entries) {
  const files = [];
  for (const entry of Object.values(entries)) {
    for (const [part, file] of Object.entries(entry)) {
      if (part !== 'config' && file && file.name) files.push(file);
    }
  }
  return files;
}

// ---------- Installed packs ----------

export function getPacks() {
  try {
    const raw = JSON.parse(localStorage.getItem(PACKS_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (_) {
    return {};
  }
}

function savePacks(packs) {
  localStorage.setItem(PACKS_KEY, JSON.stringify(packs));
}

export function isInstalled(code) {
  return Boolean(getPacks()[code]);
}

const lastTouched = new Map();
export function touchLastUsed(codes) {
  const now = Date.now();
  const packs = getPacks();
  let changed = false;
  for (const code of codes) {
    if (!packs[code]) continue;
    if (now - (lastTouched.get(code) || 0) < LAST_USED_THROTTLE_MS) continue;
    lastTouched.set(code, now);
    packs[code].lastUsed = now;
    changed = true;
  }
  if (changed) savePacks(packs);
}

// Every file the given packs need is actually present in Cache Storage
// (the browser can evict it without telling us).
export async function filesPresent(codes) {
  if (!('caches' in self)) return false;
  const cache = await caches.open(MODELS_CACHE);
  const packs = getPacks();
  const urls = [...VENDOR_FILES.map(abs)];
  for (const code of codes) {
    if (!packs[code]) return false;
    urls.push(...packs[code].files);
  }
  const hits = await Promise.all(urls.map((u) => cache.match(u)));
  return hits.every(Boolean);
}

// Startup: drop pack records whose files have gone missing. Returns the
// codes that were dropped so the UI can offer a re-download.
export async function reconcile() {
  if (!('caches' in self)) return [];
  const stale = getPartial();
  if (stale && (!stale.at || Date.now() - stale.at > PARTIAL_MAX_AGE_MS)) {
    await discardPartial(await caches.open(MODELS_CACHE)).catch(() => {});
  }
  const packs = getPacks();
  const codes = Object.keys(packs);
  if (!codes.length) return [];
  const cache = await caches.open(MODELS_CACHE);
  const vendorOk = (await Promise.all(VENDOR_FILES.map((f) => cache.match(abs(f))))).every(Boolean);
  const dropped = [];
  for (const code of codes) {
    const ok = vendorOk && (await Promise.all(packs[code].files.map((u) => cache.match(u)))).every(Boolean);
    if (!ok) {
      dropped.push(code);
      const orphaned = packs[code].files;
      delete packs[code];
      // Free whatever survived of a half-evicted pack.
      await Promise.all(orphaned.filter((u) => !Object.values(packs).some((p) => p.files.includes(u))).map((u) => cache.delete(u)));
    }
  }
  if (dropped.length) savePacks(packs);
  return dropped;
}

// Installed-only registry for the engine: just the given pair keys, from
// installed packs, with absolute URLs. Returns null if anything is missing.
export function installedRegistry(pairKeys) {
  const packs = getPacks();
  const registry = {};
  for (const pair of pairKeys) {
    const owner = Object.values(packs).find((p) => p.registryEntries && p.registryEntries[pair]);
    if (!owner) return null;
    registry[pair] = owner.registryEntries[pair];
  }
  return registry;
}

// ---------- Budget ----------

export function packBytes(packs = getPacks()) {
  return Object.values(packs).reduce((sum, p) => sum + (p.bytes || 0), 0);
}

export async function budget() {
  const ours = packBytes();
  if (budgetOverrideBytes !== null) return { budgetBytes: budgetOverrideBytes, usedBytes: ours };
  let budgetBytes = MAX_BUDGET;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const { quota, usage } = await navigator.storage.estimate();
      if (Number.isFinite(quota) && Number.isFinite(usage) && quota > 0) {
        budgetBytes = Math.min(MAX_BUDGET, 0.5 * (quota - usage + ours));
      }
    }
  } catch (_) { /* keep the default */ }
  return { budgetBytes: Math.max(0, budgetBytes), usedBytes: ours };
}

// Which installed packs to remove so `needBytes` fits: least-recently-used
// first, never the `protectedCodes` (the current pair's languages).
export async function planRoom(needBytes, protectedCodes = []) {
  const { budgetBytes, usedBytes } = await budget();
  const packs = getPacks();
  const removable = Object.entries(packs)
    .filter(([code]) => !protectedCodes.includes(code))
    .map(([code, p]) => ({ code, bytes: p.bytes || 0, lastUsed: p.lastUsed || p.downloadedAt || 0 }))
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const fits = usedBytes + needBytes <= budgetBytes;
  const preselected = [];
  let projected = usedBytes;
  for (const r of removable) {
    if (projected + needBytes <= budgetBytes) break;
    preselected.push(r.code);
    projected -= r.bytes;
  }
  const possible = projected + needBytes <= budgetBytes;
  return { fits, possible, budgetBytes, usedBytes, needBytes, removable, preselected };
}

// ---------- Download ----------
//
// Rebuilt after a real report from an iPhone: "error downloading, then the
// app froze". The first version fetched every file of a language at once,
// held each ~32 MB model in memory three times over to hash it, gave up for
// good on the first network hiccup, deleted everything it had, and showed
// the same "check your connection" toast whatever the cause. Now:
//   - one file at a time, streamed straight into Cache Storage while an
//     incremental SHA-256 (sha256.js) checks it — memory stays flat;
//   - each file retries (with backoff) on a dropped connection, a stall
//     (no bytes for STALL_MS), a server hiccup or one damaged copy, and
//     waits for the phone to come back online first;
//   - finished files survive a failure (`lt_offline_partial`), so the next
//     tap resumes instead of starting from 0%;
//   - failures are DownloadErrors with a `kind`, so the UI can say what
//     actually went wrong (index.js: describeDownloadError()).

const PARTIAL_KEY = 'lt_offline_partial';
const STALL_MS = 30 * 1000;
const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [1500, 4000, 10000];
const ONLINE_WAIT_MS = 45 * 1000;
const PARTIAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export class QuotaError extends Error {
  constructor(message) { super(message); this.name = 'QuotaError'; this.kind = 'quota'; }
}

// kind: 'offline' | 'network' | 'stalled' | 'http' | 'integrity' |
//       'storage' | 'unavailable' | 'cancelled' | 'unknown'
export class DownloadError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'DownloadError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

function isQuotaError(err) {
  return err && (err.name === 'QuotaExceededError' || err.name === 'QuotaError' || /quota|exceeded the storage|not enough space/i.test(err.message || ''));
}

// What a failed fetch / read / cache.put actually means.
function classify(err, { stalled = false, cancelled = false, midStream = false } = {}) {
  if (err instanceof DownloadError || err instanceof QuotaError) return err;
  if (isQuotaError(err)) return new QuotaError('Not enough space on this device');
  if (cancelled) return new DownloadError('cancelled', 'Download cancelled');
  if (stalled) return new DownloadError('stalled', 'No data received for 30 seconds');
  // The server had started sending the file and it stopped short: whatever
  // the browser calls it (Firefox: a bare NS_ERROR_FAILURE), that's the
  // connection dropping.
  if (midStream) {
    return new DownloadError(navigator.onLine === false ? 'offline' : 'network', `Connection lost mid-file (${(err && err.message) || err})`);
  }
  const msg = `${(err && err.name) || ''} ${(err && err.message) || err}`;
  // Chrome "Failed to fetch", Safari "Load failed" / "The network connection
  // was lost", Firefox "NetworkError when attempting to fetch resource".
  if ((err && err.name === 'TypeError') || /network|load failed|failed to fetch|connection|internet|offline/i.test(msg)) {
    return new DownloadError(navigator.onLine === false ? 'offline' : 'network', (err && err.message) || 'Network error');
  }
  if (err && err.name === 'AbortError') return new DownloadError('network', 'The download was interrupted');
  return new DownloadError('unknown', (err && err.message) || String(err), { cause: err });
}

function retryable(err, attempt) {
  if (!(err instanceof DownloadError)) return false;
  if (['offline', 'network', 'stalled'].includes(err.kind)) return true;
  if (err.kind === 'http') return err.status >= 500 || err.status === 408 || err.status === 429;
  if (err.kind === 'integrity') return attempt < 2; // one damaged copy can be bad luck; two is the network
  return false;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DownloadError('cancelled', 'Download cancelled')); }, { once: true });
  });
}

// Resolves when the browser says it's online again (or after `ms`).
function waitForOnline(ms, signal) {
  if (navigator.onLine !== false) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); window.removeEventListener('online', on); resolve(v); };
    const on = () => done(true);
    const t = setTimeout(() => done(navigator.onLine !== false), ms);
    window.addEventListener('online', on);
    if (signal) signal.addEventListener('abort', () => done(false), { once: true });
  });
}

// Streaming Cache.put support: if the browser can't store a streamed body
// we fall back to buffering ONE file (still far less than before).
let streamingPut = typeof ReadableStream === 'function';

// One attempt at one file: fetch → hash + count while streaming into the
// cache → verify → keep or delete. `onBytes(n)` reports progress, and is
// called with a negative number to take back a failed attempt's bytes.
// An explicit download asks the network directly: sw.js lets any request
// carrying this marker straight through (the cache key stays the plain
// URL). `cache: 'no-store'` alone isn't a reliable signal — Chromium
// reports such requests to the worker as 'reload' when DevTools-style
// interception is on, and then every 30 MB file streamed through the
// worker (which also kept a pending update from activating).
export const DOWNLOAD_MARKER = 'download=1';
function downloadUrl(url) {
  return `${url}${url.includes('?') ? '&' : '?'}${DOWNLOAD_MARKER}`;
}

async function fetchStoreOnce(file, cache, onBytes, signal) {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
  let stalled = false;
  let stallTimer = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; ctrl.abort(); }, STALL_MS);
  };
  let received = 0;
  let fetched = false;
  const hasher = new Sha256();
  const count = (value) => {
    received += value.byteLength;
    if (received > MAX_MODEL_FILE) throw new DownloadError('integrity', 'File is larger than expected');
    hasher.update(value);
    armStall();
    onBytes(value.byteLength);
  };
  armStall();
  try {
    const res = await fetch(downloadUrl(file.name), { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    fetched = true;
    if (!res.ok) throw new DownloadError('http', `The server answered ${res.status}`, { status: res.status });
    const headers = { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream' };
    if (file.size) headers['Content-Length'] = String(file.size);
    let body;
    if (streamingPut && res.body && res.body.getReader) {
      const reader = res.body.getReader();
      // A dropped connection errors the source; the failure is reported
      // through pull()/cache.put below, so these two copies of it must not
      // surface as unhandled rejections (Firefox: "Error in input stream").
      reader.closed.catch(() => {});
      body = new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) { controller.close(); return; }
          count(value);
          controller.enqueue(value);
        },
        cancel(reason) { return reader.cancel(reason).catch(() => {}); },
      });
    } else {
      const chunks = [];
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          count(value);
          chunks.push(value);
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        count(buf);
        chunks.push(buf);
      }
      body = new Blob(chunks);
    }
    try {
      await cache.put(file.name, new Response(body, { headers }));
    } catch (err) {
      // Nothing was read: this browser can't store a streamed body. Use the
      // buffered path from now on and let the caller retry straight away.
      if (streamingPut && received === 0 && !stalled && !(signal && signal.aborted) && !isQuotaError(err) && err && err.name === 'TypeError') {
        streamingPut = false;
        throw new DownloadError('retry-buffered', 'Streaming into the cache is not supported here');
      }
      throw err;
    }
    const digest = hasher.hex();
    if ((file.size && received !== file.size) || (file.expectedSha256Hash && digest !== file.expectedSha256Hash)) {
      await cache.delete(file.name).catch(() => {});
      throw new DownloadError('integrity', file.size && received !== file.size
        ? `File arrived incomplete (${received} of ${file.size} bytes)`
        : 'File arrived damaged (checksum mismatch)');
    }
  } catch (err) {
    if (received) onBytes(-received);
    throw classify(err, {
      stalled,
      cancelled: Boolean(signal && signal.aborted) && !stalled,
      midStream: fetched && !(err instanceof DownloadError) && (!file.size || received < file.size),
    });
  } finally {
    clearTimeout(stallTimer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

async function fetchStoreWithRetry(file, cache, onBytes, { signal, log }) {
  for (let attempt = 1; ; attempt++) {
    if (navigator.onLine === false) {
      log('download-waiting-for-network', { file: file.name.split('/').pop() }, 'warn');
      if (!(await waitForOnline(ONLINE_WAIT_MS, signal))) throw new DownloadError('offline', 'This device is offline');
    }
    try {
      await fetchStoreOnce(file, cache, onBytes, signal);
      return;
    } catch (err) {
      if (err.kind === 'retry-buffered') { log('download-buffered-mode', {}, 'warn'); attempt--; continue; }
      const last = attempt >= MAX_ATTEMPTS || !retryable(err, attempt) || (signal && signal.aborted);
      log(last ? 'download-file-failed' : 'download-retry', {
        file: file.name.split('/').pop(), attempt, kind: err.kind, status: err.status, error: err,
      }, last ? 'error' : 'warn');
      if (last) { err.attempts = attempt; throw err; }
      await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)], signal);
    }
  }
}

// The engine's own files, stored with their ORIGINAL response headers so
// the .wasm keeps Content-Type: application/wasm (instantiateStreaming
// refuses anything else). Small, so no streaming hash — but the same
// retries as the models.
async function ensureVendorFiles(cache, { signal, log = () => {} } = {}) {
  for (const rel of VENDOR_FILES) {
    const url = abs(rel);
    if (await cache.match(url)) continue;
    for (let attempt = 1; ; attempt++) {
      try {
        if (navigator.onLine === false && !(await waitForOnline(ONLINE_WAIT_MS, signal))) {
          throw new DownloadError('offline', 'This device is offline');
        }
        const res = await fetch(downloadUrl(url), { cache: 'no-store', signal });
        if (!res.ok) throw new DownloadError('http', `The server answered ${res.status}`, { status: res.status, file: rel });
        await cache.put(url, res);
        break;
      } catch (raw) {
        const err = classify(raw, { cancelled: Boolean(signal && signal.aborted) });
        const last = attempt >= MAX_ATTEMPTS || !retryable(err, attempt);
        log(last ? 'download-file-failed' : 'download-retry', { file: rel.split('/').pop(), attempt, kind: err.kind, error: err }, last ? 'error' : 'warn');
        if (last) throw err;
        await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)], signal);
      }
    }
  }
}

export async function deleteVendorFiles() {
  if (!('caches' in self)) return;
  const cache = await caches.open(MODELS_CACHE);
  await Promise.all(VENDOR_FILES.map((rel) => cache.delete(abs(rel))));
}

// ---------- Interrupted downloads (resume) ----------

export function getPartial() {
  try {
    const p = JSON.parse(localStorage.getItem(PARTIAL_KEY) || 'null');
    return p && typeof p.code === 'string' && Array.isArray(p.files) ? p : null;
  } catch (_) {
    return null;
  }
}

function savePartial(p) {
  try { localStorage.setItem(PARTIAL_KEY, JSON.stringify(p)); } catch (_) { /* resume is best-effort */ }
}

async function discardPartial(cache) {
  const p = getPartial();
  localStorage.removeItem(PARTIAL_KEY);
  if (!p) return;
  await Promise.all(p.files.filter((u) => !isInstalledFile(u)).map((u) => cache.delete(u))).catch(() => {});
  if (!Object.keys(getPacks()).length) await deleteVendorFiles().catch(() => {});
}

// How far an interrupted download of `code` got: {loaded, total} or null.
export async function partialProgress(code) {
  const p = getPartial();
  if (!p || p.code !== code) return null;
  return { loaded: p.loaded || 0, total: p.total || 0 };
}

// Downloads one language (xx->en and en->xx). `onProgress({loaded, total})`.
// Records the pack only after every file has been verified and stored.
// `log(event, detail, level)` receives every retry and failure.
export async function downloadPack(code, onProgress = () => {}, { signal, log = () => {} } = {}) {
  const catalogue = await loadCatalogue();
  if (!catalogue) throw new DownloadError(navigator.onLine === false ? 'offline' : 'unavailable', "Couldn't load the list of offline languages");
  const entries = resolvedEntriesFor(catalogue, code);
  if (!entries) throw new DownloadError('unavailable', "Offline translation isn't available for this pair");
  const meta = catalogueLanguages(catalogue)[code];
  // Smallest first: early progress, and more finished files to resume from.
  const files = filesOf(entries).sort((a, b) => (a.size || 0) - (b.size || 0));
  const total = files.reduce((s, f) => s + (f.size || 0), 0);

  let cache;
  try {
    cache = await caches.open(MODELS_CACHE);
  } catch (err) {
    throw new DownloadError('storage', `This browser won't let the app store files (${(err && err.message) || err})`);
  }

  const previous = getPartial();
  if (previous && previous.code !== code) await discardPartial(cache);
  const done = new Set();
  if (previous && previous.code === code) {
    for (const url of previous.files) {
      if (files.some((f) => f.name === url) && await cache.match(url)) done.add(url);
    }
  }
  let loaded = files.filter((f) => done.has(f.name)).reduce((s, f) => s + (f.size || 0), 0);
  if (done.size) log('download-resume', { code, savedMB: Math.round(loaded / MB), totalMB: Math.round(total / MB) });
  onProgress({ loaded, total });
  const report = (n) => {
    loaded = Math.max(0, loaded + n);
    onProgress({ loaded: Math.min(loaded, total), total });
  };

  try {
    await ensureVendorFiles(cache, { signal, log });
    for (const file of files) {
      if (done.has(file.name)) continue;
      if (signal && signal.aborted) throw new DownloadError('cancelled', 'Download cancelled');
      await fetchStoreWithRetry(file, cache, report, { signal, log });
      done.add(file.name);
      savePartial({ code, files: [...done], loaded, total, at: Date.now() });
    }
  } catch (raw) {
    const err = classify(raw);
    err.loaded = loaded;
    err.total = total;
    if (err instanceof QuotaError) {
      // Out of space: keeping half a language helps nobody.
      await discardPartial(cache);
      throw err;
    }
    // Everything already verified stays for the next tap to resume from.
    if (done.size) savePartial({ code, files: [...done], loaded, total, at: Date.now() });
    else if (!Object.keys(getPacks()).length) await deleteVendorFiles().catch(() => {});
    throw err;
  }

  const packs = getPacks();
  packs[code] = {
    bytes: total,
    variant: meta.variant || null,
    modelVersion: meta.modelVersion || null,
    files: files.map((f) => f.name),
    registryEntries: entries,
    downloadedAt: Date.now(),
    lastUsed: Date.now(),
  };
  try {
    savePacks(packs);
  } catch (err) {
    await Promise.all(files.map((f) => cache.delete(f.name)));
    localStorage.removeItem(PARTIAL_KEY);
    throw new QuotaError('Not enough space on this device');
  }
  localStorage.removeItem(PARTIAL_KEY);
  return packs[code];
}

function isInstalledFile(url) {
  return Object.values(getPacks()).some((p) => p.files.includes(url));
}

export async function removePack(code) {
  const packs = getPacks();
  const pack = packs[code];
  delete packs[code];
  savePacks(packs);
  if ('caches' in self) {
    const cache = await caches.open(MODELS_CACHE);
    if (pack) await Promise.all(pack.files.filter((u) => !isInstalledFile(u)).map((u) => cache.delete(u)));
    if (!Object.keys(packs).length) await deleteVendorFiles();
  }
}

export async function summary() {
  const catalogue = await loadCatalogue();
  const langs = catalogueLanguages(catalogue);
  const packs = getPacks();
  const { budgetBytes, usedBytes } = await budget();
  return {
    available: Boolean(catalogue),
    budgetBytes,
    usedBytes,
    packs: Object.entries(packs).map(([code, p]) => ({
      code,
      bytes: p.bytes || 0,
      variant: p.variant,
      lastUsed: p.lastUsed || p.downloadedAt || null,
      updateAvailable: Boolean(langs[code] && p.modelVersion && langs[code].modelVersion !== p.modelVersion),
    })),
  };
}

export async function catalogueBytes(code) {
  const catalogue = await loadCatalogue();
  const meta = catalogueLanguages(catalogue)[code];
  return meta ? meta.bytes : null;
}
