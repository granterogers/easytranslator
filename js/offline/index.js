// Offline (on-device) translation — the only module js/main.js talks to.
// Loaded lazily with dynamic import() after first paint; main.js wraps
// every call in try/catch, so any failure here leaves the app behaving
// exactly as it did before this feature existed.
//
// Tiers, tried in order for a pair:
//   1. native   — the browser's built-in Translator API (native.js)
//   2. bergamot — Mozilla's Marian models in WASM, per-language packs (bergamot.js)
// History replay and the bundled dictionary (tier 3) stay in main.js.

import * as storage from './storage.js';
import * as bergamot from './bergamot.js';
import * as native from './native.js';
import * as diag from '../diag.js';

export { OfflineSuperseded } from './bergamot.js';

// App codes (FALLBACK_LANGUAGES and the live LibreTranslate list, whose codes
// can differ — e.g. 'pb') -> offline pack codes. Explicit: anything not
// listed is unsupported offline, whatever the catalogue says.
const TO_PACK = {
  en: 'en', bg: 'bg', es: 'es', pt: 'pt', pb: 'pt', fr: 'fr', de: 'de', it: 'it',
  ru: 'ru', el: 'el', tr: 'tr', hi: 'hi',
};

let catalogue = null;
let droppedThisSession = new Set();
let downloading = null; // { code, loaded, total }
let getLanguageName = (code) => code;
let testMode = false;

// ---------- Setup ----------

export async function init({ languageName } = {}) {
  if (languageName) getLanguageName = languageName;
  const params = new URLSearchParams(location.search);
  testMode = params.get('test') === '1';
  if (testMode) installTestHooks(params);
  const [cat, dropped] = await Promise.all([
    storage.loadCatalogue(),
    storage.reconcile().catch(() => []),
  ]);
  catalogue = cat;
  droppedThisSession = new Set(dropped);
  if (dropped.length) diag.warn('offline-packs-evicted', { codes: dropped });
  const packs = Object.keys(storage.getPacks());
  const partial = storage.getPartial();
  diag.log('offline-init', {
    catalogue: Boolean(cat), installed: packs, nativeApi: native.isSupported(),
    partial: partial ? { code: partial.code, files: partial.files.length } : undefined,
  });
  // Started with no signal: the catalogue (and so the download button)
  // comes back as soon as the connection does.
  window.addEventListener('online', () => { refreshUi(); renderSettings(); });
}

async function ensureCatalogue() {
  if (!catalogue) {
    catalogue = await storage.loadCatalogue();
    // Arrived late (the app started with no signal): the language lists
    // can now mark which languages can be downloaded.
    if (catalogue) packsChanged();
  }
  return catalogue;
}

// App language codes that can be downloaded for on-device translation on
// this deploy (English is the other half of every pack, so it isn't
// listed). Empty until the catalogue has loaded. The language lists mark
// these; js/main.js remembers the answer so the next launch can mark them
// before this module loads.
export function downloadableLanguages() {
  if (!catalogue) return [];
  return Object.keys(TO_PACK).filter((code) => code !== 'en' && catalogueHas(TO_PACK[code]));
}

// ---------- Routing ----------

// Which packs and registry pair-keys a translation needs; null when the
// pair can't be done offline at all.
function routeFor(source, target) {
  const s = TO_PACK[source];
  const t = TO_PACK[target];
  if (!s || !t || s === t) return null;
  if (s === 'en') return { from: s, to: t, codes: [t], pairKeys: [`en${t}`], pivoted: false };
  if (t === 'en') return { from: s, to: t, codes: [s], pairKeys: [`${s}en`], pivoted: false };
  return { from: s, to: t, codes: [s, t], pairKeys: [`${s}en`, `en${t}`], pivoted: true };
}

function catalogueHas(code) {
  return Boolean(storage.catalogueLanguages(catalogue)[code]);
}

function bergamotReady(route) {
  if (!route) return false;
  const key = bergamot.routeKey(route.from, route.to);
  return route.codes.every(storage.isInstalled) && !bergamot.isRouteFailed(key) && !bergamot.isUnsupportedOnDevice(key);
}

// Synchronous, cheap: may this pair be translated on-device right now?
// (Files are re-checked against Cache Storage before any engine starts.)
export function readyFor(source, target) {
  if (source === 'auto') return false;
  if (native.isReady(source, target)) return true;
  return bergamotReady(routeFor(source, target));
}

export function isWarm(source, target) {
  if (native.isReady(source, target)) return true;
  const route = routeFor(source, target);
  return Boolean(route) && bergamot.isWarm(route.from, route.to);
}

async function verifiedRegistry(route) {
  if (!(await storage.filesPresent(route.codes))) {
    // Evicted behind our back: forget the pack, offer a re-download.
    for (const code of route.codes) {
      if (storage.isInstalled(code) && !(await storage.filesPresent([code]))) {
        await storage.removePack(code).catch(() => {});
        droppedThisSession.add(code);
      }
    }
    return null;
  }
  return storage.installedRegistry(route.pairKeys);
}

export async function translateOnDevice({ text, source, target }) {
  let src = source;
  let detectedLanguage = null;
  if (source === 'auto') {
    detectedLanguage = await native.detectLanguage(text);
    if (!detectedLanguage) throw new Error("Offline translation isn't available for this pair");
    src = detectedLanguage;
    if (src === target) return { translatedText: text, provider: 'native', pivoted: false, detectedLanguage };
  }

  if (native.isReady(src, target)) {
    try {
      const translatedText = await native.translate(text, src, target);
      return { translatedText, provider: 'native', pivoted: false, detectedLanguage };
    } catch (err) {
      console.warn('[offline] built-in translator failed, trying packs:', err && err.message);
    }
  }

  const route = routeFor(src, target);
  if (!bergamotReady(route)) throw new Error("Offline translation isn't available for this pair");
  const translatedText = await bergamot.translate({
    text, from: route.from, to: route.to, pairKeys: route.pairKeys,
    getRegistry: () => verifiedRegistry(route),
  });
  storage.touchLastUsed(route.codes);
  return { translatedText, provider: 'bergamot', pivoted: route.pivoted, detectedLanguage };
}

export function prewarm(source, target) {
  try {
    // Never load a model while a download runs: on a phone that's the
    // memory spike the download path now goes out of its way to avoid.
    if (source === 'auto' || downloading) return Promise.resolve(false);
    if (native.isReady(source, target)) return Promise.resolve(true);
    const route = routeFor(source, target);
    if (!bergamotReady(route)) return Promise.resolve(false);
    return bergamot.prewarm({
      from: route.from, to: route.to, pairKeys: route.pairKeys,
      getRegistry: () => verifiedRegistry(route),
    });
  } catch (_) {
    return Promise.resolve(false);
  }
}

// ---------- Status ----------

// { state, codes, code, bytes, engine }
//   state: 'unavailable' | 'ready' | 'downloadable' | 'redownload' |
//          'native-downloadable' | 'downloading' | 'unsupported-device' | 'failed'
export async function offlineStatus(source, target) {
  if (source === 'auto' || source === target) return { state: 'unavailable' };
  if (native.isSupported()) {
    const avail = await native.availability(source, target);
    if (avail === 'available') return { state: 'ready', engine: 'native' };
    const route = routeFor(source, target);
    if ((avail === 'downloadable' || avail === 'downloading') && !bergamotReady(route)) {
      return { state: 'native-downloadable', engine: 'native' };
    }
  }
  const route = routeFor(source, target);
  if (route) await ensureCatalogue();
  if (!route || !catalogue || !route.codes.every(catalogueHas)) return { state: 'unavailable' };
  const key = bergamot.routeKey(route.from, route.to);
  if (bergamot.isUnsupportedOnDevice(key)) return { state: 'unsupported-device', codes: route.codes, route: key };
  if (downloading && route.codes.includes(downloading.code)) return { state: 'downloading', code: downloading.code, ...downloading };
  const missing = route.codes.find((c) => !storage.isInstalled(c));
  if (missing) {
    const bytes = storage.catalogueLanguages(catalogue)[missing].bytes;
    const partial = storage.getPartial();
    if (partial && partial.code === missing) {
      const pct = partial.total ? Math.floor((partial.loaded / partial.total) * 100) : 0;
      return { state: 'resumable', code: missing, bytes, pct, codes: route.codes };
    }
    return { state: droppedThisSession.has(missing) ? 'redownload' : 'downloadable', code: missing, bytes, codes: route.codes };
  }
  if (bergamot.isRouteFailed(key)) return { state: 'failed', codes: route.codes };
  return { state: 'ready', engine: 'bergamot', pivoted: route.pivoted, codes: route.codes };
}

export function isBusy() {
  return Boolean(downloading) || bergamot.isLoading();
}

// ---------- Download / remove ----------

export async function downloadLanguage(code, onProgress = () => {}) {
  if (downloading) throw new storage.DownloadError('busy', 'Another download is in progress');
  downloading = { code, loaded: 0, total: 0 };
  const started = Date.now();
  let milestone = 0;
  diag.log('download-start', { code, online: navigator.onLine, engineLoaded: bergamot.hasTranslator() });
  diag.beginInflight('download', { code });
  try {
    // A loaded engine holds hundreds of MB; free it before pulling ~70 MB
    // through the network on a phone. Pre-warm reloads it afterwards.
    if (bergamot.hasTranslator()) {
      await bergamot.unload();
      diag.log('engine-unloaded-for-download');
    }
    const pack = await storage.downloadPack(code, (p) => {
      downloading = { code, ...p };
      const pct = p.total ? Math.floor((p.loaded / p.total) * 100) : 0;
      if (pct >= milestone + 25) { milestone = pct - (pct % 25); diag.log('download-progress', { code, pct }); }
      onProgress(p);
    }, { log: (event, detail, level = 'info') => diag.log(event, { code, ...detail }, level) });
    droppedThisSession.delete(code);
    diag.log('download-done', { code, MB: Math.round(pack.bytes / 1048576), seconds: Math.round((Date.now() - started) / 1000) });
    return pack;
  } catch (err) {
    diag.error('download-failed', {
      code, kind: err.kind, status: err.status, attempts: err.attempts,
      pct: err.total ? Math.floor((err.loaded / err.total) * 100) : undefined,
      seconds: Math.round((Date.now() - started) / 1000), online: navigator.onLine, error: err,
    });
    throw err;
  } finally {
    downloading = null;
    diag.endInflight('download');
  }
}

// What went wrong, in words a person can act on. `err` is a DownloadError
// (storage.js) or anything else that escaped.
export function describeDownloadError(err, code) {
  const name = getLanguageName(code);
  const pct = err && err.total ? Math.floor((err.loaded / err.total) * 100) : 0;
  const saved = pct > 0 ? ` ${pct}% is saved — tap ↻ next to the languages to pick up where it stopped.` : ' Tap ↻ next to the languages to try again.';
  switch (err && err.kind) {
    case 'offline':
      return `${name} didn't download: this phone is offline.${saved.replace('tap ↻', "when you're connected, tap ↻")}`;
    case 'network':
      return `${name} didn't download: the connection kept dropping (tried ${err.attempts || 'several'} times). Wi-Fi is more reliable for large downloads.${saved}`;
    case 'stalled':
      return `${name} didn't download: no data arrived for 30 seconds, so the connection is too slow or unstable right now.${saved}`;
    case 'http':
      return err.status >= 500 || err.status === 429
        ? `${name} didn't download: the server had a problem (error ${err.status}). Try again in a few minutes.${pct > 0 ? ` ${pct}% is saved.` : ''}`
        : `${name} didn't download: a file is missing on the server (error ${err.status}). This is a problem with the app, not your connection.`;
    case 'integrity':
      return `${name} didn't download: a file arrived damaged twice. Some Wi-Fi networks (hotels, sign-in pages) interfere with large downloads — try another network.${saved}`;
    case 'storage':
      return `${name} can't be saved: this browser isn't letting the app store files (is it a private window?).`;
    case 'unavailable':
      return `${name} isn't available for offline use right now${navigator.onLine === false ? ' — this phone is offline' : ''}.`;
    case 'busy':
      return 'Another language is still downloading — wait for it to finish.';
    default:
      return `${name} didn't download: ${(err && err.message) || 'an unexpected error'}. Settings → Problem log has the details.${pct > 0 ? ` ${pct}% is saved.` : ''}`;
  }
}

export async function removeLanguage(code) {
  // If the loaded translator uses this language, tear it down first.
  await bergamot.unload();
  await storage.removePack(code);
  packsChanged();
}

// The language dropdowns list downloaded languages first.
function packsChanged() {
  if (ui && ui.hooks.onPacksChanged) {
    try { ui.hooks.onPacksChanged(); } catch (_) { /* cosmetic */ }
  }
}

export function storageSummary() {
  return storage.summary();
}

export function resetUnsupported(source, target) {
  const route = routeFor(source, target);
  if (!route) return;
  const key = bergamot.routeKey(route.from, route.to);
  bergamot.resetCrashMarker();
  bergamot.clearRouteFailure(key);
}

// ---------- UI: download button, removal sheet, Settings section ----------

const MB = 1024 * 1024;
const fmtMB = (bytes) => (bytes > 0 ? `${Math.max(1, Math.round(bytes / MB))} MB` : '0 MB');

function fmtAgo(ts) {
  if (!ts) return 'never used';
  const days = Math.floor((Date.now() - ts) / 86400000);
  if (days <= 0) return 'last used today';
  if (days === 1) return 'last used yesterday';
  if (days < 14) return `last used ${days} days ago`;
  if (days < 60) return `last used ${Math.round(days / 7)} weeks ago`;
  return `last used ${Math.round(days / 30)} months ago`;
}

function isIosSafariTab() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && navigator.standalone === false;
}

let ui = null;

// elements: { button, label (the line under the strip's title), sheet, settingsSection, settingsList, settingsUsage }
// hooks: { getPair(), showToast(msg), showError(msg), hideError(), onReady(), onPacksChanged() }
export function mountUi(elements, hooks) {
  ui = { el: elements, hooks, tickTimer: null, renderToken: 0 };
  elements.button.addEventListener('click', onButtonClick);
  refreshUi();
  renderSettings();
  packsChanged(); // startup may have dropped packs whose files the browser evicted
}

// The strip's three texts: a title, one line under it (#offlineLabel), and
// the short action word on the right.
function setTexts(title, line, action) {
  const b = ui.el.button;
  b.querySelector('.offline-btn-title').textContent = title;
  ui.el.label.textContent = line;
  b.querySelector('.offline-btn-text').textContent = action;
}

async function refreshUi() {
  if (!ui) return;
  const token = ++ui.renderToken;
  const { source, target } = ui.hooks.getPair();
  let status;
  try { status = await offlineStatus(source, target); } catch (_) { status = { state: 'unavailable' }; }
  if (token !== ui.renderToken) return;
  renderButton(status);
}

function renderButton(status) {
  const { button } = ui.el;
  if (ui.tickTimer && status.state === 'ready') return; // let the tick finish
  button.dataset.state = status.state;
  const name = status.code ? getLanguageName(status.code) : '';
  const show = ['downloadable', 'redownload', 'resumable', 'native-downloadable', 'downloading', 'unsupported-device'].includes(status.state);
  button.hidden = !show;
  button.classList.remove('is-tick');
  button.style.removeProperty('--progress');
  if (!show) return;
  if (status.state === 'downloading') {
    const pct = status.total ? Math.round((status.loaded / status.total) * 100) : 0;
    button.style.setProperty('--progress', `${pct}%`);
    setTexts(`Downloading ${name}…`, `${pct}% of ${fmtMB(status.total)}`, `${pct}%`);
    button.setAttribute('aria-label', `Downloading ${name} for offline use, ${pct}%`);
  } else if (status.state === 'unsupported-device') {
    setTexts('Offline translation stopped loading', 'Try again', 'Retry');
    button.setAttribute('aria-label', 'Offline translation stopped loading on this device. Try again');
  } else if (status.state === 'resumable') {
    setTexts(`Use ${name} offline`, `Download stopped at ${status.pct}% · tap to resume`, 'Resume');
    button.setAttribute('aria-label', `Resume downloading ${name} for offline use (${status.pct}% done)`);
  } else if (status.state === 'native-downloadable') {
    setTexts('Use these languages offline', 'Download once · works without internet', 'Download');
    button.setAttribute('aria-label', 'Download this language pair for offline use');
  } else {
    const again = status.state === 'redownload';
    setTexts(`Use ${name} offline`, `${again ? 'Download again' : 'Download once'} · ${fmtMB(status.bytes)}`, 'Download');
    button.setAttribute('aria-label', `${again ? 'Re-download' : 'Download'} ${name} for offline use (${fmtMB(status.bytes)})`);
  }
}

function showTick() {
  const { button } = ui.el;
  button.hidden = false;
  button.dataset.state = 'done';
  button.classList.add('is-tick');
  button.style.removeProperty('--progress');
  setTexts('Ready to use offline', 'Works without internet now', 'Done');
  button.setAttribute('aria-label', 'Downloaded for offline use');
  clearTimeout(ui.tickTimer);
  ui.tickTimer = setTimeout(() => { ui.tickTimer = null; refreshUi(); }, 2500);
}

function onButtonClick() {
  const state = ui.el.button.dataset.state;
  const { source, target } = ui.hooks.getPair();
  if (state === 'native-downloadable') {
    // Synchronously, inside the gesture: create() needs transient activation.
    let p;
    try {
      p = native.downloadFromGesture([[source, target], [target, source]].filter(([a, b]) => native.mapCode(a) && native.mapCode(b)), (fraction) => {
        ui.el.button.dataset.state = 'downloading';
        const pct = Math.round(fraction * 100);
        ui.el.button.style.setProperty('--progress', `${pct}%`);
        setTexts('Downloading…', `${pct}%`, `${pct}%`);
      });
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(() => { showTick(); ui.hooks.onReady(); }, async () => {
      // The browser's translator couldn't do it — fall back to our packs.
      const status = await offlineStatusBergamotOnly(source, target);
      if (status.state === 'downloadable' || status.state === 'redownload') startDownload(status.code);
      else { ui.hooks.showToast("Offline translation isn't available for this pair"); refreshUi(); }
    });
    return;
  }
  if (state === 'unsupported-device') {
    resetUnsupported(source, target);
    refreshUi();
    ui.hooks.onReady();
    return;
  }
  if (state === 'downloadable' || state === 'redownload' || state === 'resumable') {
    diag.log('download-tap', { state, source, target });
    ui.hooks.hideError && ui.hooks.hideError();
    offlineStatus(source, target).then((s) => s.code && startDownload(s.code));
  }
}

async function offlineStatusBergamotOnly(source, target) {
  const wasDisabled = !native.isSupported();
  native.setDisabled(true);
  try { return await offlineStatus(source, target); } finally { if (!wasDisabled) native.setDisabled(false); }
}

function currentCodes() {
  const { source, target } = ui.hooks.getPair();
  return [TO_PACK[source], TO_PACK[target]].filter(Boolean);
}

async function startDownload(code, { quotaFailed = false } = {}) {
  if (navigator.onLine === false) {
    diag.warn('download-refused-offline', { code });
    ui.hooks.showError(describeDownloadError({ kind: 'offline' }, code));
    return;
  }
  const bytes = storage.catalogueLanguages(catalogue)[code].bytes;
  const plan = await storage.planRoom(bytes, currentCodes());
  if (!plan.fits || quotaFailed || isIosSafariTab()) {
    openSheet(code, plan, { quotaFailed });
    return;
  }
  runDownload(code, []);
}

async function runDownload(code, removeCodes) {
  try {
    for (const c of removeCodes) await removeLanguage(c);
    renderSettings();
    // Progress can arrive hundreds of times a second; repaint at most ~5x.
    let lastPaint = 0;
    const p = downloadLanguage(code, () => {
      const now = performance.now();
      if (now - lastPaint > 200) { lastPaint = now; refreshUi(); }
    });
    refreshUi();
    await p;
    showTick();
    renderSettings();
    packsChanged();
    ui.hooks.onReady();
  } catch (err) {
    refreshUi();
    renderSettings();
    if (err && err.name === 'QuotaError') startDownload(code, { quotaFailed: true });
    else if (!(err && err.kind === 'cancelled')) ui.hooks.showError(describeDownloadError(err, code));
  }
}

function openSheet(code, plan, { quotaFailed }) {
  const { sheet } = ui.el;
  const name = getLanguageName(code);
  const selected = new Set(plan.preselected);
  sheet.textContent = '';

  const panel = document.createElement('div');
  panel.className = 'offline-sheet-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Download for offline use');

  const title = document.createElement('p');
  title.className = 'offline-sheet-title';
  title.dataset.testid = 'offline-sheet-title';
  panel.appendChild(title);

  const list = document.createElement('div');
  list.className = 'offline-sheet-list';
  panel.appendChild(list);

  const status = document.createElement('p');
  status.className = 'offline-sheet-status';
  panel.appendChild(status);

  if (isIosSafariTab()) {
    const tip = document.createElement('p');
    tip.className = 'offline-sheet-tip';
    tip.dataset.testid = 'offline-sheet-tip';
    tip.textContent = "Tip: install to your Home Screen first — downloads don't carry over";
    panel.appendChild(tip);
  }

  const actions = document.createElement('div');
  actions.className = 'offline-sheet-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'text-btn';
  cancel.textContent = 'Cancel';
  cancel.dataset.testid = 'offline-sheet-cancel';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'sheet-confirm-btn';
  confirm.dataset.testid = 'offline-sheet-confirm';
  actions.append(cancel, confirm);
  panel.appendChild(actions);

  const needsRoom = !plan.fits || quotaFailed;
  const update = () => {
    const freed = plan.removable.filter((r) => selected.has(r.code)).reduce((s, r) => s + r.bytes, 0);
    const fits = plan.usedBytes - freed + plan.needBytes <= plan.budgetBytes;
    const names = [...selected].map(getLanguageName);
    if (quotaFailed) title.textContent = `Not enough space on this device. ${name} needs ${fmtMB(plan.needBytes)}.`;
    else if (!needsRoom) title.textContent = `Download ${name} for offline use (${fmtMB(plan.needBytes)})?`;
    else if (names.length === 1) {
      const r = plan.removable.find((x) => x.code === [...selected][0]);
      title.textContent = `${name} needs ${fmtMB(plan.needBytes)}. Remove ${names[0]} (${fmtMB(r.bytes)}, ${fmtAgo(r.lastUsed)}) to make room?`;
    } else if (names.length > 1) title.textContent = `${name} needs ${fmtMB(plan.needBytes)}. Remove ${names.join(', ')} to make room?`;
    else title.textContent = `${name} needs ${fmtMB(plan.needBytes)}. Choose languages to remove to make room.`;
    status.textContent = needsRoom ? `Using ${fmtMB(plan.usedBytes - freed)} of ${fmtMB(plan.budgetBytes)}` : '';
    const enabled = quotaFailed ? selected.size > 0 : fits;
    confirm.disabled = !enabled;
    confirm.textContent = selected.size ? 'Remove & download' : 'Download';
  };

  if (needsRoom) {
    for (const r of plan.removable) {
      const row = document.createElement('label');
      row.className = 'offline-sheet-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(r.code);
      box.dataset.testid = `offline-sheet-remove-${r.code}`;
      box.addEventListener('change', () => { if (box.checked) selected.add(r.code); else selected.delete(r.code); update(); });
      const text = document.createElement('span');
      text.textContent = `${getLanguageName(r.code)} · ${fmtMB(r.bytes)} · ${fmtAgo(r.lastUsed)}`;
      row.append(box, text);
      list.appendChild(row);
    }
  }

  const close = () => { sheet.hidden = true; sheet.textContent = ''; };
  cancel.addEventListener('click', close);
  sheet.onclick = (e) => { if (e.target === sheet) close(); };
  confirm.addEventListener('click', () => { const remove = [...selected]; close(); runDownload(code, remove); });

  update();
  sheet.appendChild(panel);
  sheet.hidden = false;
}

export async function renderSettings() {
  if (!ui) return;
  const { settingsSection, settingsList, settingsUsage } = ui.el;
  let s;
  try { s = await storage.summary(); } catch (_) { return; }
  settingsSection.hidden = !s.available && s.packs.length === 0;
  settingsList.textContent = '';
  if (!s.packs.length) {
    const empty = document.createElement('li');
    empty.className = 'offline-empty';
    empty.textContent = 'None yet. Pick a language marked ⬇️, then tap Download under the languages.';
    settingsList.appendChild(empty);
  }
  for (const p of s.packs.sort((a, b) => getLanguageName(a.code).localeCompare(getLanguageName(b.code)))) {
    const li = document.createElement('li');
    li.className = 'offline-pack';
    li.dataset.testid = `offline-pack-${p.code}`;
    const info = document.createElement('span');
    info.className = 'offline-pack-info';
    const name = document.createElement('span');
    name.className = 'offline-pack-name';
    name.textContent = getLanguageName(p.code);
    const meta = document.createElement('span');
    meta.className = 'offline-pack-meta';
    meta.textContent = `${fmtMB(p.bytes)} · ${fmtAgo(p.lastUsed)}`;
    info.append(name, meta);
    li.appendChild(info);
    if (p.updateAvailable) {
      const upd = document.createElement('button');
      upd.type = 'button';
      upd.className = 'offline-update-btn';
      upd.dataset.testid = `offline-update-${p.code}`;
      upd.textContent = 'update available';
      upd.addEventListener('click', async () => {
        await removeLanguage(p.code);
        renderSettings();
        startDownload(p.code);
      });
      li.appendChild(upd);
    }
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'offline-remove-btn';
    rm.dataset.testid = `offline-remove-${p.code}`;
    rm.setAttribute('aria-label', `Remove ${getLanguageName(p.code)} offline pack`);
    rm.textContent = '✕';
    rm.addEventListener('click', async () => {
      await removeLanguage(p.code);
      renderSettings();
      refreshUi();
    });
    li.appendChild(rm);
    settingsList.appendChild(li);
  }
  settingsUsage.textContent = `Using ${fmtMB(s.usedBytes)} of ${fmtMB(s.budgetBytes)}`;
  settingsUsage.dataset.usedBytes = String(s.usedBytes);
}

// Pair changed (any of the four paths, plus init): refresh the button and
// pre-warm the engine for the new pair at idle.
export function onPairChange(source, target) {
  refreshUi();
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
  idle(() => { prewarm(source, target); }, { timeout: 1500 });
}

// ---------- ?test=1 hooks ----------

function scriptFor(lang) {
  if (lang === 'bg' || lang === 'ru') return 'абвгдежзийклмнопрстуфхцчшщъьюя';
  if (lang === 'el') return 'αβγδεζηθικλμνξοπρστυφχψω';
  if (lang === 'hi') return 'अआइईउऊएऐओऔकखगघचछजझटठडढतथदधनपफबभमयरलवशसह';
  return null;
}

// A deterministic stand-in engine: reads every file the installed-only
// registry names (through the service worker, with the same integrity check
// the real engine uses), then "translates" by mapping letters into the
// target script so script assertions still mean something.
function makeFakeEngineFactory(spec = {}) {
  const b64 = (hexStr) => btoa(hexStr.match(/\w{2}/g).map((h) => String.fromCharCode(parseInt(h, 16))).join(''));
  return async ({ registry }) => {
    let deleted = false;
    let loaded = null;
    const load = async () => {
      if (spec.hang) await new Promise(() => {});
      for (const entry of Object.values(registry)) {
        for (const [part, file] of Object.entries(entry)) {
          if (part === 'config' || !file || !file.name) continue;
          const res = await fetch(file.name, { credentials: 'omit', integrity: `sha256-${b64(file.expectedSha256Hash)}` });
          await res.arrayBuffer();
        }
      }
      if (spec.loadMs) await new Promise((r) => setTimeout(r, spec.loadMs));
    };
    return {
      kind: 'fake',
      setErrorHandler() {},
      isBenign: () => false,
      async translate(text, from, to) {
        if (deleted) throw new Error('deleted');
        if (!loaded) loaded = load();
        await loaded;
        if (spec.warmMs) await new Promise((r) => setTimeout(r, spec.warmMs));
        const letters = scriptFor(to);
        const mapped = letters
          ? text.replace(/[a-z]|[^\x00-\x7f\s\p{P}\p{S}\p{N}]/giu, (ch) => (/[a-z]/i.test(ch)
            ? letters[(ch.toLowerCase().charCodeAt(0) - 97) % letters.length]
            : letters[(ch.charCodeAt(0) * 3 + 1) % letters.length]))
          : `[${to}] ${text.replace(/[^\x00-\x7f]/g, (ch) => String.fromCharCode(97 + (ch.charCodeAt(0) % 26)))}`;
        return mapped;
      },
      async delete() { deleted = true; },
    };
  };
}

function installTestHooks(params) {
  const cfg = window.__offlineTestConfig || {};
  const budgetMB = Number(params.get('budgetMB'));
  if (budgetMB > 0) storage.setBudgetOverrideMB(budgetMB);
  if (cfg.native === false || params.get('native') === '0') native.setDisabled(true);
  if (typeof cfg.engineFactory === 'function') bergamot.setEngineFactory(cfg.engineFactory);
  else if (cfg.fakeEngine || params.get('engine') === 'fake') bergamot.setEngineFactory(makeFakeEngineFactory(cfg.fakeEngine || {}));
  window.__offlineTestHooks = {
    timings: bergamot.timings,
    setFakeEngine(spec) { bergamot.setEngineFactory(makeFakeEngineFactory(spec)); },
    useRealEngine() { bergamot.setEngineFactory(null); },
    status: (s, t) => offlineStatus(s, t),
    isWarm,
    readyFor,
    isBusy,
    packs: () => storage.getPacks(),
    summary: () => storage.summary(),
    unload: () => bergamot.unload(),
    nativeSupported: () => native.isSupported(),
  };
}
