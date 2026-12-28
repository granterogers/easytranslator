// Shared helpers for the e2e lab. Tests drive the app the way a person
// would — taps by data-testid / role, human-speed typing, dictation simulated
// the way HANDOVER.md describes — and touch nothing inside the app beyond
// the ?test=1 hooks (window.__offlineTestHooks).
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ALL_PHRASES = JSON.parse(readFileSync(path.join(ROOT, 'tests/phrases.json'))).phrases;
// PHRASE_IDS=a,b narrows the set (debugging only; CI always runs them all).
export const PHRASES = process.env.PHRASE_IDS ? ALL_PHRASES.filter((p) => process.env.PHRASE_IDS.split(',').includes(p.id)) : ALL_PHRASES;
export const ENGINE = process.env.ENGINE || 'fake'; // 'fake' | 'real'
export const SITE_DIR = path.resolve(ROOT, process.env.SITE_DIR || (ENGINE === 'real' ? '_site' : '_site_fake'));
export const LANGS = (process.env.LANGS || 'bg').split(',').filter(Boolean);
export const PROFILE = process.env.PROFILE || 'local';
export const RESULTS_DIR = path.resolve(ROOT, process.env.RESULTS_DIR || 'test-results/metrics');

export const NON_LATIN = { bg: /[Ѐ-ӿ]/, ru: /[Ѐ-ӿ]/, el: /[Ͱ-Ͽἀ-῿]/, hi: /[ऀ-ॿ]/ };
export const ROMANIZED = new Set(['bg', 'ru', 'el', 'hi']);
export const LANGUAGE_NAMES = { bg: 'Bulgarian', es: 'Spanish', pt: 'Portuguese', fr: 'French', de: 'German', it: 'Italian', ru: 'Russian', el: 'Greek', tr: 'Turkish', hi: 'Hindi', en: 'English' };

// BASE_URL: run against a deployed site (live-smoke) instead of a local
// tests/serve.mjs. Its registry is fetched once by the workflow into
// SITE_DIR/models/registry.json so pack sizes are known up front.
export const BASE_URL = process.env.BASE_URL || null;
// LIVE_PROVIDERS=1: leave Google / MyMemory / LibreTranslate unmocked
// (e2e-live-providers, non-blocking).
export const LIVE_PROVIDERS = process.env.LIVE_PROVIDERS === '1';

// A local test server, or a stand-in with the same shape for BASE_URL runs.
// Remote runs can't count server hits or slow the model files down, so
// those calls are no-ops and stats() reports nothing (callers check
// `site.remote` before asserting on hit counts).
export async function openSite(startServer, browserName = null) {
  if (!BASE_URL) return startServer({ root: SITE_DIR, port: 0 });
  const url = BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`;
  // WebKit/Firefox can only go "offline" by the origin becoming unreachable (see
  // setNetwork), so there the live site is reached through a local
  // pass-through that can be cut off. Every byte still comes from the live
  // deployment.
  if (browserName && browserName !== 'chromium') return startServer({ root: SITE_DIR, port: 0, upstream: url });
  return {
    remote: true, url, origin: new URL(url).origin,
    setModelDelay() {}, resetStats() {}, stats: () => ({}), setRoot() {}, close: async () => {},
  };
}

export function catalogue() {
  try { return JSON.parse(readFileSync(path.join(SITE_DIR, 'models/registry.json'))); } catch { return null; }
}

export function packMB(code) {
  const c = catalogue();
  return c && c.$languages[code] ? c.$languages[code].bytes / (1024 * 1024) : 0;
}

// ---------- Provider mocks ----------

const CYR = 'абвгдежзийклмнопрстуфхцчшщъьюя';
const GRK = 'αβγδεζηθικλμνξοπρστυφχψωάέή';
const DEV = 'अआइईउऊएऐओऔकखगघचछजझटठडढतथदधनपफबभमयरलवशसह';

// Deterministic "network" translation, deliberately different from the fake
// engine's output so a test can tell which one is on screen.
export function mockTranslate(text, target) {
  if (target === 'th') return 'สวัสดี';
  if (target === 'zh') return '你好';
  const map = target === 'bg' || target === 'ru' ? CYR : target === 'el' ? GRK : target === 'hi' ? DEV : null;
  if (map) return `${text.replace(/[a-z]/gi, (ch) => map[(ch.toLowerCase().charCodeAt(0) * 7) % map.length])} ✓`;
  return `${text.split('').reverse().join('')} (${target})`;
}

// Offered by the mocked LibreTranslate /languages list besides LANGUAGE_NAMES.
const EXTRA_MOCK_LANGUAGES = [
  { code: 'pb', name: 'Portuguese (Brazil)' }, { code: 'ja', name: 'Japanese' },
  { code: 'th', name: 'Thai' }, { code: 'zh', name: 'Chinese' },
  // Real servers offer it; the app must not (language-picker.spec).
  { code: 'eo', name: 'Esperanto' },
];

// ---------- Network on/off ----------
//
// Chromium: Playwright's context.setOffline(), which also sets
// navigator.onLine = false. WebKit and Firefox: setOffline breaks even the
// service worker's responses from its own cache, and (WebKit) routes never
// see requests from a service-worker-controlled page — both verified. So
// there "offline" means the origin stops answering and the in-page provider
// mock fails every call: what a phone with no signal actually experiences
// (navigator.onLine stays true, as it often does on a real device with a
// dead connection).
export function browserNameOf(context) {
  return context.browser() ? context.browser().browserType().name() : null;
}
const serverOffline = (context) => browserNameOf(context) !== 'chromium';

const netState = new WeakMap(); // context -> { offline, mock: {delayMs, fail} }

export async function setNetwork(context, site, online) {
  const st = netState.get(context) || { offline: false, mock: null };
  st.offline = !online;
  netState.set(context, st);
  if (serverOffline(context)) {
    if (site && site.setUnreachable) site.setUnreachable(!online);
    await pushPageMock(context, st);
    if (!online) for (const p of context.pages()) await p.evaluate(() => window.dispatchEvent(new Event('offline'))).catch(() => {});
    else for (const p of context.pages()) await p.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {});
  } else {
    await context.setOffline(!online);
  }
}

// In-page provider mock (WebKit): wraps window.fetch for the provider hosts
// only. Config lives on window.__providerMock so it can be changed later.
function pageMockScript() {
  const cfgDefault = { enabled: false, delayMs: 0, fail: false, offline: false, live: false };
  window.__providerMock = Object.assign(cfgDefault, window.__providerMockInit || {});
  if (window.__providerMockInstalled) return;
  window.__providerMockInstalled = true;
  const CYR = 'абвгдежзийклмнопрстуфхцчшщъьюя';
  const GRK = 'αβγδεζηθικλμνξοπρστυφχψωάέή';
  const DEV = 'अआइईउऊएऐओऔकखगघचछजझटठडढतथदधनपफबभमयरलवशसह';
  const mock = (text, target) => {
    if (target === 'th') return 'สวัสดี';
    if (target === 'zh') return '你好';
    const map = target === 'bg' || target === 'ru' ? CYR : target === 'el' ? GRK : target === 'hi' ? DEV : null;
    if (map) return `${text.replace(/[a-z]/gi, (ch) => map[(ch.toLowerCase().charCodeAt(0) * 7) % map.length])} ✓`;
    return `${text.split('').reverse().join('')} (${target})`;
  };
  const orig = window.fetch;
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async function (input, init) {
    const cfg = window.__providerMock;
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const isProvider = /^(translate\.googleapis\.com|api\.mymemory\.translated\.net|translate\.cutie\.dating|translate\.fedilab\.app)$/.test(url.host);
    if (!isProvider || !cfg.enabled) {
      if (isProvider && cfg.offline) throw new TypeError('Load failed');
      return orig.call(this, input, init);
    }
    if (cfg.delayMs) await new Promise((r) => setTimeout(r, cfg.delayMs));
    if (cfg.offline || cfg.fail) throw new TypeError('Load failed');
    if (url.host === 'translate.googleapis.com') {
      const text = url.searchParams.get('q') || '';
      const tl = url.searchParams.get('tl');
      const sl = url.searchParams.get('sl');
      const dt = url.searchParams.getAll('dt');
      if (dt.length === 1 && dt[0] === 'rm') return json([[[null, null, null, sl === 'th' ? 'sawatdi' : '']], null, sl]);
      const segs = [[mock(text, tl), text, null, null]];
      if (dt.includes('rm') && tl === 'th') segs.push([null, null, 'sawatdi']);
      return json([segs, null, sl]);
    }
    if (url.host === 'api.mymemory.translated.net') {
      const text = url.searchParams.get('q') || '';
      return json({ responseData: { translatedText: mock(text, (url.searchParams.get('langpair') || '|').split('|')[1]) }, responseStatus: 200 });
    }
    if (url.pathname.endsWith('/languages')) return json(window.__providerMockLanguages || []);
    let body = {};
    try { body = JSON.parse((init && init.body) || '{}'); } catch { /* ignore */ }
    return json({ translatedText: mock(body.q || '', body.target) });
  };
}

async function pushPageMock(context, st) {
  const cfg = { enabled: Boolean(st.mock) && !LIVE_PROVIDERS, delayMs: st.mock ? st.mock.delayMs : 0, fail: st.mock ? st.mock.fail : false, offline: st.offline };
  const languages = Object.entries(LANGUAGE_NAMES).map(([code, name]) => ({ code, name })).concat(EXTRA_MOCK_LANGUAGES);
  if (!st.scriptAdded) {
    await context.addInitScript(`window.__providerMockLanguages = ${JSON.stringify(languages)};`);
    st.scriptAdded = true;
  }
  // Later init scripts run after earlier ones, so the newest config wins on
  // every future page; live pages get it directly.
  await context.addInitScript(`window.__providerMockInit = ${JSON.stringify(cfg)}; (${pageMockScript.toString()})();`);
  for (const p of context.pages()) {
    await p.evaluate(([c, script]) => { window.__providerMockInit = c; (0, eval)(`(${script})()`); }, [cfg, pageMockScript.toString()]).catch(() => {});
  }
}

export async function mockProviders(context, { delayMs = 0, fail = false } = {}) {
  if (serverOffline(context)) {
    const st = netState.get(context) || { offline: false, mock: null };
    st.mock = { delayMs, fail };
    netState.set(context, st);
    return pushPageMock(context, st);
  }
  await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  if (LIVE_PROVIDERS && !fail) return;
  const wait = () => (delayMs ? new Promise((r) => setTimeout(r, delayMs)) : null);
  const handler = async (route) => {
    const url = new URL(route.request().url());
    await wait();
    if (fail) return route.abort('internetdisconnected');
    if (url.host === 'translate.googleapis.com') {
      const text = url.searchParams.get('q') || '';
      const tl = url.searchParams.get('tl');
      const sl = url.searchParams.get('sl');
      const dt = url.searchParams.getAll('dt');
      const reply = (body) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
      // Romanization-only request (fetchRomanization) and dt=rm's extra segment.
      if (dt.length === 1 && dt[0] === 'rm') return reply([[[null, null, null, sl === 'th' ? 'sawatdi' : '']], null, sl]);
      const segs = [[mockTranslate(text, tl), text, null, null]];
      if (dt.includes('rm') && tl === 'th') segs.push([null, null, 'sawatdi']);
      return reply([segs, null, sl]);
    }
    if (url.host === 'api.mymemory.translated.net') {
      const text = url.searchParams.get('q') || '';
      const tl = (url.searchParams.get('langpair') || '|').split('|')[1];
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ responseData: { translatedText: mockTranslate(text, tl) }, responseStatus: 200 }) });
    }
    // LibreTranslate mirrors
    if (url.pathname.endsWith('/languages')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(Object.entries(LANGUAGE_NAMES).map(([code, name]) => ({ code, name })).concat(EXTRA_MOCK_LANGUAGES)) });
    }
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET' } });
    }
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch { /* ignore */ }
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ translatedText: mockTranslate(body.q || '', body.target) }) });
  };
  await context.route(/^https:\/\/(translate\.googleapis\.com|api\.mymemory\.translated\.net|translate\.cutie\.dating|translate\.fedilab\.app)\//, handler);
}

// ---------- Human-like input ----------

const rand = (min, max) => min + Math.random() * (max - min);

export async function humanType(page, text) {
  const [lo, hi] = text.length > 100 ? [20, 60] : [60, 180];
  for (const ch of text) {
    if (ch === '\n') await page.keyboard.press('Enter');
    else if (/[\u{1F300}-\u{1FAFF}]/u.test(ch) || ch.charCodeAt(0) > 0x2000) await page.keyboard.insertText(ch);
    else await page.keyboard.type(ch);
    await page.waitForTimeout(rand(lo, hi));
  }
}

export async function tap(page, locator) {
  const hasTouch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches && 'ontouchstart' in window);
  if (hasTouch) await locator.tap();
  else await locator.click();
}

export async function openApp(page, site, extraParams = '') {
  const params = `?test=1&native=0${extraParams}`;
  await page.goto(`${site.url}${params}`);
  await expect(page.locator('#sourceLang option')).not.toHaveCount(0);
  await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 15000 });
}

export async function useFakeEngineIfNeeded(context, spec = {}) {
  if (ENGINE !== 'fake') return;
  await context.addInitScript((s) => { window.__offlineTestConfig = { fakeEngine: s }; }, spec);
}

// Picks a language the way a person would: from the dropdown's short list
// if it's there, otherwise "More languages…" and a tap in the full list.
export async function chooseLanguage(page, which, code) {
  const select = which === 'source' ? '#sourceLang' : '#targetLang';
  if (await page.locator(`${select} option[value="${code}"]`).count()) {
    await page.selectOption(select, code);
    return;
  }
  await page.selectOption(select, '__more');
  const sheet = page.getByTestId('lang-sheet');
  await expect(sheet).toBeVisible();
  await tap(page, sheet.getByTestId(`lang-option-${code}`));
  await expect(sheet).toBeHidden();
  await expect(page.locator(select)).toHaveValue(code);
}

export async function setPair(page, source, target) {
  if (await page.locator('#langRow').isHidden()) await tap(page, page.locator('#langToggleBtn'));
  if ((await page.inputValue('#sourceLang')) !== source) await chooseLanguage(page, 'source', source);
  if ((await page.inputValue('#targetLang')) !== target) await chooseLanguage(page, 'target', target);
}

export async function clearInput(page) {
  const btn = page.locator('#clearInputBtn');
  if (await btn.isVisible()) await tap(page, btn);
  await page.locator('#sourceText').focus();
}

// Waits until a translation is on screen and has stopped changing.
export async function settledResult(page, { quietMs = 700, timeout = 30000, notEqual = null } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  let since = Date.now();
  while (Date.now() < deadline) {
    const busy = await page.locator('#statusLabel').isVisible();
    const text = (await page.locator('#resultBlock').isVisible()) ? await page.textContent('#resultText') : '';
    if (text !== last) { last = text; since = Date.now(); }
    if (!busy && text && text !== notEqual && Date.now() - since >= quietMs) return text;
    await page.waitForTimeout(100);
  }
  throw new Error(`No settled translation within ${timeout} ms (last: ${JSON.stringify(last)})`);
}

// Records every distinct value #resultText shows (word-by-word check).
export async function watchResults(page) {
  await page.evaluate(() => {
    window.__seenResults = [];
    const el = document.getElementById('resultText');
    if (window.__resultObserver) window.__resultObserver.disconnect();
    window.__resultObserver = new MutationObserver(() => {
      const t = el.textContent;
      if (t && window.__seenResults[window.__seenResults.length - 1] !== t) window.__seenResults.push(t);
    });
    window.__resultObserver.observe(el, { childList: true, characterData: true, subtree: true });
  });
}
export const seenResults = (page) => page.evaluate(() => window.__seenResults || []);

export async function historyRows(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('translate-history-db');
    req.onsuccess = () => {
      const db = req.result;
      const all = db.transaction('entries').objectStore('entries').getAll();
      all.onsuccess = () => { resolve(all.result); db.close(); };
      all.onerror = () => reject(all.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

// ---------- Offline packs through the UI ----------

export async function hooks(page, fn, ...args) {
  return page.evaluate(([f, a]) => window.__offlineTestHooks[f](...a), [fn, args]);
}

// Taps the download button for en->code and confirms the sheet if (and only
// if) it should appear. Returns { sheetShown, removalRows, statesSeen }.
export async function downloadViaUi(page, code, { expectRemoval = null } = {}) {
  await setPair(page, 'en', code);
  const btn = page.getByTestId('offline-download');
  await expect(btn).toBeVisible({ timeout: 15000 });
  await expect(btn).toHaveAttribute('data-state', /downloadable|redownload/);
  const summary = await hooks(page, 'summary');
  const need = (await hooks(page, 'status', 'en', code)).bytes;
  const iosTab = await page.evaluate(() => /iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.standalone === false);
  const overBudget = summary.usedBytes + need > summary.budgetBytes;

  await page.evaluate(() => {
    window.__btnStates = [];
    const b = document.getElementById('offlineBtn');
    new MutationObserver(() => window.__btnStates.push(b.dataset.state)).observe(b, { attributes: true, attributeFilter: ['data-state'] });
  });
  await tap(page, btn);
  const sheet = page.getByTestId('offline-sheet');
  let sheetShown = false;
  let removalRows = 0;
  if (overBudget || iosTab) {
    await expect(sheet).toBeVisible();
    sheetShown = true;
    removalRows = await sheet.locator('input[type=checkbox]').count();
    if (iosTab) await expect(page.getByTestId('offline-sheet-tip')).toBeVisible();
    if (expectRemoval !== null) expect(removalRows > 0).toBe(expectRemoval);
    await tap(page, page.getByTestId('offline-sheet-confirm'));
  } else {
    await page.waitForTimeout(300);
    expect(await sheet.isVisible(), 'removal sheet must not appear when the pack fits').toBe(false);
  }
  await expect(btn).toHaveClass(/is-tick/, { timeout: 120000 });
  const statesSeen = await page.evaluate(() => window.__btnStates);
  const packs = await hooks(page, 'packs');
  expect(Object.keys(packs)).toContain(code);
  return { sheetShown, removalRows, statesSeen };
}

export async function waitWarm(page, source, target, timeout = 5000) {
  const started = Date.now();
  await page.waitForFunction(([s, t]) => window.__offlineTestHooks.isWarm(s, t), [source, target], { timeout });
  return Date.now() - started;
}

// ---------- The dictation invariant ----------

// Wraps the textarea value setter and select()/setSelectionRange() so ANY
// call the app makes on #sourceText is counted. The test's own simulated
// dictation uses the original setter saved here, so it isn't counted.
export async function instrumentNoWrites(page) {
  await page.evaluate(() => {
    if (window.__writeWatch) { window.__writeWatch.count = 0; window.__writeWatch.calls = []; return; }
    const proto = HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    const watch = { count: 0, calls: [], origSet: desc.set, origGet: desc.get };
    window.__writeWatch = watch;
    Object.defineProperty(proto, 'value', {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(v) { if (this.id === 'sourceText') { watch.count++; watch.calls.push(`value=${String(v).slice(0, 20)}`); } desc.set.call(this, v); },
    });
    for (const name of ['select', 'setSelectionRange']) {
      const orig = proto[name];
      proto[name] = function (...args) { if (this.id === 'sourceText') { watch.count++; watch.calls.push(name); } return orig.apply(this, args); };
    }
  });
}

// One dictated chunk: append via the ORIGINAL setter + an input event —
// exactly how iOS dictation delivers text.
export async function dictate(page, chunk, { replace = false } = {}) {
  await page.evaluate(([c, r]) => {
    const el = document.getElementById('sourceText');
    const w = window.__writeWatch;
    const next = r ? c : w.origGet.call(el) + c;
    w.origSet.call(el, next);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, [chunk, replace]);
}

export const writeCount = (page) => page.evaluate(() => ({ count: window.__writeWatch.count, calls: window.__writeWatch.calls }));

// ---------- Metrics output ----------

export function saveMetrics(name, data) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(path.join(RESULTS_DIR, `${name}.json`), JSON.stringify(data, null, 1));
}

export function p95(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}
