// Memory with the REAL engine, Chromium only (it needs CDP to find the
// renderer process, and /proc to read its RSS — i.e. a Linux runner).
// One pair loaded at a time is the rule this guards: after five pair
// switches, the renderer must come back to within 20% of the first load.
import { test, expect } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { startServer } from '../serve.mjs';
import {
  ENGINE, SITE_DIR, LANGS, PROFILE, mockProviders, openApp, setPair, clearInput,
  settledResult, downloadViaUi, waitWarm, saveMetrics, setNetwork,
} from '../helpers.mjs';

test.describe.configure({ mode: 'serial' });

async function rendererRssMB(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    let kb = 0;
    for (const p of processInfo.filter((x) => x.type === 'renderer')) {
      const status = `/proc/${p.id}/status`;
      if (!existsSync(status)) continue;
      const m = readFileSync(status, 'utf8').match(/VmRSS:\s+(\d+)/);
      if (m) kb += Number(m[1]);
    }
    return Math.round(kb / 1024);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function settle(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await cdp.detach().catch(() => {});
  await page.waitForTimeout(2500);
}

async function translateOnce(page, text) {
  await clearInput(page);
  await page.keyboard.insertText(text);
  return settledResult(page, { timeout: 40000 });
}

test('memory — one pair at a time, back within 20% after 5 switches', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'CDP + /proc memory readings are Chromium/Linux only');
  test.skip(ENGINE !== 'real', 'memory only means something with the real engine');
  test.skip(process.platform !== 'linux', 'reads /proc');
  const [a, b] = LANGS;
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext();
  try {
    await mockProviders(context);
    const page = await context.newPage();
    await openApp(page, site);
    await settle(page);
    const baseline = await rendererRssMB(browser);
    await downloadViaUi(page, a);
    if (b) await downloadViaUi(page, b);
    await setNetwork(context, site, false);

    await setPair(page, 'en', a);
    await waitWarm(page, 'en', a, 30000).catch(() => {});
    await translateOnce(page, 'Where can I buy a ticket for the bus?');
    await settle(page);
    const first = await rendererRssMB(browser);

    const pairs = [[a, 'en'], ['en', a], [a, 'en'], ['en', a], [a, 'en']];
    for (const [s, t] of pairs) {
      await setPair(page, s, t);
      await translateOnce(page, s === 'en' ? 'The room is very quiet.' : await page.textContent('#resultText'));
    }
    await setPair(page, 'en', a);
    await translateOnce(page, 'Where can I buy a ticket for the bus?');
    await settle(page);
    const afterSwitches = await rendererRssMB(browser);

    let pivot = null;
    if (b) {
      await setPair(page, a, b);
      await translateOnce(page, await page.textContent('#resultText'));
      await settle(page);
      pivot = await rendererRssMB(browser);
    }
    // Totals are the whole renderer (page + engine worker); the engine*
    // numbers are what loading translation adds on top of the open app.
    const metrics = {
      profile: PROFILE, lang: a, baselineMB: baseline, firstLoadMB: first, afterSwitchesMB: afterSwitches, pivotMB: pivot,
      engineFirstMB: first - baseline, enginePivotMB: pivot === null ? null : pivot - baseline,
    };
    saveMetrics(`memory-${PROFILE}-${a}`, metrics);
    test.info().annotations.push({ type: 'memory', description: JSON.stringify(metrics) });
    expect(afterSwitches, `renderer RSS after 5 switches (${afterSwitches} MB) vs first load (${first} MB)`).toBeLessThanOrEqual(Math.round(first * 1.2));
  } finally {
    await context.close();
    await site.close();
  }
});
