// "The app must load without internet access" — the cases a phone actually
// meets, beyond the airplane-mode launch flow 8 already covers (there every
// request fails at once, which is the easy case):
//  - weak signal / Wi-Fi with no internet behind it: requests neither
//    answer nor fail. Before v3.1.1 the service worker waited on the
//    network with no limit, so the app sat on a blank screen.
//  - something answers, but with an error page instead of the app (a
//    broken connection, a portal): that must neither be shown nor saved
//    over the good copy.
//  - back online: the next launch gets the deployed files fresh again.
// Fake engine and mocked providers (tests/helpers.mjs).
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import { SITE_DIR, mockProviders, openApp, tap, clearInput, settledResult } from '../helpers.mjs';

// The service worker gives the network 3 s before opening the saved copy;
// the rest is the app starting up on a slow CI machine.
const OPEN_WITHIN_MS = 10000;

function ctxOptions(use) {
  return { isMobile: use.isMobile, hasTouch: use.hasTouch, userAgent: use.userAgent, viewport: use.viewport };
}

async function withSavedApp(browser, testInfo, fn) {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await context.addInitScript(() => { window.__offlineTestConfig = { fakeEngine: {} }; });
    await mockProviders(context);
    let page = await context.newPage();
    await openApp(page, site);
    // First visit, online: the worker installs and the app is saved.
    await page.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), null, { timeout: 15000 });
    await expect.poll(() => page.evaluate(async () => {
      const keys = await caches.keys();
      const shell = keys.find((k) => k.startsWith('translate-history-v'));
      return shell ? (await (await caches.open(shell)).keys()).length : 0;
    }), { timeout: 15000 }).toBeGreaterThan(10);
    // One translation online, so there's something to find in History later.
    await clearInput(page);
    await page.locator('#sourceText').fill('Where is the train station?');
    await page.locator('#sourceText').dispatchEvent('input');
    await settledResult(page);
    await page.close();
    page = null;

    const relaunch = async () => {
      const p = await context.newPage();
      const errors = [];
      p.on('pageerror', (e) => errors.push(e.message));
      const t0 = Date.now();
      await p.goto(`${site.url}?test=1&native=0`, { timeout: OPEN_WITHIN_MS + 5000 });
      await expect(p.locator('#sourceText')).toBeVisible({ timeout: OPEN_WITHIN_MS });
      await expect(p.locator('#sourceLang option')).not.toHaveCount(0, { timeout: OPEN_WITHIN_MS });
      return { page: p, ms: Date.now() - t0, errors };
    };
    await fn({ site, context, relaunch });
  } finally {
    site.setHanging(false);
    await context.close();
    await site.close();
  }
}

async function expectUsable(page) {
  // Saved history is there, and the app answers from it with no network.
  await tap(page, page.getByRole('tab', { name: 'History' }));
  await expect(page.locator('.history-item').first()).toBeVisible();
  await tap(page, page.getByRole('tab', { name: 'Translate' }));
  await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 15000 });
  await clearInput(page);
  await page.locator('#sourceText').fill('Where is the train station?');
  await page.locator('#sourceText').dispatchEvent('input');
  expect(await settledResult(page)).not.toBe('');
}

test('weak signal: the app opens from its saved copy instead of hanging', async ({ browser }, testInfo) => {
  await withSavedApp(browser, testInfo, async ({ site, relaunch }) => {
    site.setHanging(true);
    const { page, ms, errors } = await relaunch();
    testInfo.annotations.push({ type: 'opened-in', description: `${ms} ms` });
    expect(ms).toBeLessThan(OPEN_WITHIN_MS);
    await expectUsable(page);
    // The offline module and its catalogue came from the saved copy too.
    await expect.poll(() => page.evaluate(() => Boolean(document.getElementById('offlineBtn'))), { timeout: 10000 }).toBe(true);
    expect(errors).toEqual([]);
  });
});

test('an error page from the network is not shown or saved over the app', async ({ browser }, testInfo) => {
  await withSavedApp(browser, testInfo, async ({ site, relaunch }) => {
    site.setFaults([{ match: '', mode: 'status', status: 503 }]);
    const first = await relaunch();
    await expectUsable(first.page);
    expect(first.errors).toEqual([]);
    await first.page.close();
    // The broken answers weren't saved: with the network gone entirely,
    // the saved copy is still the real app.
    site.setFaults([]);
    site.setUnreachable(true);
    const second = await relaunch();
    await expectUsable(second.page);
    expect(second.errors).toEqual([]);
    site.setUnreachable(false);
  });
});

test('back online, a launch gets the deployed files fresh', async ({ browser }, testInfo) => {
  await withSavedApp(browser, testInfo, async ({ site, relaunch }) => {
    site.setHanging(true);
    const offline = await relaunch();
    await offline.page.close();
    site.setHanging(false);
    site.resetStats();
    const online = await relaunch();
    await expect.poll(() => {
      const hits = site.stats();
      return Boolean((hits['index.html'] || hits['']) && hits['js/main.js']);
    }, { timeout: 10000, message: 'the page and its scripts were fetched from the network' }).toBe(true);
    expect(online.errors).toEqual([]);
  });
});
