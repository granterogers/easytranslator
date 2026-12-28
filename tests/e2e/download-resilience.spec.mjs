// Downloads on a bad connection. Written after a real iPhone report: a
// Portuguese download said "error downloading" and the app froze. A
// download must survive a dropped connection, explain what went wrong in
// words, keep what it already has, resume from there, and leave a record in
// the on-device problem log.
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import { SITE_DIR, LANGS, mockProviders, openApp, setPair, tap, hooks, setNetwork } from '../helpers.mjs';

const lang = LANGS.includes('bg') ? 'bg' : LANGS[0];

function ctxOptions(use) {
  return { isMobile: use.isMobile, hasTouch: use.hasTouch, userAgent: use.userAgent, viewport: use.viewport };
}

async function withApp(browser, testInfo, fn) {
  const site = await startServer({ root: SITE_DIR, port: 0 });
  const context = await browser.newContext(ctxOptions(testInfo.project.use));
  try {
    await context.addInitScript(() => { window.__offlineTestConfig = { fakeEngine: {} }; });
    await mockProviders(context);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await openApp(page, site);
    await setPair(page, 'en', lang);
    try {
      await fn({ site, context, page });
    } finally {
      if (process.env.DEBUG_DIAG) console.log('DIAG events:', JSON.stringify((await diagLog(page)).map((e) => [e.event, e.d && (e.d.error || e.d.kind || e.d.pct)])));
    }
    if (pageErrors.length) console.log('DEBUG log:', JSON.stringify((await diagLog(page)).filter((e) => e.level !== 'info'), null, 1));
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await site.close();
  }
}

// Taps the button and confirms the sheet if one appears (iPhone Safari tab).
async function tapDownload(page) {
  await tap(page, page.getByTestId('offline-download'));
  const sheet = page.getByTestId('offline-sheet');
  await page.waitForTimeout(300);
  if (await sheet.isVisible()) await tap(page, page.getByTestId('offline-sheet-confirm'));
}

const diagLog = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('lt_diag_log') || '[]'));
// The log is written in batches (~0.4 s), so wait for an event to land.
const logHas = (page, event) => expect.poll(async () => (await diagLog(page)).some((e) => e.event === event), { timeout: 5000 }).toBe(true);
const modelFiles = (stats) => Object.keys(stats).filter((k) => k.startsWith('models/v1/'));

test('download strip sits straight under the language dropdowns', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ page }) => {
    const btn = page.getByTestId('offline-download');
    await expect(btn).toBeVisible({ timeout: 15000 });
    // Part of #langRow (so collapsing the row hides it too), on its own line
    // right under the target-language dropdown, as wide as the row.
    expect(await btn.evaluate((b) => b.closest('#langRow') !== null)).toBe(true);
    const b = await btn.boundingBox();
    const sel = await page.locator('#targetLang').boundingBox();
    const row = await page.locator('#langRow').boundingBox();
    expect(b.y).toBeGreaterThanOrEqual(sel.y + sel.height - 1);
    expect(b.y - (sel.y + sel.height)).toBeLessThan(24);
    expect(Math.abs(b.width - row.width)).toBeLessThanOrEqual(2);
  });
});

test('a connection that drops mid-file is retried without the user noticing', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ site, page }) => {
    site.setFaults([{ match: 'model.', mode: 'drop', times: 1 }]);
    await expect(page.getByTestId('offline-download')).toBeVisible({ timeout: 15000 });
    await tapDownload(page);
    await expect(page.getByTestId('offline-download')).toHaveClass(/is-tick/, { timeout: 60000 });
    expect(Object.keys(await hooks(page, 'packs'))).toContain(lang);
    await expect(page.locator('#errorBanner')).toBeHidden();
    await logHas(page, 'download-retry');
    await logHas(page, 'download-done');
  });
});

test('a download that keeps failing explains why, keeps its progress and resumes', async ({ browser }, testInfo) => {
  test.setTimeout(120000);
  await withApp(browser, testInfo, async ({ site, page }) => {
    // The en->xx model never gets through: every attempt is cut off halfway.
    const stuck = `model.en${lang}`;
    site.setFaults([{ match: stuck, mode: 'drop' }]);
    await expect(page.getByTestId('offline-download')).toBeVisible({ timeout: 15000 });
    await tapDownload(page);

    const banner = page.locator('#errorBanner');
    await expect(banner).toBeVisible({ timeout: 60000 });
    await expect(banner).toContainText(/connection kept dropping/i);
    await expect(banner).toContainText(/% is saved/);
    const btn = page.getByTestId('offline-download');
    await expect(btn).toHaveAttribute('data-state', 'resumable');
    await expect(page.getByTestId('offline-label')).toContainText(/stopped at \d+%/);
    expect(Object.keys(await hooks(page, 'packs'))).not.toContain(lang);

    // The app stays usable while all that happens.
    await page.locator('#sourceText').focus();
    await page.keyboard.insertText('Good morning');
    await expect(page.locator('#resultText')).not.toBeEmpty();

    // The problem log has the story, and none of what was typed.
    await logHas(page, 'download-failed');
    const log = await diagLog(page);
    const failed = log.find((e) => e.event === 'download-failed');
    expect(failed && failed.d.kind).toBe('network');
    expect(log.filter((e) => e.event === 'download-retry').length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(log)).not.toContain('Good morning');
    await tap(page, page.getByRole('tab', { name: 'Settings' }));
    await expect(page.getByTestId('problem-log-summary')).toContainText(/error/);
    await expect(page.getByTestId('problem-log-copy')).toBeVisible();
    await tap(page, page.getByRole('tab', { name: 'Translate' }));

    // Connection fixed: one tap resumes, and only the missing file is fetched.
    site.setFaults([]);
    site.resetStats();
    await tapDownload(page);
    await expect(btn).toHaveClass(/is-tick/, { timeout: 60000 });
    expect(Object.keys(await hooks(page, 'packs'))).toContain(lang);
    const fetched = modelFiles(site.stats());
    expect(fetched.length).toBe(1);
    expect(fetched[0]).toContain(stuck);
    await logHas(page, 'download-resume');
  });
});

test('a file missing on the server is reported as the app\'s problem, not retried', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ site, page }) => {
    site.setFaults([{ match: 'vocab.', mode: 'status', status: 404 }]);
    await expect(page.getByTestId('offline-download')).toBeVisible({ timeout: 15000 });
    await tapDownload(page);
    const banner = page.locator('#errorBanner');
    await expect(banner).toBeVisible({ timeout: 30000 });
    await expect(banner).toContainText(/missing on the server \(error 404\)/);
    await expect(banner).toContainText(/not your connection/);
    const vocabHits = Object.entries(site.stats()).filter(([k]) => k.includes('vocab.')).reduce((s, [, n]) => s + n, 0);
    expect(vocabHits).toBe(1);
  });
});

test('tapping download with no connection says so', async ({ browser }, testInfo) => {
  test.setTimeout(90000);
  await withApp(browser, testInfo, async ({ site, context, page }) => {
    await expect(page.getByTestId('offline-download')).toBeVisible({ timeout: 15000 });
    await setNetwork(context, site, false);
    await tapDownload(page);
    const banner = page.locator('#errorBanner');
    await expect(banner).toBeVisible({ timeout: 60000 });
    // Chromium knows it's offline; elsewhere the server just stops answering.
    await expect(banner).toContainText(/offline|connection kept dropping/i);
    await setNetwork(context, site, true);
  });
});
