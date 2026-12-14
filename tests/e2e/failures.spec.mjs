// Flow 11: failure paths must leave the app behaving exactly as before
// offline translation existed — never an endless spinner, never an error
// that today's app wouldn't show.
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import { SITE_DIR, LANGS, mockProviders, mockTranslate, openApp, downloadViaUi, setPair, clearInput, settledResult, tap, hooks, setNetwork } from '../helpers.mjs';

const SITE_NOCAT = process.env.SITE_NOCAT_DIR || `${SITE_DIR}_nocat`;
const lang = LANGS.includes('bg') ? 'bg' : LANGS[0]; // en->bg has the bundled dictionary

function ctxOptions(use) {
  return { isMobile: use.isMobile, hasTouch: use.hasTouch, userAgent: use.userAgent, viewport: use.viewport };
}

test('flow 11a — an engine that never answers times out and falls through', async ({ browser }, testInfo) => {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await context.addInitScript(() => { window.__offlineTestConfig = { fakeEngine: { hang: true } }; });
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    await downloadViaUi(page, lang);
    await setNetwork(context, site, false);
    await setPair(page, 'en', lang);
    await clearInput(page);
    const t0 = Date.now();
    await page.keyboard.insertText('hello water');
    // Cold-load timeout is 20 s; then the dictionary answers (en->bg).
    const out = await settledResult(page, { timeout: 45000, quietMs: 500 });
    const took = Date.now() - t0;
    expect(took).toBeLessThan(30000);
    await expect(page.locator('#statusLabel')).toBeHidden();
    if (lang === 'bg') {
      await expect(page.locator('#translationNote')).toContainText('approximate');
      expect(out).toMatch(/[Ѐ-ӿ]/);
    }
    // The route is now failed for the session: the next phrase doesn't wait again.
    await clearInput(page);
    const t1 = Date.now();
    await page.keyboard.insertText('thank you');
    await settledResult(page, { timeout: 15000, quietMs: 300 });
    expect(Date.now() - t1).toBeLessThan(5000);
  } finally {
    await context.close();
    await site.close();
  }
});

test('flow 11b — a 404 catalogue leaves the app exactly as today', async ({ browser }, testInfo) => {
  const site = await startServer({ root: SITE_NOCAT, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await mockProviders(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await openApp(page, site);
    await setPair(page, 'en', lang);
    await page.waitForTimeout(1000);
    await expect(page.getByTestId('offline-download')).toBeHidden();
    await tap(page, page.getByRole('tab', { name: 'Settings' }));
    await expect(page.getByTestId('offline-settings')).toBeHidden();
    await tap(page, page.getByRole('tab', { name: 'Translate' }));
    await clearInput(page);
    await page.keyboard.insertText('Good morning');
    await expect(page.locator('#resultText')).toHaveText(mockTranslate('Good morning', lang));
    await expect(page.locator('#errorBanner')).toBeHidden();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await site.close();
  }
});

test('flow 11c — a pair that is not installed never touches /models/v1/', async ({ browser }, testInfo) => {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    site.resetStats();
    for (const target of ['es', 'bg', 'el']) {
      await setPair(page, 'en', target);
      await clearInput(page);
      await page.keyboard.insertText('Where is the pharmacy?');
      await settledResult(page);
    }
    await setNetwork(context, site, false);
    await clearInput(page);
    await page.keyboard.insertText('Where is the bakery?');
    await page.waitForTimeout(2000);
    const modelHits = Object.keys(site.stats()).filter((k) => k.startsWith('models/v1/') || k.startsWith('vendor/'));
    expect(modelHits).toEqual([]);
  } finally {
    await context.close();
    await site.close();
  }
});

test('flow 11d — two unfinished model loads show "Try again"', async ({ browser }, testInfo) => {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await context.addInitScript(() => { window.__offlineTestConfig = { fakeEngine: { hang: true } }; });
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    await downloadViaUi(page, lang);
    // Pre-warm starts a load that never finishes; the "crash" is a reload
    // mid-load. Twice.
    for (let i = 1; i <= 2; i++) {
      await page.waitForFunction((n) => {
        try { return JSON.parse(localStorage.getItem('lt_offline_loading')).attempts === n; } catch (_) { return false; }
      }, i, { timeout: 15000 });
      await page.reload();
      await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 15000 });
    }
    await setPair(page, 'en', lang);
    const btn = page.getByTestId('offline-download');
    await expect(btn).toBeVisible();
    await expect(btn).toHaveAttribute('data-state', 'unsupported-device');
    await expect(page.getByTestId('offline-label')).toHaveText('Try again');
    // Typing still works (dictionary / providers), no engine involved.
    await setNetwork(context, site, false);
    await clearInput(page);
    await page.keyboard.insertText('water please');
    await settledResult(page, { timeout: 10000 });
    await setNetwork(context, site, true);
    // "Try again" resets the marker; with a healthy engine it warms up.
    await page.evaluate(() => window.__offlineTestHooks.setFakeEngine({}));
    await tap(page, btn);
    await expect(btn).toBeHidden({ timeout: 5000 });
    await page.waitForFunction((l) => window.__offlineTestHooks.isWarm('en', l), lang, { timeout: 10000 });
    expect((await hooks(page, 'status', 'en', lang)).state).toBe('ready');
  } finally {
    await context.close();
    await site.close();
  }
});
