// Standing regression guard for the single most important invariant in the
// app (see CLAUDE.md, Language defaults): during dictation the app must
// NEVER write #sourceText.value or call select()/setSelectionRange() on it.
// Any of those stalls iOS dictation. This simulates a multi-phrase dictation
// session the way iOS delivers it — bursts appended to the field plus an
// 'input' event, pauses longer than the phrase gap, one boundary with no
// separating space, and both forms of the mic-off rewrite — and asserts
// zero such calls, while checking the overlay shows only the current phrase.
import { test, expect } from '@playwright/test';
import { startServer } from './serve.mjs';
import { SITE_DIR, mockProviders, mockTranslate, openApp, setPair, instrumentNoWrites, dictate, writeCount, settledResult } from './helpers.mjs';

for (const rewrite of ['clear-then-refill', 'single-replacement']) {
  test(`regression_no_writes — dictation session, mic-off as ${rewrite}`, async ({ browser }) => {
    const site = await startServer({ root: SITE_DIR, port: 0 });
    const context = await browser.newContext();
    try {
      await mockProviders(context);
      const page = await context.newPage();
      await openApp(page, site);
      await setPair(page, 'en', 'bg');
      // Short phrase gap so the test doesn't take a minute.
      await page.evaluate(() => {
        const s = document.getElementById('phraseGapInput');
        s.value = '1.5';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.locator('#sourceText').focus();
      await instrumentNoWrites(page);

      const session = [
        ['Where is', ' the station'],
        [' I need', ' a doctor'],
        ['Thank you', ' very much'], // glued: no space before "Thank"
      ];
      for (let i = 0; i < session.length; i++) {
        for (const chunk of session[i]) {
          await dictate(page, chunk);
          await page.waitForTimeout(200);
        }
        const phrase = session[i].join('').trim();
        await expect(page.locator('#sourceOverlay')).toHaveText(phrase);
        await expect(page.locator('#resultText')).toHaveText(mockTranslate(phrase, 'bg'));
        await page.waitForTimeout(1900); // longer than the 1.5 s gap
      }
      const final = 'Where is the station? I need a doctor. Thank you very much.';
      if (rewrite === 'clear-then-refill') await dictate(page, '', { replace: true });
      await dictate(page, final, { replace: true });
      await expect(page.locator('#sourceOverlay')).toHaveText('Thank you very much.');
      await settledResult(page);

      const writes = await writeCount(page);
      expect(writes.count, `writes during dictation: ${writes.calls.join(', ')}`).toBe(0);
    } finally {
      await context.close();
      await site.close();
    }
  });
}
