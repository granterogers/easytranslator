// Flow 10: a new deploy (APP_VERSION bumped) arrives while a pack is
// downloading. The reload waits for the download; afterwards the old shell
// cache is gone, the new one is in place, and offline-models-v1 plus every
// pack survived.
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import { SITE_DIR, LANGS, catalogue, mockProviders, openApp, useFakeEngineIfNeeded, downloadViaUi, setPair, tap, hooks, clearInput, settledResult, NON_LATIN, setNetwork } from '../helpers.mjs';

const SITE_V2 = process.env.SITE_V2_DIR || `${SITE_DIR}_v2`;

test('flow 10 — update during a download keeps packs and defers the reload', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.metadata && testInfo.project.metadata.swOk === false, 'service worker canary failed on this browser');
  const lang = LANGS[0];
  const second = Object.keys(catalogue().$languages).find((c) => c !== lang);
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext({ isMobile: testInfo.project.use.isMobile, hasTouch: testInfo.project.use.hasTouch, userAgent: testInfo.project.use.userAgent, viewport: testInfo.project.use.viewport });
  try {
    await useFakeEngineIfNeeded(context);
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 20000 });
    // Second launch: the update reload is only armed for a page that was
    // already controlled when it loaded (first install never reloads).
    await page.reload();
    await page.waitForFunction(() => Boolean(window.__offlineTestHooks) && Boolean(navigator.serviceWorker.controller), null, { timeout: 20000 });
    await downloadViaUi(page, lang);
    const keysBefore = await page.evaluate(() => caches.keys());
    const oldShell = keysBefore.find((k) => k.startsWith('translate-history-v'));
    expect(keysBefore).toContain('offline-models-v1');

    // Record every controllerchange and every reload of the top page.
    await context.addInitScript(() => {
      navigator.serviceWorker.addEventListener('controllerchange', () => sessionStorage.setItem('ccAt', String(Date.now())));
    });
    await page.evaluate(() => navigator.serviceWorker.addEventListener('controllerchange', () => sessionStorage.setItem('ccAt', String(Date.now()))));
    const reloads = [];
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) reloads.push(Date.now()); });

    // Start a slow download, then publish v2 and let the browser find it.
    site.setModelDelay(12000);
    await setPair(page, 'en', second);
    await tap(page, page.getByTestId('offline-download'));
    if (await page.getByTestId('offline-sheet').isVisible()) await tap(page, page.getByTestId('offline-sheet-confirm'));
    await expect(page.getByTestId('offline-download')).toHaveAttribute('data-state', 'downloading');
    await page.evaluate(() => { window.__notReloaded = true; });
    site.setRoot(SITE_V2);
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));

    // The page reloads onto v2 — but only once the download has finished.
    // (Chromium hands control to the new worker mid-download, so the app
    // has to defer; WebKit itself holds the new worker back until the old
    // one's in-flight fetches end. Either way the requirement is the same:
    // the pack must be complete and recorded before the page goes away.)
    await page.waitForFunction(() => window.__notReloaded !== true, null, { timeout: 90000, polling: 250 });
    await page.waitForLoadState('load');
    await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 20000 });
    const packsNow = await hooks(page, 'packs');
    expect(packsNow[second], 'the download survived the update').toBeTruthy();
    const reloadAt = reloads[reloads.length - 1];
    expect(reloadAt, 'reloaded only after the pack was recorded').toBeGreaterThanOrEqual(packsNow[second].downloadedAt);
    const ccAt = Number(await page.evaluate(() => sessionStorage.getItem('ccAt')));
    testInfo.annotations.push({ type: 'update', description: ccAt && ccAt < packsNow[second].downloadedAt ? `controllerchange ${packsNow[second].downloadedAt - ccAt} ms before the download finished: reload deferred by the app` : 'browser activated the new worker only after the download\'s fetches ended' });
    site.setModelDelay(0);

    const keysAfter = await page.evaluate(() => caches.keys());
    expect(keysAfter).not.toContain(oldShell);
    expect(keysAfter.some((k) => /^translate-history-v[^+]*-v2\+/.test(k)), 'the new version has its own cache (version + app fingerprint)').toBe(true);
    expect(keysAfter).toContain('offline-models-v1');
    expect(await page.textContent('#versionTag')).toMatch(/-v2$/);
    const packs = await hooks(page, 'packs');
    expect(Object.keys(packs).sort()).toEqual([lang, second].sort());

    // And the surviving pack still works offline.
    await setNetwork(context, site, false);
    await setPair(page, 'en', lang);
    await clearInput(page);
    await page.keyboard.insertText('See you tomorrow');
    const out = await settledResult(page, { timeout: 40000 });
    if (NON_LATIN[lang]) expect(out).toMatch(NON_LATIN[lang]);
  } finally {
    await context.close();
    await site.close();
  }
});
