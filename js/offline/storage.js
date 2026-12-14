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

// The public catalogue — only ever used for the download UI and update
// checks, never handed to the engine. A 404 (or any failure) means offline
// translation simply isn't offered: `null`, no error shown anywhere.
export function loadCatalogue({ refresh = false } = {}) {
  if (!cataloguePromise || refresh) {
    cataloguePromise = fetch(abs('models/registry.json'), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => (json && typeof json === 'object' && json.$languages ? json : null))
      .catch(() => null);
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

export class QuotaError extends Error {
  constructor(message) { super(message); this.name = 'QuotaError'; }
}

function isQuotaError(err) {
  return err && (err.name === 'QuotaExceededError' || err.name === 'QuotaError' || /quota/i.test(err.message || ''));
}

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchVerified(file, onBytes, signal) {
  const res = await fetch(file.name, { cache: 'no-store', credentials: 'omit', signal });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const type = res.headers.get('Content-Type');
  const chunks = [];
  let received = 0;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      if (received > MAX_MODEL_FILE) throw new Error('Model file too large');
      onBytes(value.byteLength);
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    chunks.push(buf);
    onBytes(buf.byteLength);
  }
  const blob = new Blob(chunks);
  const digest = hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  if (file.expectedSha256Hash && digest !== file.expectedSha256Hash) {
    throw new Error('Downloaded file failed its integrity check');
  }
  return { blob, type: type || 'application/octet-stream' };
}

// The engine's own files, stored with their ORIGINAL response headers so
// the .wasm keeps Content-Type: application/wasm (instantiateStreaming
// refuses anything else).
async function ensureVendorFiles(cache) {
  for (const rel of VENDOR_FILES) {
    const url = abs(rel);
    if (await cache.match(url)) continue;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not fetch the offline engine (${res.status})`);
    await cache.put(url, res);
  }
}

export async function deleteVendorFiles() {
  if (!('caches' in self)) return;
  const cache = await caches.open(MODELS_CACHE);
  await Promise.all(VENDOR_FILES.map((rel) => cache.delete(abs(rel))));
}

// Downloads one language (xx->en and en->xx). `onProgress({loaded, total})`.
// Records the pack only after every file has been verified and stored.
export async function downloadPack(code, onProgress = () => {}, { signal } = {}) {
  const catalogue = await loadCatalogue();
  const entries = catalogue && resolvedEntriesFor(catalogue, code);
  if (!entries) throw new Error("Offline translation isn't available for this pair");
  const meta = catalogueLanguages(catalogue)[code];
  const files = filesOf(entries);
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  let loaded = 0;
  onProgress({ loaded, total });

  const cache = await caches.open(MODELS_CACHE);
  try {
    await ensureVendorFiles(cache);
    // In parallel, but each file is verified and stored the moment it
    // finishes, so at most the in-flight files are held in memory at once.
    // One failure aborts the rest, and nothing is cleaned up until every
    // task has settled (so no late cache.put lands after the cleanup).
    const inner = new AbortController();
    if (signal) signal.addEventListener('abort', () => inner.abort(), { once: true });
    const outcomes = await Promise.allSettled(files.map(async (file) => {
      try {
        const { blob, type } = await fetchVerified(file, (n) => {
          loaded += n;
          onProgress({ loaded: Math.min(loaded, total), total });
        }, inner.signal);
        if (inner.signal.aborted) throw new Error('Download cancelled');
        await cache.put(file.name, new Response(blob, { headers: { 'Content-Type': type, 'Content-Length': String(blob.size) } }));
      } catch (err) {
        inner.abort();
        throw err;
      }
    }));
    const failed = outcomes.find((o) => o.status === 'rejected' && isQuotaError(o.reason))
      || outcomes.find((o) => o.status === 'rejected' && !/abort|cancel/i.test(`${o.reason && o.reason.name} ${o.reason && o.reason.message}`))
      || outcomes.find((o) => o.status === 'rejected');
    if (failed) throw failed.reason;
  } catch (err) {
    // Nothing partial survives: every file of THIS download that isn't
    // also part of an already-installed pack is deleted again.
    await Promise.all(files.filter((f) => !isInstalledFile(f.name)).map((f) => cache.delete(f.name))).catch(() => {});
    if (!Object.keys(getPacks()).length) await deleteVendorFiles().catch(() => {});
    if (isQuotaError(err)) throw new QuotaError('Not enough space on this device');
    throw err;
  }

  const packs = getPacks();
  packs[code] = {
    bytes: files.reduce((s, f) => s + (f.size || 0), 0),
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
    throw new QuotaError('Not enough space on this device');
  }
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
