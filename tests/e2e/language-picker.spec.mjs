// The language dropdowns and the romanized line, as asked for after v3.0:
// a short list (downloaded languages first, a few recent ones, the popular
// ones) with "More languages…" opening the full, searchable list; and a
// romanized second line under every translation that isn't in Latin
// letters. Fake engine and mocked providers (tests/helpers.mjs).
import { test, expect } from '@playwright/test';
import { startServer } from '../serve.mjs';
import {
  SITE_DIR, LANGS, mockProviders, openApp, setPair, chooseLanguage, tap, clearInput,
  settledResult, historyRows, downloadViaUi, LANGUAGE_NAMES,
} from '../helpers.mjs';

const lang = LANGS.includes('bg') ? 'bg' : LANGS[0];
// The download emoji a language that can be downloaded carries in the dropdown.
const MARK = '\u2B07\uFE0F';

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
    await fn({ site, context, page });
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await site.close();
  }
}

const optionValues = (page, select) => page.locator(`${select} option`).evaluateAll((os) => os.map((o) => o.value));
const groupLabels = (page, select) => page.locator(`${select} optgroup`).evaluateAll((gs) => gs.map((g) => g.label));
const groupOf = (page, select, code) => page.locator(`${select} option[value="${code}"]`).evaluate((o) => (o.parentElement.label || null));

test('short list, "More languages…", downloaded first', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ page }) => {
    // A handful of languages plus "More languages…", not all of them.
    const target = await optionValues(page, '#targetLang');
    expect(target[target.length - 1]).toBe('__more');
    expect(target.length).toBeLessThanOrEqual(12);
    expect(await groupLabels(page, '#targetLang')).toContain('Popular');
    for (const code of ['en', 'es', 'fr', 'de']) expect(target).toContain(code);
    expect(target).not.toContain('tr');
    expect(await page.locator('#targetLang option[value="__more"]').textContent()).toBe('More languages…');

    // "More languages…" opens the full list; the dropdown keeps its value.
    const before = await page.inputValue('#targetLang');
    await page.selectOption('#targetLang', '__more');
    const sheet = page.getByTestId('lang-sheet');
    await expect(sheet).toBeVisible();
    expect(await page.inputValue('#targetLang')).toBe(before);
    expect(await sheet.locator('.lang-sheet-item').count()).toBeGreaterThan(target.length);
    // Search narrows it.
    await sheet.getByTestId('lang-sheet-search').fill('tur');
    await expect(sheet.locator('li:not([hidden]) .lang-sheet-item')).toHaveText(['Turkish']);
    await tap(page, sheet.getByTestId('lang-option-tr'));
    await expect(sheet).toBeHidden();
    await expect(page.locator('#targetLang')).toHaveValue('tr');
    // …and it's in the short list from now on.
    expect(await groupOf(page, '#targetLang', 'tr')).toBe('Recent');

    // Done closes without changing anything.
    await page.selectOption('#sourceLang', '__more');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('lang-option-auto')).toBeVisible(); // source list has Detect language
    await tap(page, sheet.getByTestId('lang-sheet-close'));
    await expect(sheet).toBeHidden();
    await expect(page.locator('#sourceLang')).toHaveValue('en');

    // A downloaded language goes to the top, under "Downloaded".
    await downloadViaUi(page, lang);
    await expect.poll(() => groupLabels(page, '#targetLang')).toEqual(expect.arrayContaining(['Downloaded']));
    expect((await groupLabels(page, '#targetLang'))[0]).toBe('Downloaded');
    expect(await groupOf(page, '#targetLang', lang)).toBe('Downloaded');
    expect((await groupLabels(page, '#sourceLang'))[0]).toBe('Downloaded');
    await page.selectOption('#targetLang', '__more');
    await expect(sheet.getByTestId(`lang-option-${lang}`).locator('.lang-sheet-badge')).toHaveText('Downloaded');
    await tap(page, sheet.getByTestId('lang-sheet-close'));

    // Still at the top after a relaunch (read before the offline module loads).
    await page.reload();
    await expect(page.locator('#targetLang option')).not.toHaveCount(0);
    expect((await groupLabels(page, '#targetLang'))[0]).toBe('Downloaded');

    // Swapping to a language that's only in the other list still works.
    await setPair(page, 'en', 'tr');
    await tap(page, page.locator('#swapBtn'));
    await expect(page.locator('#sourceLang')).toHaveValue('tr');
    await expect(page.locator('#targetLang')).toHaveValue('en');
  });
});

test('download strip sits on its own line under the dropdowns, which keep their room', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ page }) => {
    await setPair(page, 'en', lang);
    const btn = page.getByTestId('offline-download');
    await expect(btn).toBeVisible({ timeout: 15000 });
    // Says what it does, with the language's name and size, and one action word.
    await expect(btn.locator('.offline-btn-title')).toHaveText(`Use ${LANGUAGE_NAMES[lang]} offline`);
    await expect(page.getByTestId('offline-label')).toHaveText(/^Download once · \d+ MB$/);
    await expect(btn.locator('.offline-btn-text')).toHaveText('Download');
    // Full width, straight under the dropdowns.
    const b = await btn.boundingBox();
    const sel = await page.locator('#targetLang').boundingBox();
    const src = await page.locator('#sourceLang').boundingBox();
    expect(b.y).toBeGreaterThanOrEqual(sel.y + sel.height - 1);
    expect(b.y - (sel.y + sel.height)).toBeLessThan(24);
    expect(Math.abs(b.x - src.x)).toBeLessThanOrEqual(2);
    expect(Math.abs((b.x + b.width) - (sel.x + sel.width))).toBeLessThanOrEqual(2);
    // The dropdowns show "From"/"To" over the plain name, and the name fits.
    await expect(page.locator('#targetLang').locator('xpath=..').locator('.lang-pick-caption')).toHaveText('To');
    await expect(page.locator('#sourceLang').locator('xpath=..').locator('.lang-pick-caption')).toHaveText('From');
    await expect(page.locator('#targetLangName')).toHaveText(LANGUAGE_NAMES[lang]);
    const fits = await page.locator('#targetLangName').evaluate((s) => s.scrollWidth <= s.clientWidth + 1);
    expect(fits).toBe(true);
    const face = await page.locator('#targetLangName').evaluate((n) => n.parentElement.getBoundingClientRect().toJSON());
    expect(Math.abs(face.width - sel.width)).toBeLessThanOrEqual(1); // the select covers its face, so a tap opens it
    expect(Math.abs(face.height - sel.height)).toBeLessThanOrEqual(1);
  });
});

test('languages that can be downloaded are marked; no Esperanto', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ page }) => {
    // Once the offline module knows the catalogue, the short list says which
    // languages can be downloaded, in words (an <option> holds only text).
    await expect.poll(() => page.locator('#targetLang option[value="es"]').textContent(), { timeout: 15000 })
      .toBe(`Spanish  ${MARK}`);
    expect(await page.locator('#targetLang option[value="zh"]').textContent()).toBe('Chinese');
    expect(await page.locator('#targetLang option[value="en"]').textContent()).toBe('English');
    expect(await page.locator('#targetLangName').textContent()).not.toContain(MARK);

    // The full list puts them in their own section, each with a cloud icon.
    await page.selectOption('#targetLang', '__more');
    const sheet = page.getByTestId('lang-sheet');
    await expect(sheet).toBeVisible();
    const sections = await sheet.locator('.lang-sheet-section > span').allTextContents();
    expect(sections).toEqual(['Can be downloaded', 'Online only']);
    await expect(sheet.getByTestId(`lang-option-${lang}`).getByTestId('lang-downloadable')).toBeVisible();
    await expect(sheet.getByTestId('lang-option-ja').getByTestId('lang-downloadable')).toHaveCount(0);
    // Searching hides a section left with nothing in it.
    await sheet.getByTestId('lang-sheet-search').fill('japan');
    await expect(sheet.locator('.lang-sheet-section:not([hidden]) > span')).toHaveText(['Online only']);
    await sheet.getByTestId('lang-sheet-search').fill('');

    // Constructed languages are gone, even though the server offered Esperanto.
    await expect(sheet.getByTestId('lang-option-eo')).toHaveCount(0);
    await expect(sheet.locator('.lang-sheet-item', { hasText: 'Esperanto' })).toHaveCount(0);
    await tap(page, sheet.getByTestId('lang-sheet-close'));

    // Downloaded: its own section, the plain name in the short list, and the
    // marking remembered for the next launch (before the offline module loads).
    await downloadViaUi(page, lang);
    await expect.poll(() => groupOf(page, '#targetLang', lang)).toBe('Downloaded');
    expect(await page.locator(`#targetLang option[value="${lang}"]`).textContent()).not.toContain(MARK);
    await page.selectOption('#targetLang', '__more');
    expect((await sheet.locator('.lang-sheet-section > span').allTextContents())[0]).toBe('Downloaded');
    await tap(page, sheet.getByTestId('lang-sheet-close'));
    await page.reload();
    await expect(page.locator('#targetLang option')).not.toHaveCount(0);
    const other = lang === 'fr' ? 'de' : 'fr';
    expect(await page.locator(`#targetLang option[value="${other}"]`).textContent()).toBe(`${LANGUAGE_NAMES[other]}  ${MARK}`);
  });
});

test('romanized line for every non-Latin script', async ({ browser }, testInfo) => {
  await withApp(browser, testInfo, async ({ page }) => {
    const roman = page.locator('#resultRomanized');

    // Thai: no on-device scheme; Google's romanization (dt=rm) is shown and
    // saved with the history entry, so it's there offline later.
    await setPair(page, 'en', 'th');
    await clearInput(page);
    await page.keyboard.insertText('Hello ');
    expect(await settledResult(page)).toBe('สวัสดี');
    await expect(roman).toBeVisible();
    await expect(roman).toHaveText('sawatdi');
    await expect.poll(async () => (await historyRows(page)).some((r) => r.targetLang === 'th' && r.romanized === 'sawatdi')).toBe(true);
    await tap(page, page.getByRole('tab', { name: 'History' }));
    await expect(page.locator('.history-item', { hasText: 'สวัสดี' }).first().locator('.history-romanized')).toHaveText('sawatdi');
    await tap(page, page.getByRole('tab', { name: 'Translate' }));

    // Chinese without a provider romanization: the on-device pinyin table.
    await chooseLanguage(page, 'target', 'zh');
    await clearInput(page);
    await page.keyboard.insertText('Hi there ');
    expect(await settledResult(page)).toBe('你好');
    await expect(roman).toHaveText('nǐ hǎo');

    // Hindi: on-device scheme.
    await chooseLanguage(page, 'target', 'hi');
    await clearInput(page);
    await page.keyboard.insertText('Good ');
    await settledResult(page);
    await expect(roman).toBeVisible();
    expect(await roman.textContent()).toMatch(/[a-z]/);
    expect(await roman.textContent()).not.toMatch(/[\u0900-\u097f]/);

    // Latin-script target: no second line.
    await chooseLanguage(page, 'target', 'es');
    await clearInput(page);
    await page.keyboard.insertText('Good morning ');
    await settledResult(page);
    await expect(roman).toBeHidden();
  });
});
