// "Why is the app so slow upon first load?" (v3.1.3). Every launch used to
// wait on the network — index.html, then main.js, then its six modules,
// one round trip after another — even with the whole app saved by the
// service worker: 1–3 s on a phone. Now the app opens from the saved copy
// and a deploy still arrives (the browser re-checks sw.js on every
// launch; the new worker takes over and the page reloads once onto it).
// Fake engine and mocked providers (tests/helpers.mjs).
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import { SITE_DIR, mockProviders, openApp } from '../helpers.mjs';

const SITE_V2 = process.env.SITE_V2_DIR || `${SITE_DIR}_v2`;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function ctxOptions(use) {
  return { isMobile: use.isMobile, hasTouch: use.hasTouch, userAgent: use.userAgent, viewport: use.viewport };
}

async function withInstalledApp(browser, testInfo, fn) {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await context.addInitScript(() => { window.__offlineTestConfig = { fakeEngine: {} }; });
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), null, { timeout: 15000 });
    await expect.poll(() => page.evaluate(async () => {
      const key = (await caches.keys()).find((k) => k.startsWith('translate-history-v'));
      return key ? (await (await caches.open(key)).keys()).length : 0;
    }), { timeout: 15000 }).toBeGreaterThan(10);
    await page.close();
    await fn({ site, context });
  } finally {
    await context.close();
    await site.close();
  }
}

test('an online launch opens from the saved copy: nothing waits on the network', async ({ browser }, testInfo) => {
  await withInstalledApp(browser, testInfo, async ({ site, context }) => {
    site.resetStats();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await openApp(page, site);
    await page.waitForTimeout(1500); // give the offline module and the update check time to run
    const fetched = Object.keys(site.stats()).filter((k) => k !== 'sw.js' && k !== 'models/registry.json');
    // sw.js is the browser's update check; the catalogue is refreshed in
    // the background. Nothing the page needs to open comes from the network.
    expect(fetched, 'app files fetched from the network on a normal launch').toEqual([]);
    expect(site.stats()['sw.js'] || 0, 'the browser still checked for an update').toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

test('a new deploy still arrives: the page reloads once onto it', async ({ browser }, testInfo) => {
  test.skip(!existsSync(SITE_V2), `needs ${SITE_V2} (scripts/derive-site.mjs --version-suffix v2)`);
  await withInstalledApp(browser, testInfo, async ({ site, context }) => {
    // Opened once more while still on the old version, so the reload-on-
    // update is armed (a first install never reloads).
    let page = await context.newPage();
    await openApp(page, site);
    const before = await page.textContent('#versionTag');
    expect(before).not.toMatch(/-v2$/);
    await page.close();

    site.setRoot(SITE_V2); // deploy
    page = await context.newPage();
    await page.goto(`${site.url}?test=1&native=0`);
    // It opens instantly on the saved (old) version, then moves itself on.
    await expect(page.locator('#versionTag')).toHaveText(/-v2$/, { timeout: 20000 });
    await page.waitForFunction(() => Boolean(window.__offlineTestHooks), null, { timeout: 15000 });
    const keys = await page.evaluate(() => caches.keys());
    expect(keys.filter((k) => k.startsWith('translate-history-v'))).toHaveLength(1);
    expect(keys.find((k) => k.startsWith('translate-history-v'))).toMatch(/-v2\+/);
  });
});

test('the build stamps the app fingerprint into sw.js', () => {
  const sw = readFileSync(path.join(SITE_DIR, 'sw.js'), 'utf8');
  expect(sw).toMatch(/const SHELL_HASH = '[0-9a-f]{12}';/);
});

// No <link rel="modulepreload">: WebKit serves preloaded modules from its
// memory cache past the service worker, so after a deploy the reloaded page
// ran the OLD scripts and never moved on (found in v3.1.3). It only saved
// one round trip on a device's very first visit.
test('index.html has no modulepreload (WebKit would serve stale modules past the worker)', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  expect(html).not.toMatch(/rel="modulepreload"/);
});
