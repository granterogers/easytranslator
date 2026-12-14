// Can this browser (as driven by Playwright) run our service worker at all?
// Registers, takes control, and serves a cached shell file while offline.
// The result decides which profiles run the SW-dependent flows (8, 10, the
// cold-start part of 11); CI records it in sw-canary.json.
import { test, expect } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { startServer } from '../serve.mjs';
import { SITE_DIR, RESULTS_DIR, setNetwork } from '../helpers.mjs';

test('service worker registers, controls the page, and serves offline', async ({ browser, browserName }) => {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext();
  const page = await context.newPage();
  let ok = false;
  let reason = '';
  try {
    await page.goto(site.url);
    // (waitForFunction can't take an async predicate: a Promise is truthy.)
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.reload();
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await setNetwork(context, site, false);
    const status = await page.evaluate(async () => (await fetch('css/styles.css')).status);
    expect(status).toBe(200);
    ok = true;
  } catch (err) {
    reason = err.message.split('\n')[0];
    throw err;
  } finally {
    mkdirSync(RESULTS_DIR, { recursive: true });
    writeFileSync(`${RESULTS_DIR}/sw-canary-${browserName}.json`, JSON.stringify({ browser: browserName, ok, reason }));
    await context.close();
    await site.close();
  }
});
