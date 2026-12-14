// Test lab config. PROFILE picks one browser profile (CI matrix); without
// it, the local suite runs Chromium + WebKit (npm test).
import { defineConfig, devices } from '@playwright/test';

const PROFILES = {
  iphone: { browserName: 'webkit', ...devices['iPhone 15'] },
  android: { browserName: 'chromium', ...devices['Pixel 7'] },
  'desktop-chrome': { browserName: 'chromium', viewport: { width: 1280, height: 900 } },
  'desktop-firefox': { browserName: 'firefox', viewport: { width: 1280, height: 900 } },
  chromium: { browserName: 'chromium' },
  webkit: { browserName: 'webkit' },
  firefox: { browserName: 'firefox' },
};

const ci = Boolean(process.env.CI);
const selected = process.env.PROFILE ? [process.env.PROFILE] : (process.env.LOCAL_PROFILES || 'chromium,webkit').split(',');
// sw-canary results (from the CI job) decide which profiles run the
// service-worker-dependent flows; the spec reads this metadata.
const swOk = (process.env.SW_OK_BROWSERS || 'chromium,webkit,firefox').split(',');

export default defineConfig({
  testDir: 'tests',
  testMatch: ['e2e/**/*.spec.mjs', 'regression_no_writes.js'],
  testIgnore: process.env.TEST_IGNORE ? process.env.TEST_IGNORE.split(',') : [],
  fullyParallel: false,
  workers: 1,
  timeout: Number(process.env.TEST_TIMEOUT_MS || 240000),
  expect: { timeout: 10000 },
  retries: 0,
  // Several runs per CI job (fake-site flows, then real engine): each gets
  // its own report/output folder so the later run doesn't wipe the earlier.
  outputDir: process.env.OUTPUT_DIR || 'test-results',
  reporter: ci
    ? [['list'], ['html', { open: 'never', outputFolder: process.env.REPORT_DIR || 'playwright-report' }], ['json', { outputFile: `${process.env.REPORT_DIR || 'playwright-report'}/results.json` }]]
    : [['list']],
  use: {
    trace: ci ? 'retain-on-failure' : 'off',
    video: ci ? 'retain-on-failure' : 'off',
    screenshot: 'only-on-failure',
  },
  projects: selected.map((name) => ({
    name,
    use: PROFILES[name],
    metadata: { swOk: swOk.includes(PROFILES[name].browserName) },
  })),
});
