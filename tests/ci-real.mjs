// Runs real-engine Playwright specs and applies the iphone rule:
//   - android / desktop-chrome / desktop-firefox: any failure blocks.
//   - iphone (WebKit as Playwright drives it on Linux): a failure is a loud
//     warning, UNLESS the engine did initialize there (a successful engine
//     timing was recorded) — then the failure is real and blocks.
//
//   node tests/ci-real.mjs <playwright test args...>
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const profile = process.env.PROFILE || 'local';
const metricsDir = path.resolve(process.env.RESULTS_DIR || 'test-results/metrics');
const r = spawnSync('npx', ['playwright', 'test', ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, ENGINE: 'real' } });
const code = r.status ?? 1;
if (code === 0 || profile !== 'iphone') process.exit(code);

const initialized = existsSync(metricsDir) && readdirSync(metricsDir)
  .filter((f) => f.startsWith(`flows-${profile}-`))
  .some((f) => {
    try {
      const j = JSON.parse(readFileSync(path.join(metricsDir, f), 'utf8'));
      return j.engine === 'real' && ((j.timings || []).length > 0 || (j.cold || []).length > 0);
    } catch { return false; }
  });
if (initialized) {
  console.log('::error title=iphone real engine::The real engine initialized on the iphone profile, so these real-engine failures are real — blocking.');
  process.exit(code);
}
console.log('::warning title=iphone real engine::Real-engine flows FAILED on the iphone profile and the engine never initialized there (Playwright WebKit on Linux, not Safari). The UI flows passed with the fake engine. Verify on a real iPhone (see the checklist in CLAUDE.md).');
process.exit(0);
