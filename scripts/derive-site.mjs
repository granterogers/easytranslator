// Test-only: derive a variant of an already-built site without rebuilding
// or re-downloading models (a plain copy — cheap next to a rebuild).
//   node scripts/derive-site.mjs <src> <dst> --version-suffix v2   (a "newer deploy")
//   node scripts/derive-site.mjs <src> <dst> --no-catalogue        (registry.json -> 404)
import { cpSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const [src, dst, ...rest] = process.argv.slice(2);
if (!src || !dst) throw new Error('usage: derive-site.mjs <src> <dst> [--version-suffix x] [--no-catalogue]');
const suffixIdx = rest.indexOf('--version-suffix');
rmSync(dst, { recursive: true, force: true });
cpSync(src, dst, { recursive: true, filter: () => true, preserveTimestamps: true, force: true, dereference: false, mode: 0, verbatimSymlinks: true });
if (suffixIdx !== -1) {
  const suffix = rest[suffixIdx + 1];
  for (const f of ['js/version.js', 'sw.js']) {
    const p = path.join(dst, f);
    writeFileSync(p, readFileSync(p, 'utf8').replace(/APP_VERSION = '([^']+)'/, `APP_VERSION = '$1-${suffix}'`));
  }
  // A real deploy changes the app fingerprint too (scripts/build-site.mjs),
  // and with it every module URL (?v=…) — so must this one, or the two
  // versions would share module URLs, which a real deploy never does.
  const sw = readFileSync(path.join(dst, 'sw.js'), 'utf8');
  const m = sw.match(/const SHELL_HASH = '([^']+)';/);
  if (m && m[1] !== 'dev') {
    const oldHash = m[1];
    const newHash = `${oldHash}-${suffix}`;
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const abs = path.join(dir, name);
        if (statSync(abs).isDirectory()) { walk(abs); continue; }
        if (!/\.(js|html)$/.test(name)) continue;
        const text = readFileSync(abs, 'utf8');
        const next = text.split(`?v=${oldHash}'`).join(`?v=${newHash}'`).split(`?v=${oldHash}"`).join(`?v=${newHash}"`);
        if (next !== text) writeFileSync(abs, next);
      }
    };
    walk(path.join(dst, 'js'));
    const idx = path.join(dst, 'index.html');
    writeFileSync(idx, readFileSync(idx, 'utf8').split(`?v=${oldHash}"`).join(`?v=${newHash}"`));
    const swPath = path.join(dst, 'sw.js');
    writeFileSync(swPath, readFileSync(swPath, 'utf8').replace(`const SHELL_HASH = '${oldHash}';`, `const SHELL_HASH = '${newHash}';`));
  }
}
if (rest.includes('--no-catalogue')) {
  const reg = path.join(dst, 'models/registry.json');
  if (existsSync(reg)) rmSync(reg);
  rmSync(path.join(dst, 'models'), { recursive: true, force: true });
}
console.log(`[derive] ${src} -> ${dst}`);
