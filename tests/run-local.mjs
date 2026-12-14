// `npm test`: the whole local suite, no Actions needed.
//  1. Fake-engine flows (2, 4, 5, 7, 8 with fake packs, 9, 10, 11) plus the
//     dictation no-writes guard and the SW canary, in Chromium and WebKit,
//     against tests/serve.mjs with every provider mocked.
//  2. Real-engine check: real Bulgarian models, real WASM — downloaded via the
//     UI, then a cold OFFLINE launch must initialize the engine through
//     instantiateStreaming from the service worker cache (proving the .wasm
//     kept application/wasm through caching), in both browsers.
import { spawnSync } from 'node:child_process';

const run = (cmd, args, env = {}) => {
  console.log(`\n$ ${[cmd, ...args].join(' ')}  ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  return r.status === 0;
};

const profiles = process.env.LOCAL_PROFILES || 'chromium,webkit';
let ok = true;

ok = run('node', ['scripts/build-site.mjs', '--models', 'fake', '--out', '_site_fake']) && ok;
ok = run('node', ['scripts/derive-site.mjs', '_site_fake', '_site_fake_v2', '--version-suffix', 'v2']) && ok;
ok = run('node', ['scripts/derive-site.mjs', '_site_fake', '_site_fake_nocat', '--no-catalogue']) && ok;
ok = run('npx', ['playwright', 'test'], { ENGINE: 'fake', LANGS: 'bg,es', SITE_DIR: '_site_fake', LOCAL_PROFILES: profiles }) && ok;

if (process.env.SKIP_REAL !== '1') {
  ok = run('node', ['scripts/build-site.mjs', '--langs', 'bg', '--out', '_site_real']) && ok;
  // Flow 1 downloads through the UI, flow 2 translates offline (two
  // phrases are enough here), flow 8 is the cold offline launch: zero
  // network hits, so the WASM was instantiated from the service worker cache.
  ok = run('npx', ['playwright', 'test', 'tests/e2e/offline-flows.spec.mjs', 'tests/e2e/memory.spec.mjs', '-g', 'flow (1|2|8) |memory'],
    { ENGINE: 'real', LANGS: 'bg', SITE_DIR: '_site_real', LOCAL_PROFILES: profiles, PHRASE_IDS: 'greeting,question' }) && ok;
}

console.log(ok ? '\nLocal suite: PASS' : '\nLocal suite: FAIL');
process.exit(ok ? 0 : 1);
