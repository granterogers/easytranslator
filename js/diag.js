// On-device problem log. Explicitly requested: when something goes wrong on
// a real phone ("error downloading, then the app froze") there has to be a
// record of what happened, because nothing can be reproduced from here.
//
// - Kept ONLY on this device (localStorage `lt_diag_log`), never sent
//   anywhere: this app has no backend, and the user shares it deliberately
//   from Settings (Copy / Share).
// - Never records what the user typed or the translations — only lengths,
//   language codes, timings, states and error names/messages.
// - Bounded: the newest MAX_ENTRIES events; writes are batched so logging
//   can't itself slow the app down.
// - Records main-thread stalls (a "freeze" shows up as a gap in a 1 s
//   heartbeat) and notices when the previous session ended in the middle of
//   a download or model load (on iOS that usually means the tab was killed
//   for memory).

import { APP_VERSION } from './version.js';

const LOG_KEY = 'lt_diag_log';
const INFLIGHT_KEY = 'lt_diag_inflight';
const MAX_ENTRIES = 400;
const FLUSH_MS = 400;
const HEARTBEAT_MS = 1000;
const STALL_REPORT_MS = 2500;

let entries = null;
let flushTimer = null;
let installed = false;
let heartbeatAt = 0;

function load() {
  if (entries) return entries;
  try {
    const raw = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    entries = Array.isArray(raw) ? raw : [];
  } catch (_) {
    entries = [];
  }
  return entries;
}

function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!entries) return;
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(entries));
  } catch (_) {
    // Storage full: keep the newest half and try once more.
    entries = entries.slice(-Math.floor(MAX_ENTRIES / 2));
    try { localStorage.setItem(LOG_KEY, JSON.stringify(entries)); } catch (__) { /* give up quietly */ }
  }
}

function scheduleFlush(now) {
  if (now) { flush(); return; }
  if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
}

function describeError(err) {
  if (!err) return null;
  if (typeof err === 'string') return { message: err };
  return {
    name: err.name || undefined,
    message: String(err.message || err).slice(0, 300),
    kind: err.kind || undefined,
    status: err.status || undefined,
  };
}

// level: 'info' | 'warn' | 'error'
export function log(event, detail = {}, level = 'info') {
  try {
    const list = load();
    const d = { ...detail };
    if (d.error) d.error = describeError(d.error);
    list.push({ t: Date.now(), level, event, ...(Object.keys(d).length ? { d } : {}) });
    if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
    // Errors are written straight away: the tab may be about to die.
    scheduleFlush(level === 'error');
  } catch (_) { /* logging must never break the app */ }
}

export const warn = (event, detail) => log(event, detail, 'warn');
export const error = (event, detail) => log(event, detail, 'error');

export function getEntries() {
  return load().slice();
}

export function clear() {
  entries = [];
  flush();
}

export function counts() {
  const list = load();
  return {
    total: list.length,
    errors: list.filter((e) => e.level === 'error').length,
    warnings: list.filter((e) => e.level === 'warn').length,
  };
}

// Plain text, newest last, ready to paste into a message.
export function exportText() {
  const header = [
    `Translate app problem log — v${APP_VERSION}`,
    `Exported ${new Date().toISOString()}`,
    `Device: ${navigator.userAgent}`,
    `Home Screen app: ${isStandalone() ? 'yes' : 'no'} · online: ${navigator.onLine ? 'yes' : 'no'}`,
    '',
  ];
  const lines = load().map((e) => {
    const time = new Date(e.t).toISOString().replace('T', ' ').slice(0, 19);
    const tag = e.level === 'error' ? 'ERROR' : e.level === 'warn' ? 'WARN ' : 'info ';
    return `${time} ${tag} ${e.event}${e.d ? ` ${JSON.stringify(e.d)}` : ''}`;
  });
  return header.concat(lines).join('\n');
}

function isStandalone() {
  return navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
}

// ---------- "Something long-running is happening" marker ----------
// Set when a download or model load starts, cleared when it ends. Still set
// at the next launch = the previous session ended in the middle of it.

// Keyed by `what`, so a download and a model load can overlap.
function readInflight() {
  try {
    const v = JSON.parse(localStorage.getItem(INFLIGHT_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_) {
    return {};
  }
}
export function beginInflight(what, detail = {}) {
  try {
    const all = readInflight();
    all[what] = { ...detail, at: Date.now() };
    localStorage.setItem(INFLIGHT_KEY, JSON.stringify(all));
  } catch (_) { /* ignore */ }
}
export function endInflight(what) {
  try {
    const all = readInflight();
    delete all[what];
    if (Object.keys(all).length) localStorage.setItem(INFLIGHT_KEY, JSON.stringify(all));
    else localStorage.removeItem(INFLIGHT_KEY);
  } catch (_) { /* ignore */ }
}

// ---------- Global hooks ----------

export function install() {
  if (installed) return;
  installed = true;

  const unfinished = readInflight();
  for (const [what, detail] of Object.entries(unfinished)) {
    error('previous-session-ended-unexpectedly', {
      during: what,
      ...detail,
      secondsAgo: detail.at ? Math.round((Date.now() - detail.at) / 1000) : undefined,
      hint: 'The app was closed or killed (often for memory) in the middle of this.',
    });
  }
  try { localStorage.removeItem(INFLIGHT_KEY); } catch (_) { /* ignore */ }

  log('app-start', {
    version: APP_VERSION,
    standalone: isStandalone(),
    online: navigator.onLine,
    deviceMemoryGB: navigator.deviceMemory || undefined,
    screen: `${screen.width}x${screen.height}@${window.devicePixelRatio || 1}`,
  });
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(({ quota, usage }) => {
      log('storage', { quotaMB: Math.round((quota || 0) / 1048576), usageMB: Math.round((usage || 0) / 1048576) });
    }).catch(() => {});
  }

  window.addEventListener('error', (e) => {
    error('uncaught-error', { error: e.error || e.message, where: e.filename ? `${e.filename.split('/').pop()}:${e.lineno}` : undefined });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    if (reason && (reason.benign || reason.name === 'OfflineSuperseded')) return;
    warn('unhandled-rejection', { error: reason });
  });
  window.addEventListener('online', () => log('network-online'));
  window.addEventListener('offline', () => warn('network-offline'));
  document.addEventListener('visibilitychange', () => {
    log(document.hidden ? 'app-hidden' : 'app-visible');
    if (document.hidden) flush();
    heartbeatAt = performance.now(); // time in the background isn't a stall
  });
  window.addEventListener('pagehide', () => flush());

  // Freeze detector: a 1 s heartbeat that fires late means the main thread
  // was blocked (or the whole app was starved). Only measured while the
  // page is visible — a backgrounded tab is throttled by design.
  heartbeatAt = performance.now();
  setInterval(() => {
    const now = performance.now();
    const late = now - heartbeatAt - HEARTBEAT_MS;
    heartbeatAt = now;
    if (late >= STALL_REPORT_MS && !document.hidden) {
      const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : undefined;
      warn('app-stalled', { seconds: Math.round(late / 100) / 10, jsHeapMB: mem });
    }
  }, HEARTBEAT_MS);
}
