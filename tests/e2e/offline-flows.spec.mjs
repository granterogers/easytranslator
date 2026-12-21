// Flows 1–9 of the offline lab, per language in this shard (LANGS), driven
// like a person: download, go offline, type, dictate, swap, go back online…
// ENGINE=fake runs with a stand-in engine and fake packs (fast, local);
// ENGINE=real runs the real Bergamot WASM with real models (Actions).
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import {
  ENGINE, SITE_DIR, LANGS, PROFILE, PHRASES, NON_LATIN, ROMANIZED, LANGUAGE_NAMES,
  mockProviders, mockTranslate, humanType, tap, openApp, useFakeEngineIfNeeded, setPair, chooseLanguage, clearInput,
  settledResult, watchResults, seenResults, historyRows, hooks, downloadViaUi, waitWarm,
  instrumentNoWrites, dictate, writeCount, saveMetrics, p95, packMB, openSite, LIVE_PROVIDERS, setNetwork,
} from '../helpers.mjs';

test.describe.configure({ mode: 'serial' });

const contextOptionsFrom = (use) => {
  const keys = ['viewport', 'userAgent', 'deviceScaleFactor', 'isMobile', 'hasTouch', 'locale'];
  return Object.fromEntries(keys.filter((k) => use[k] !== undefined).map((k) => [k, use[k]]));
};

let site;
let context;
let page;
const translations = {}; // lang -> [{ id, en, xx }]
const metrics = {};      // lang -> {...}
const m = (lang) => (metrics[lang] ||= { keystrokeMs: [], warmMs: [], coldMs: [], pivotMs: [], outputs: [] });

test.beforeAll(async ({ browser }, testInfo) => {
  site = await openSite(startServer, browser.browserType().name());
  context = await browser.newContext(contextOptionsFrom(testInfo.project.use));
  if (testInfo.project.use.browserName === 'chromium' || browser.browserType().name() === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site.origin });
  }
  await useFakeEngineIfNeeded(context);
  await mockProviders(context);
  page = await context.newPage();
  page.on('pageerror', (err) => console.log(`[pageerror] ${err.message}`));
  await openApp(page, site);
});

// Engine timings come from the app's own hooks (per page; flow 8 replaces
// the page), so they're collected after every test and de-duplicated.
const engineTimings = new Map();
test.afterEach(async () => {
  const t = page ? await page.evaluate(() => (window.__offlineTestHooks ? window.__offlineTestHooks.timings : [])).catch(() => []) : [];
  for (const x of t) engineTimings.set(`${x.at}|${x.route}|${x.kind}`, x);
});

test.afterAll(async () => {
  const all = [...engineTimings.values()];
  for (const [lang, data] of Object.entries(metrics)) {
    const mine = all.filter((t) => t.route.split('>').includes(lang) || t.route.includes(lang));
    const ms = (kind) => mine.filter((t) => t.kind === kind).map((t) => t.ms);
    saveMetrics(`flows-${PROFILE}-${lang}`, {
      profile: PROFILE, lang, engine: ENGINE,
      keystrokeP95: p95(data.keystrokeMs),
      warmP95: p95(ms('warm')), pivotP95: p95(ms('pivot')),
      cold: ms('cold'), timings: mine,
      // end-to-end (UI) numbers, informational: include debounce + polling
      uiWarmP95: p95(data.warmMs), uiPivotP95: p95(data.pivotMs), endMidWordMs: data.endMidWordMs || [],
      outputs: data.outputs,
    });
  }
  await context?.close();
  await site?.close();
});

// The network's answer for `text` reached history (live providers: content unknown).
async function expectSavedFromNetwork(page, text, lang) {
  await expect.poll(async () => {
    const row = (await historyRows(page)).find((r) => r.sourceText === text && r.targetLang === lang);
    return row ? row.provider : null;
  }, { timeout: 15000, message: 'a provider answered and the row was saved' }).toMatch(/^(google|mymemory|libretranslate)/i);
}

// ---------- Flow 1: download ----------
for (const lang of LANGS) {
  test(`flow 1 — download ${lang} online`, async () => {
    site.setModelDelay(400); // so the progress state is actually observable
    const { statesSeen, sheetShown, removalRows } = await downloadViaUi(page, lang);
    site.setModelDelay(0);
    expect(statesSeen).toContain('downloading');
    test.info().annotations.push({ type: 'sheet', description: `${lang}: sheet=${sheetShown} removalRows=${removalRows}` });
    // The button goes away once the tick has shown.
    await expect(page.getByTestId('offline-download')).toBeHidden({ timeout: 6000 });
  });
}

// ---------- Flow 2: offline typing, en -> xx ----------
for (const lang of LANGS) {
  test(`flow 2 — offline en→${lang}, typed`, async () => {
    await setNetwork(context, site, false);
    // Clear first: switching the target with the previous language's last
    // phrase still in the box translates (and saves) it for the new target,
    // which would make this flow's first typed phrase a history replay.
    await clearInput(page);
    await setPair(page, 'en', lang);
    await waitWarm(page, 'en', lang, 30000).catch(() => {});
    translations[lang] = [];
    for (const phrase of PHRASES) {
      await clearInput(page);
      await watchResults(page);
      await page.evaluate(() => {
        window.__keys = [];
        window.__changes = [];
        const ta = document.getElementById('sourceText');
        ta.addEventListener('keydown', (e) => window.__keys.push({ k: e.key, t: performance.now() }));
        new MutationObserver(() => window.__changes.push(performance.now())).observe(document.getElementById('resultText'), { childList: true, characterData: true, subtree: true });
      });
      const before = (await historyRows(page)).length;
      await humanType(page, phrase.text);
      const result = await settledResult(page);

      // keystroke -> result latency at word boundaries
      const { keys, changes } = await page.evaluate(() => ({ keys: window.__keys, changes: window.__changes }));
      // Typing latency as a person feels it: last keystroke -> the final
      // translation on screen, including the app's unchanged debounce.
      // A phrase that ends on a word boundary (space/newline/punctuation)
      // gets the 120 ms debounce — that's the typing metric. One that ends
      // mid-word (here: a trailing emoji) deliberately waits the unchanged
      // 450 ms mid-word debounce; it is recorded separately, not hidden.
      const lastKey = keys[keys.length - 1];
      const lastChange = changes[changes.length - 1];
      if (lastKey && lastChange > lastKey.t) {
        const endsOnBoundary = /[\s.,!?;:]$/.test(phrase.text);
        (endsOnBoundary ? m(lang).keystrokeMs : (m(lang).endMidWordMs ||= [])).push(lastChange - lastKey.t);
      }

      expect(result.trim()).not.toBe('');
      expect(result.trim()).not.toBe(phrase.text.trim());
      if (NON_LATIN[lang]) expect(result).toMatch(NON_LATIN[lang]);
      if (ROMANIZED.has(lang)) await expect(page.locator('#resultRomanized')).toBeVisible();
      if (phrase.text.includes('\n')) expect(result).toContain('\n');
      await expect(page.locator('#errorBanner')).toBeHidden();
      // Word-by-word: the app (unchanged) translates 120 ms after a word
      // boundary if no further key arrives. With random 60–180 ms keys a
      // typist can, by chance, never leave that gap in a short phrase — then
      // a single translation at the end is correct. So the assertion is
      // exact instead: whenever the typist DID pause past the debounce
      // after a word (150 ms, allowing for timer jitter) before the end,
      // an intermediate result must have shown.
      const pausedAfterWord = keys.some((k, i) => k.k === ' ' && i < keys.length - 1 && keys[i + 1].t - k.t >= 150);
      if (pausedAfterWord) expect((await seenResults(page)).length, `results should update word by word (${phrase.id}: ${JSON.stringify(await seenResults(page))})`).toBeGreaterThanOrEqual(2);

      // copy
      await tap(page, page.locator('#copyResultBtn'));
      await expect(page.locator('#toast')).toHaveText(/Copied|Could not copy/);
      if (test.info().project.use.browserName === 'chromium') {
        const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
        if (clip !== null) expect(clip).toBe(result);
      }
      const afterRows = await historyRows(page);
      if (afterRows.length <= before) {
        const related = afterRows.filter((r) => phrase.text.startsWith(r.sourceText.slice(0, 20))).map((r) => ({ t: r.targetLang, p: r.provider, s: r.sourceText.slice(-30), ts: r.timestamp }));
        console.log(`[debug ${phrase.id}] now=${Date.now()} rows=${JSON.stringify(related)}`);
      }
      expect(afterRows.length, `history grows (${phrase.id})`).toBeGreaterThan(before);
      const rows = await historyRows(page);
      const saved = rows.find((r) => r.sourceText === phrase.text.trim() && r.targetLang === lang);
      expect(saved, 'final phrase saved to history').toBeTruthy();
      expect(saved.provider).toBe('bergamot');
      translations[lang].push({ id: phrase.id, en: phrase.text, xx: result });
      m(lang).outputs.push({ id: phrase.id, src: phrase.text, enToXx: result });
    }
    await page.screenshot({ path: test.info().outputPath(`final-en-${lang}.png`) });
  });
}

// ---------- Flow 3: offline xx -> en, then pivots ----------
for (const lang of LANGS) {
  test(`flow 3 — offline ${lang}→en and pivots`, async () => {
    await setNetwork(context, site, false);
    await setPair(page, lang, 'en');
    await waitWarm(page, lang, 'en', 30000).catch(() => {});
    for (const t of translations[lang] || []) {
      if (t.id === 'paragraph' && ENGINE === 'fake') continue; // the fake engine's "Cyrillic" isn't real text
      await clearInput(page);
      if (t.xx.length > 100) await page.keyboard.insertText(t.xx);
      else await humanType(page, t.xx);
      const back = await settledResult(page);
      expect(back.trim()).not.toBe('');
      expect(back.trim()).not.toBe(t.xx.trim());
      expect(back).not.toMatch(/[Ѐ-ӿͰ-Ͽऀ-ॿ]/);
      const out = m(lang).outputs.find((o) => o.id === t.id);
      if (out) out.xxToEn = back;
    }
    await page.screenshot({ path: test.info().outputPath(`final-${lang}-en.png`) });

    // Pivots: bg -> another installed language, and every other xx -> bg.
    const others = LANGS.filter((l) => l !== 'bg');
    const pivots = lang === 'bg' ? others.slice(0, 1).map((o) => ['bg', o]) : [[lang, 'bg']];
    for (const [s, tgt] of pivots) {
      await setPair(page, s, tgt);
      const sample = s === 'bg' ? (translations.bg || [])[0] : (translations[s] || [])[0];
      if (!sample) continue;
      await clearInput(page);
      const started = Date.now();
      await page.keyboard.insertText(sample.xx);
      const out = await settledResult(page, { timeout: 40000 });
      m(lang).pivotMs.push(Date.now() - started);
      expect(out.trim()).not.toBe('');
      expect(out.trim()).not.toBe(sample.xx.trim());
      if (NON_LATIN[tgt]) expect(out).toMatch(NON_LATIN[tgt]);
      await expect(page.locator('#translationNote')).toHaveText('Offline translation via English');
      await expect(page.locator('#errorBanner')).toBeHidden();
      // Warm pivot timing, on a DIFFERENT phrase: the same text again
      // would (correctly) be a history replay, not an engine call.
      const second = (translations[s] || [])[1];
      if (second) {
        await clearInput(page);
        const t0 = Date.now();
        await page.keyboard.insertText(`${second.xx} `);
        await settledResult(page, { quietMs: 300, notEqual: out });
        m(lang).pivotMs.push(Date.now() - t0 - 120); // minus the word-boundary debounce
      }
    }
  });
}

// ---------- Flow 4: dictation, offline ----------
test(`flow 4 — dictation offline (${LANGS[0]})`, async () => {
  const lang = LANGS[0];
  await setNetwork(context, site, false);
  await setPair(page, 'en', lang);
  await clearInput(page);
  await instrumentNoWrites(page);
  const gap = 4000; // default phrase gap
  const phrases = ['Where is the station', 'I need a doctor', 'Thank you very much'];
  const results = [];
  for (let i = 0; i < phrases.length; i++) {
    // Each phrase arrives in bursts, the way iOS delivers it; the second
    // boundary has NO separating space (the real-device word-gluing case).
    const lead = i === 0 ? '' : (i === 2 ? '' : ' ');
    const words = phrases[i].split(' ');
    await dictate(page, lead + words.slice(0, 2).join(' '));
    await page.waitForTimeout(250);
    await dictate(page, ` ${words.slice(2).join(' ')}`);
    await expect(page.locator('#sourceOverlay')).toHaveText(new RegExp(`^${phrases[i]}$`));
    const r = await settledResult(page, { notEqual: results[results.length - 1] || null });
    results.push(r);
    if (NON_LATIN[lang]) expect(r).toMatch(NON_LATIN[lang]);
    if (i < phrases.length - 1) await page.waitForTimeout(gap + 600);
  }
  // mic off: iOS clears, then refills the whole session re-punctuated.
  await dictate(page, '', { replace: true });
  await dictate(page, 'Where is the station? I need a doctor. Thank you very much.', { replace: true });
  await expect(page.locator('#sourceOverlay')).toHaveText('Thank you very much.');
  await settledResult(page);
  const writes = await writeCount(page);
  expect(writes.count, `app wrote to #sourceText during dictation: ${writes.calls.join(', ')}`).toBe(0);
});

// ---------- Flow 5: swap / restore / change target follow pre-warm ----------
test(`flow 5 — swap, restore, change target (${LANGS[0]})`, async () => {
  const lang = LANGS[0];
  await setNetwork(context, site, false);
  await setPair(page, 'en', lang);
  await clearInput(page);
  await page.keyboard.insertText('Good evening');
  await settledResult(page);

  await tap(page, page.locator('#swapBtn'));
  expect(await page.inputValue('#sourceLang')).toBe(lang);
  await expect(page.getByTestId('offline-download')).toBeHidden();
  await waitWarm(page, lang, 'en', 5000);

  // Restore an en -> xx entry from History.
  await tap(page, page.getByRole('tab', { name: 'History' }));
  const item = page.locator('.history-item', { hasText: `English → ${LANGUAGE_NAMES[lang]}` }).first();
  await tap(page, item);
  expect(await page.inputValue('#targetLang')).toBe(lang);
  await waitWarm(page, 'en', lang, 5000);

  // A target that isn't installed: the button reflects it.
  const notInstalled = ['es', 'de', 'fr', 'it', 'pt'].find((c) => !LANGS.includes(c)) || 'tr';
  await chooseLanguage(page, 'target', notInstalled);
  await expect(page.getByTestId('offline-download')).toBeVisible();
  await expect(page.getByTestId('offline-download')).toHaveAttribute('data-state', 'downloadable');
  await chooseLanguage(page, 'target', 'ja'); // no pack exists for Japanese
  await expect(page.getByTestId('offline-download')).toBeHidden();
  await chooseLanguage(page, 'target', lang);
  await expect(page.getByTestId('offline-download')).toBeHidden();
  await waitWarm(page, 'en', lang, 5000);
});

// ---------- Flow 6: back online — network replaces, one row, upgrades ----------
test(`flow 6 — online again (${LANGS[0]})`, async () => {
  const lang = LANGS[0];
  await mockProviders(context, { delayMs: 50 });
  await setNetwork(context, site, true);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await setPair(page, 'en', lang);
  await waitWarm(page, 'en', lang, 10000);

  // A brand-new phrase in one go -> exactly one history row, network text.
  await clearInput(page);
  const before = (await historyRows(page)).length;
  const text = 'Is breakfast included in the price?';
  await page.keyboard.insertText(text);
  if (LIVE_PROVIDERS) await expectSavedFromNetwork(page, text, lang);
  else await expect(page.locator('#resultText')).toHaveText(mockTranslate(text, lang), { timeout: 10000 });
  await page.waitForTimeout(800);
  const rows = await historyRows(page);
  expect(rows.length - before).toBe(1);
  const row = rows.find((r) => r.sourceText === text);
  expect(row.provider).not.toBe('bergamot');
  if (!LIVE_PROVIDERS) expect(row.translatedText).toBe(mockTranslate(text, lang));
  await expect(page.locator('#resultText')).toHaveText(row.translatedText);

  // A phrase saved on-device earlier: replayed instantly, then upgraded
  // after 1.5 s without input.
  const offlinePhrase = PHRASES[0].text;
  const savedBefore = (await historyRows(page)).find((r) => r.sourceText === offlinePhrase && r.targetLang === lang);
  expect(savedBefore.provider).toBe('bergamot');
  await clearInput(page);
  await page.keyboard.insertText(offlinePhrase);
  await expect(page.locator('#resultText')).toHaveText(savedBefore.translatedText);
  if (LIVE_PROVIDERS) {
    // A real provider may agree with the on-device wording; the upgrade
    // only rewrites the row (and the screen) when the text differs.
    await page.waitForTimeout(6000);
    const after = (await historyRows(page)).find((r) => r.id === savedBefore.id);
    if (after.translatedText !== savedBefore.translatedText) await expect(page.locator('#resultText')).toHaveText(after.translatedText);
    test.info().annotations.push({ type: 'upgrade', description: after.translatedText === savedBefore.translatedText ? 'provider agreed with on-device text' : `upgraded via ${after.provider}` });
  } else {
    await expect(page.locator('#resultText')).toHaveText(mockTranslate(offlinePhrase, lang), { timeout: 6000 });
    const upgraded = (await historyRows(page)).find((r) => r.id === savedBefore.id);
    expect(upgraded.translatedText).toBe(mockTranslate(offlinePhrase, lang));
    expect(upgraded.provider).not.toBe('bergamot');
  }
});

// ---------- Flow 7: slow providers — on-device first, replaced later ----------
test(`flow 7 — providers delayed 2 s (${LANGS[0]})`, async () => {
  const lang = LANGS[0];
  await mockProviders(context, { delayMs: 2000 });
  await setNetwork(context, site, true);
  await setPair(page, 'en', lang);
  await waitWarm(page, 'en', lang, 10000);
  await clearInput(page);
  const before = (await historyRows(page)).length;
  const text = 'The museum opens at ten tomorrow.';
  await page.evaluate(() => {
    window.__firstChange = null;
    const el = document.getElementById('resultText');
    const start = performance.now();
    window.__typedAt = start;
    new MutationObserver(() => { if (window.__firstChange === null && el.textContent) window.__firstChange = performance.now() - window.__typedAt; })
      .observe(el, { childList: true, characterData: true, subtree: true });
  });
  // The 700 ms budget runs from when the translation call starts (the
  // network request goes out), not from the keystroke: the unchanged
  // 120 ms word-boundary debounce comes before either.
  await page.evaluate(() => {
    window.__netStart = null;
    if (!window.__fetchWrapped) {
      const orig = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : input.url;
        if (window.__netStart === null && /translate\.googleapis|mymemory|translate\.(cutie|fedilab)/.test(url)) window.__netStart = performance.now();
        return orig.call(this, input, init);
      };
      window.__fetchWrapped = true;
    }
    window.__typedAt = performance.now();
  });
  await page.keyboard.insertText(text);
  await page.waitForFunction(() => window.__firstChange !== null, null, { timeout: 5000 });
  const { firstMs, sinceKeyMs } = await page.evaluate(() => ({
    firstMs: window.__firstChange + window.__typedAt - (window.__netStart ?? window.__typedAt),
    sinceKeyMs: window.__firstChange,
  }));
  test.info().annotations.push({ type: 'on-device-first', description: `${Math.round(firstMs)} ms after the call started, ${Math.round(sinceKeyMs)} ms after the keystroke` });
  if (!LIVE_PROVIDERS) {
    expect(firstMs, 'on-device result within 700 ms').toBeLessThan(700);
    expect(await page.textContent('#resultText')).not.toBe(mockTranslate(text, lang));
    await expect(page.locator('#resultText')).toHaveText(mockTranslate(text, lang), { timeout: 8000 });
  } else {
    // Real providers aren't delayed: whichever answers first, the network
    // result must end up on screen and in the single history row.
    await expectSavedFromNetwork(page, text, lang);
  }
  await page.waitForTimeout(500);
  const rows = await historyRows(page);
  expect(rows.length - before).toBe(1);
  const row = rows.find((r) => r.sourceText === text);
  expect(row.provider).not.toBe('bergamot');
  if (!LIVE_PROVIDERS) expect(row.translatedText).toBe(mockTranslate(text, lang));
  await expect(page.locator('#resultText')).toHaveText(row.translatedText);
  m(lang).onDeviceFirstMs = firstMs;
  await mockProviders(context, { delayMs: 0 });
});

// ---------- Flow 8: cold offline launch ----------
test(`flow 8 — cold offline launch (${LANGS[0]})`, async ({ browserName }) => {
  const lang = LANGS[0];
  const sw = test.info().project.metadata && test.info().project.metadata.swOk;
  test.skip(sw === false, `service worker canary failed on ${browserName}`);
  await setPair(page, 'en', lang);
  await page.close();
  await setNetwork(context, site, false);
  const swResponses = [];
  context.on('response', (r) => { if (/vendor\/bergamot\/worker\//.test(r.url())) swResponses.push({ url: r.url(), sw: r.fromServiceWorker() }); });
  site.resetStats();
  page = await context.newPage();
  await page.goto(`${site.url}?test=1&native=0`);
  await expect(page.locator('#sourceLang option')).not.toHaveCount(0);
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await tap(page, page.getByRole('tab', { name: 'History' }));
  await expect(page.locator('.history-item').first()).toBeVisible();
  await tap(page, page.getByRole('tab', { name: 'Translate' }));
  await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 15000 });
  await setPair(page, 'en', lang);
  await clearInput(page);
  const fresh = 'The ferry leaves from the north harbour.';
  await page.keyboard.insertText(fresh);
  const out = await settledResult(page, { timeout: 40000 });
  if (NON_LATIN[lang]) expect(out).toMatch(NON_LATIN[lang]);
  await expect(page.locator('#errorBanner')).toBeHidden();
  const hits = site.stats(); // empty for a remote site: there, success while offline is the proof
  expect(Object.keys(hits).filter((k) => k.startsWith('vendor/') || k.startsWith('models/v1/')), 'nothing fetched from the network').toEqual([]);
  if (ENGINE === 'real') {
    const wasm = swResponses.filter((r) => r.url.endsWith('.wasm'));
    if (wasm.length) expect(wasm.every((r) => r.sw)).toBe(true);
    test.info().annotations.push({ type: 'wasm-from-sw', description: wasm.length ? 'observed' : 'not observable in this browser; proven by zero network hits' });
  }
  const timings = await page.evaluate(() => window.__offlineTestHooks.timings);
  const cold = timings.find((t) => t.kind === 'cold');
  if (cold) m(lang).coldMs.push(cold.ms);
  // warm translations of <= 15 words
  for (const p of PHRASES.filter((x) => x.text.split(/\s+/).length <= 15).slice(0, 8)) {
    await clearInput(page);
    const t0 = Date.now();
    await page.keyboard.insertText(`${p.text} `);
    await settledResult(page, { quietMs: 250 });
    m(lang).warmMs.push(Date.now() - t0 - 120); // minus the word-boundary debounce
  }
});

// ---------- Flow 9: storage budget, in a fresh profile ----------
test(`flow 9 — storage budget (${LANGS.join(',')})`, async ({ browser }, testInfo) => {
  test.skip(LANGS.length < 2, 'needs two languages in the shard');
  const [a, b] = LANGS;
  const budgetMB = Math.ceil(1.4 * Math.max(packMB(a), packMB(b)) * 100) / 100;
  await setNetwork(context, site, true); // flow 8 left the shared server unreachable (WebKit)
  const ctx = await browser.newContext(contextOptionsFrom(testInfo.project.use));
  await useFakeEngineIfNeeded(ctx);
  await mockProviders(ctx);
  const p = await ctx.newPage();
  await openApp(p, site, `&budgetMB=${budgetMB}`);
  await downloadViaUi(p, a, { expectRemoval: false });

  // Second language: the sheet, LRU preselected, never the current pair.
  await setPair(p, 'en', b);
  site.resetStats();
  await tap(p, p.getByTestId('offline-download'));
  const sheet = p.getByTestId('offline-sheet');
  await expect(sheet).toBeVisible();
  await expect(p.getByTestId(`offline-sheet-remove-${a}`)).toBeChecked();
  await expect(p.getByTestId(`offline-sheet-remove-${b}`)).toHaveCount(0);
  await expect(p.getByTestId('offline-sheet-title')).toContainText(`Remove ${LANGUAGE_NAMES[a]}`);
  await tap(p, p.getByTestId('offline-sheet-cancel'));
  await expect(sheet).toBeHidden();
  await p.waitForTimeout(500);
  expect(Object.keys(await hooks(p, 'packs'))).toEqual([a]);
  expect(Object.keys(site.stats()).filter((k) => k.startsWith(`models/v1/${b}`) || k.startsWith(`models/v1/en${b}`))).toEqual([]);

  // The current pair's languages are never offered: a -> b protects a.
  await setPair(p, a, b);
  await tap(p, p.getByTestId('offline-download'));
  await expect(sheet).toBeVisible();
  await expect(p.getByTestId(`offline-sheet-remove-${a}`)).toHaveCount(0);
  await expect(p.getByTestId('offline-sheet-confirm')).toBeDisabled();
  await tap(p, p.getByTestId('offline-sheet-cancel'));

  // Confirm: old pack removed, new one downloaded, usage updated.
  await setPair(p, 'en', b);
  await tap(p, p.getByTestId('offline-download'));
  await tap(p, p.getByTestId('offline-sheet-confirm'));
  await expect(p.getByTestId('offline-download')).toHaveClass(/is-tick/, { timeout: 120000 });
  expect(Object.keys(await hooks(p, 'packs'))).toEqual([b]);
  await tap(p, p.getByRole('tab', { name: 'Settings' }));
  await expect(p.getByTestId(`offline-pack-${b}`)).toBeVisible();
  await expect(p.getByTestId(`offline-pack-${a}`)).toHaveCount(0);
  await expect(p.getByTestId('offline-usage')).toContainText(`of ${Math.max(1, Math.round(budgetMB))} MB`);
  const usedText = await p.getByTestId('offline-usage').textContent();
  expect(usedText).toMatch(new RegExp(`Using ${Math.max(1, Math.round(packMB(b)))} MB`));

  // Remove from Settings.
  await tap(p, p.getByTestId(`offline-remove-${b}`));
  await expect(p.getByTestId(`offline-pack-${b}`)).toHaveCount(0);
  await expect(p.getByTestId('offline-usage')).toContainText('Using 0 MB');
  expect(Object.keys(await hooks(p, 'packs'))).toEqual([]);
  const leftovers = await p.evaluate(async () => (await (await caches.open('offline-models-v1')).keys()).map((r) => r.url).filter((u) => /models\/v1|vendor\/bergamot/.test(u)));
  expect(leftovers).toEqual([]);
  await ctx.close();
});
