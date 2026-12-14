// Test-only: derive a variant of an already-built site without rebuilding
// or re-downloading models (a plain copy — cheap next to a rebuild).
//   node scripts/derive-site.mjs <src> <dst> --version-suffix v2   (a "newer deploy")
//   node scripts/derive-site.mjs <src> <dst> --no-catalogue        (registry.json -> 404)
import { cpSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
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
}
if (rest.includes('--no-catalogue')) {
  const reg = path.join(dst, 'models/registry.json');
  if (existsSync(reg)) rmSync(reg);
  rmSync(path.join(dst, 'models'), { recursive: true, force: true });
}
console.log(`[derive] ${src} -> ${dst}`);
