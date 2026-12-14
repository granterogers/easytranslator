// Tier 2: Mozilla Bergamot (Marian, WASM) via the vendored, unmodified
// @browsermt/bergamot-translator 0.4.9 in /vendor/bergamot/.
//
// Rules this file enforces:
//   - At most ONE translator alive, for ONE route (one direction, or two
//     models for a pivot through English). A different route means: await
//     the old one's delete(), drop every reference, then create the new one.
//   - The engine only ever sees an installed-only registry (a blob: URL
//     built from this device's pack records, absolute file URLs), never the
//     public catalogue — so it can't wander off to download anything.
//   - Every call is bounded: 20 s when it includes loading models, 4 s
//     warm. A timeout or a worker error deletes the translator and marks the
//     route failed for the rest of the session; callers fall through to the
//     providers / dictionary exactly as before this feature existed.
//   - Engine calls are serialized through a latest-wins queue of our own,
//     so the engine's internal "supersede the pending request" never fires
//     against an unrelated caller (e.g. pre-warm stealing a user request).
//   - Crash marker: `lt_offline_loading` = {pair, attempts} is set before a
//     model load and cleared when it finishes. Two consecutive loads that
//     never finished (the page died mid-load) mark the route unsupported on
//     this device until the user taps "Try again".

import * as diag from '../diag.js';

const COLD_TIMEOUT_MS = 20000;
const WARM_TIMEOUT_MS = 4000;
const DELETE_TIMEOUT_MS = 2000;
const LOADING_KEY = 'lt_offline_loading';
const ENGINE_URL = new URL('../../vendor/bergamot/translator.js', import.meta.url).href;

export class OfflineSuperseded extends Error {
  constructor() { super('superseded'); this.name = 'OfflineSuperseded'; this.benign = true; }
}
export class OfflineEngineError extends Error {
  constructor(message) { super(message); this.name = 'OfflineEngineError'; }
}
export class UnsupportedDeviceError extends Error {
  constructor() { super('Offline translation stopped loading twice on this device'); this.name = 'UnsupportedDeviceError'; }
}

// ---------- Engine factory (replaceable by ?test=1 hooks) ----------

async function createRealEngine({ registry }) {
  const mod = await import(ENGINE_URL);
  const registryUrl = URL.createObjectURL(new Blob([JSON.stringify(registry)], { type: 'application/json' }));
  // `onerror` must NOT go in the options object: 0.4.9 posts its options to
  // the worker (`initialize(options)`), and a function can't be cloned —
  // the worker would never start. Set it on the backing instead.
  const backing = new mod.TranslatorBacking({ registryUrl, pivotLanguage: 'en', cacheSize: 1000, downloadTimeout: 0 });
  let onError = null;
  backing.onerror = (err) => { if (onError) onError(err); };
  const translator = new mod.LatencyOptimisedTranslator(backing.options, backing);
  return {
    kind: 'bergamot',
    setErrorHandler(fn) { onError = fn; },
    isBenign: (err) => err instanceof mod.SupersededError || err instanceof mod.CancelledError,
    async translate(text, from, to) {
      const res = await translator.translate({ from, to, text, html: false });
      return res.target.text;
    },
    async delete() {
      try { await translator.delete(); } finally { URL.revokeObjectURL(registryUrl); }
    },
  };
}

let engineFactory = createRealEngine;
export function setEngineFactory(factory) { engineFactory = factory || createRealEngine; }

// ---------- Timings (read by ?test=1 hooks) ----------

export const timings = [];
function recordTiming(kind, ms, route) {
  timings.push({ kind, ms: Math.round(ms), route, at: Date.now() });
  if (timings.length > 500) timings.shift();
}

// ---------- Crash marker ----------

function readMarker() {
  try { return JSON.parse(localStorage.getItem(LOADING_KEY) || 'null'); } catch (_) { return null; }
}
let reportedUnsupported = false;
export function isUnsupportedOnDevice(routeKey) {
  const m = readMarker();
  const unsupported = Boolean(m && m.pair === routeKey && m.attempts >= 2);
  if (unsupported && !reportedUnsupported) {
    reportedUnsupported = true;
    diag.error('engine-stopped-loading-twice', { route: routeKey, hint: 'The app closed twice while loading this model (often memory). Showing "Try again".' });
  }
  return unsupported;
}
export function resetCrashMarker() {
  localStorage.removeItem(LOADING_KEY);
}
function markLoading(routeKey) {
  const m = readMarker();
  const attempts = m && m.pair === routeKey ? (m.attempts || 0) + 1 : 1;
  localStorage.setItem(LOADING_KEY, JSON.stringify({ pair: routeKey, attempts }));
}
function clearLoading(routeKey) {
  const m = readMarker();
  if (m && m.pair === routeKey) localStorage.removeItem(LOADING_KEY);
}

// ---------- The one live translator ----------

let current = null; // { key, engine, warm }
const failedRoutes = new Set();
let loadingNow = false;

export const routeKey = (from, to) => `${from}>${to}`;
export function isRouteFailed(key) { return failedRoutes.has(key); }
export function clearRouteFailure(key) { failedRoutes.delete(key); }
export function isWarm(from, to) { return Boolean(current && current.warm && current.key === routeKey(from, to)); }
export function isLoading() { return loadingNow; }
export function hasTranslator() { return Boolean(current); }

async function disposeCurrent() {
  const old = current;
  current = null; // drop every reference first
  if (!old) return;
  await Promise.race([
    old.engine.delete().catch(() => {}),
    new Promise((r) => setTimeout(r, DELETE_TIMEOUT_MS)), // a hung worker can't block the next pair
  ]);
}

export async function unload() {
  await enqueue(() => disposeCurrent(), { priority: 'system' }).catch(() => {});
}

// ---------- Latest-wins queue ----------

let busy = false;
let waiting = null;

function enqueue(job, { priority = 'user' } = {}) {
  return new Promise((resolve, reject) => {
    if (waiting) {
      if (priority === 'warm') { reject(new OfflineSuperseded()); return; } // never displace a real request
      waiting.reject(new OfflineSuperseded());
    }
    waiting = { job, resolve, reject };
    pump();
  });
}

async function pump() {
  if (busy || !waiting) return;
  const w = waiting;
  waiting = null;
  busy = true;
  try {
    w.resolve(await w.job());
  } catch (err) {
    w.reject(err);
  } finally {
    busy = false;
    pump();
  }
}

export function isIdle() { return !busy && !waiting; }

// ---------- Translate ----------

// `getRegistry(pairKeys)` returns the installed-only registry for the route,
// or null when anything is missing (checked against Cache Storage by the
// caller before it ever gets here).
async function runOnEngine({ text, from, to, pairKeys, getRegistry, kind }) {
  const key = routeKey(from, to);
  if (failedRoutes.has(key)) throw new OfflineEngineError('Offline engine failed earlier this session');
  if (isUnsupportedOnDevice(key)) throw new UnsupportedDeviceError();

  if (!current || current.key !== key) {
    await disposeCurrent();
    const registry = await getRegistry(pairKeys);
    if (!registry) throw new OfflineEngineError('Offline pack is not installed');
    current = { key, engine: await engineFactory({ registry, from, to }), warm: false };
  }

  const session = current;
  const cold = !session.warm;
  const started = performance.now();
  let timer = null;
  let rejectOnError = null;
  const failure = new Promise((_, reject) => {
    rejectOnError = reject;
    timer = setTimeout(() => reject(new OfflineEngineError(cold ? 'Offline model took too long to load' : 'Offline translation took too long')), cold ? COLD_TIMEOUT_MS : WARM_TIMEOUT_MS);
  });
  session.engine.setErrorHandler((err) => rejectOnError(new OfflineEngineError(`Offline engine stopped: ${(err && err.message) || err}`)));

  if (cold) {
    markLoading(key);
    loadingNow = true;
    diag.log('engine-load-start', { route: key, kind });
    diag.beginInflight('model-load', { route: key });
  }
  try {
    const out = await Promise.race([session.engine.translate(text, from, to), failure]);
    if (cold) {
      clearLoading(key);
      session.warm = true;
      diag.log('engine-load-done', { route: key, ms: Math.round(performance.now() - started) });
    }
    recordTiming(cold ? 'cold' : (from !== 'en' && to !== 'en' ? 'pivot' : kind), performance.now() - started, key);
    return out;
  } catch (err) {
    if (session.engine.isBenign && session.engine.isBenign(err)) throw new OfflineSuperseded();
    // Timeout or crash: tear it down, never try this route again this session.
    diag.error('engine-failed', { route: key, cold, ms: Math.round(performance.now() - started), error: err });
    failedRoutes.add(key);
    if (current === session) await disposeCurrent();
    throw err instanceof OfflineEngineError ? err : new OfflineEngineError((err && err.message) || 'Offline engine error');
  } finally {
    clearTimeout(timer);
    session.engine.setErrorHandler(null);
    if (cold) { loadingNow = false; diag.endInflight('model-load'); }
  }
}

export function translate(opts) {
  return enqueue(() => runOnEngine({ ...opts, kind: 'warm' }));
}

// Loads the route's models and runs one throwaway word straight on the
// engine (no history row, no UI). Skipped if real work is queued.
export function prewarm(opts) {
  if (!isIdle()) return Promise.resolve(false);
  if (isWarm(opts.from, opts.to)) return Promise.resolve(true);
  return enqueue(() => runOnEngine({ ...opts, text: 'Hello', kind: 'prewarm' }), { priority: 'warm' })
    .then(() => true, () => false);
}
