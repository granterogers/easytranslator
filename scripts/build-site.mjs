// Assembles the deployable site in _site/:
//   - the app itself (index.html, css/, js/, icons/, manifest, sw.js)
//   - vendor/bergamot/ copied verbatim from node_modules (never modified)
//   - models/v1/<pair>/<hash>/<file> for every language in
//     offline-languages.json, both directions, plus models/registry.json
//
//   node scripts/build-site.mjs [--out _site] [--langs bg,es] [--models real|fake|none]
//                               [--cache .cache/models] [--max-mb 900]
//                               [--version-suffix x]   (tests: fake a newer deploy)
//
// --models fake writes small deterministic stand-in files (for the
// fake-engine test flows, which never run real inference); `none` ships no
// catalogue at all (offline translation simply unavailable, like a 404).
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { probeDirection, orderCandidates, mozillaModelHashes, SOURCES, MAX_MODEL_BYTES } from './model-sources.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const OUT = path.resolve(ROOT, args.out || '_site');
const MODE = args.models || 'real';
const CACHE = path.resolve(ROOT, args.cache || '.cache/models');
const MAX_SITE_BYTES = Number(args['max-mb'] || 900) * 1e6;
const SOURCE_ORDER = (args['source-order'] || process.env.MODEL_SOURCE_ORDER || SOURCES.join(',')).split(',');
const allLangs = JSON.parse(readFileSync(path.join(ROOT, 'offline-languages.json'))).languages;
const LANGS = args.langs ? args.langs.split(',') : allLangs;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const log = (...a) => console.log('[build]', ...a);

// ---------- app + vendor ----------
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const f of ['index.html', 'manifest.webmanifest', 'sw.js']) cpSync(path.join(ROOT, f), path.join(OUT, f));
for (const d of ['css', 'js', 'icons']) cpSync(path.join(ROOT, d), path.join(OUT, d), { recursive: true });

const ENGINE = path.join(ROOT, 'node_modules/@browsermt/bergamot-translator');
const enginePkg = JSON.parse(readFileSync(path.join(ENGINE, 'package.json')));
if (enginePkg.version !== '0.4.9') throw new Error(`Expected bergamot-translator 0.4.9, found ${enginePkg.version}`);
mkdirSync(path.join(OUT, 'vendor/bergamot/worker'), { recursive: true });
cpSync(path.join(ENGINE, 'translator.js'), path.join(OUT, 'vendor/bergamot/translator.js'));
for (const f of ['translator-worker.js', 'bergamot-translator-worker.js', 'bergamot-translator-worker.wasm']) {
  cpSync(path.join(ENGINE, 'worker', f), path.join(OUT, 'vendor/bergamot/worker', f));
}
cpSync(path.join(ENGINE, 'package.json'), path.join(OUT, 'vendor/bergamot/package.json'));

if (args['version-suffix']) {
  // Test-only: produce a "newer deploy" with a bumped APP_VERSION in both places.
  for (const f of ['js/version.js', 'sw.js']) {
    const p = path.join(OUT, f);
    writeFileSync(p, readFileSync(p, 'utf8').replace(/APP_VERSION = '([^']+)'/, `APP_VERSION = '$1-${args['version-suffix']}'`));
  }
}

// The app's fingerprint, stamped into sw.js. The worker serves the app from
// its saved copy (instant launch), so a deploy is noticed only when sw.js
// itself changes; with the fingerprint in it, any change to the app's
// files does that, even one that forgot the version bump. It's also part
// of the cache name, so a changed app never lands in the old one's cache.
{
  const files = [];
  const walk = (rel) => {
    const abs = path.join(OUT, rel);
    if (statSync(abs).isDirectory()) { for (const f of readdirSync(abs).sort()) walk(path.join(rel, f)); return; }
    files.push(rel);
  };
  for (const f of ['index.html', 'manifest.webmanifest', 'css', 'js', 'icons']) walk(f);
  const h = createHash('sha256');
  for (const rel of files) h.update(rel).update('\0').update(readFileSync(path.join(OUT, rel))).update('\0');
  const shellHash = h.digest('hex').slice(0, 12);
  const swPath = path.join(OUT, 'sw.js');
  const sw = readFileSync(swPath, 'utf8');
  if (!sw.includes("const SHELL_HASH = 'dev';")) throw new Error('sw.js: SHELL_HASH placeholder not found');
  writeFileSync(swPath, sw.replace("const SHELL_HASH = 'dev';", `const SHELL_HASH = '${shellHash}';`));
  log(`app fingerprint ${shellHash} (${files.length} files)`);

  // Every module gets the fingerprint in its URL (main.js?v=…, and each
  // relative import inside the modules). WebKit keeps scripts in a memory
  // cache keyed by URL and, on the reload onto a new version, ran the OLD
  // ones from there without asking the service worker (found in v3.1.3);
  // a new URL per version can't be confused with the old one. sw.js looks
  // app files up with ignoreSearch, so the saved copy still matches.
  const versioned = (text) => text.replace(/(\bfrom\s*|\bimport\(\s*)'(\.{1,2}\/[^'?]+\.js)'/g, `$1'$2?v=${shellHash}'`);
  let rewritten = 0;
  for (const rel of files.filter((f) => f.endsWith('.js'))) {
    const abs = path.join(OUT, rel);
    const before = readFileSync(abs, 'utf8');
    const after = versioned(before);
    if (after !== before) { writeFileSync(abs, after); rewritten += 1; }
  }
  const indexPath = path.join(OUT, 'index.html');
  const html = readFileSync(indexPath, 'utf8');
  if (!html.includes('<script type="module" src="js/main.js"></script>')) throw new Error('index.html: main.js script tag not found');
  writeFileSync(indexPath, html.replace('<script type="module" src="js/main.js"></script>', `<script type="module" src="js/main.js?v=${shellHash}"></script>`));
  log(`versioned module URLs in ${rewritten} files + index.html`);
}

// ---------- models ----------
async function fetchBuffer(url) {
  mkdirSync(CACHE, { recursive: true });
  const cached = path.join(CACHE, sha256(url));
  if (existsSync(cached)) return readFileSync(cached);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(cached, buf);
      return buf;
    } catch (err) {
      if (attempt === 3) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

// Downloads one candidate's files, verifies every hash the source gives us,
// gunzips where needed, and returns final bytes + the hash of exactly those
// bytes (what the app's integrity check will see).
async function materialize(candidate) {
  const out = {};
  for (const [part, f] of Object.entries(candidate.files)) {
    let buf = await fetchBuffer(f.url);
    if (f.downloadSha256 && sha256(buf) !== f.downloadSha256) throw new Error(`${part}: download hash mismatch`);
    if (f.gz || (buf[0] === 0x1f && buf[1] === 0x8b)) buf = gunzipSync(buf);
    const finalHash = sha256(buf);
    if (f.sha256 && finalHash !== f.sha256) throw new Error(`${part}: content hash mismatch (${finalHash} != ${f.sha256})`);
    if (part === 'model' && buf.length > MAX_MODEL_BYTES) throw new Error(`model is ${buf.length} bytes, over the 60 MB limit`);
    out[part] = { name: f.name, bytes: buf, sha256: finalHash };
  }
  return out;
}

async function pickDirection(src, tgt, allowedVariants) {
  const probe = await probeDirection(src, tgt);
  const candidates = orderCandidates(probe, SOURCE_ORDER).filter((c) => allowedVariants.includes(c.variant));
  const failures = [];
  const official = await mozillaModelHashes(src, tgt);
  for (const c of candidates) {
    try {
      const files = await materialize(c);
      // Provenance: a mirror's model must be byte-identical to one Mozilla
      // published. (s3 / Remote Settings / git-lfs are Mozilla's own.)
      if (c.source === 'hf' && !official.has(files.model.sha256)) {
        throw new Error(`model hash ${files.model.sha256.slice(0, 12)} matches no Mozilla-published model`);
      }
      log(`${src}${tgt}: ${c.source} ${c.variant} ${c.version} OK`);
      return { candidate: c, files };
    } catch (err) {
      failures.push(`${c.source}/${c.variant}/${c.version}: ${err.message}`);
      log(`${src}${tgt}: ${c.source} ${c.variant} ${c.version} FAILED — ${err.message}`);
    }
  }
  throw new Error(`No usable model for ${src}->${tgt}. Tried: ${failures.join(' | ') || 'nothing available'}`);
}

function fakeDirection(src, tgt) {
  const mk = (part, size) => {
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + src.charCodeAt(0) * 7 + tgt.charCodeAt(1) + part.length) & 0xff;
    return { name: `${part}.${src}${tgt}.fake`, bytes, sha256: sha256(bytes) };
  };
  return { candidate: { source: 'fake', variant: 'fake', version: 'fake' }, files: { model: mk('model', 300_000), lex: mk('lex', 60_000), vocab: mk('vocab', 20_000) } };
}

const registry = {};
const languagesMeta = {};
const picked = {};

async function buildLanguage(lang, allowedVariants) {
  const dirs = {};
  for (const [src, tgt] of [[lang, 'en'], ['en', lang]]) {
    dirs[`${src}${tgt}`] = MODE === 'fake' ? fakeDirection(src, tgt) : await pickDirection(src, tgt, allowedVariants);
  }
  picked[lang] = dirs;
}

function totalModelBytes() {
  let total = 0;
  for (const dirs of Object.values(picked)) for (const d of Object.values(dirs)) for (const f of Object.values(d.files)) total += f.bytes.length;
  return total;
}

function dirSize(p) {
  let total = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) total += e.isDirectory() ? dirSize(path.join(p, e.name)) : statSync(path.join(p, e.name)).size;
  return total;
}

if (MODE !== 'none') {
  for (const lang of LANGS) {
    try {
      await buildLanguage(lang, ['base-memory', 'tiny']);
    } catch (err) {
      // One language failing must not sink the others — it simply isn't
      // offered offline. Bulgarian is the exception: it's the reason this
      // feature exists, so its absence fails the build loudly.
      if (lang === 'bg') throw err;
      log(`SKIPPING ${lang}: ${err.message}`);
    }
  }

  // Keep the whole site under the Pages budget: switch the largest
  // base-memory languages to tiny first.
  const appBytes = dirSize(OUT);
  while (appBytes + totalModelBytes() > MAX_SITE_BYTES) {
    const sizeOf = (l) => Object.values(picked[l]).reduce((s, d) => s + Object.values(d.files).reduce((a, f) => a + f.bytes.length, 0), 0);
    const candidates = Object.keys(picked).filter((l) => Object.values(picked[l]).some((d) => d.candidate.variant === 'base-memory'));
    if (!candidates.length) throw new Error(`Site would be ${(appBytes + totalModelBytes()) / 1e6} MB even with tiny models everywhere`);
    const largest = candidates.sort((a, b) => sizeOf(b) - sizeOf(a))[0];
    log(`Site over ${MAX_SITE_BYTES / 1e6} MB — switching ${largest} to tiny`);
    await buildLanguage(largest, ['tiny']);
  }

  for (const [lang, dirs] of Object.entries(picked)) {
    let bytes = 0;
    const hashes = [];
    const variants = new Set();
    const sources = new Set();
    for (const [pair, { candidate, files }] of Object.entries(dirs)) {
      const dirHash = sha256(Object.values(files).map((f) => f.sha256).join('')).slice(0, 12);
      const rel = `models/v1/${pair}/${dirHash}`;
      mkdirSync(path.join(OUT, rel), { recursive: true });
      const entry = {};
      for (const [part, f] of Object.entries(files)) {
        writeFileSync(path.join(OUT, rel, f.name), f.bytes);
        entry[part] = { name: `${rel}/${f.name}`, size: f.bytes.length, expectedSha256Hash: f.sha256 };
        bytes += f.bytes.length;
        hashes.push(f.sha256);
      }
      if (candidate.config) entry.config = candidate.config;
      registry[pair] = entry;
      variants.add(candidate.variant);
      sources.add(`${candidate.source}:${candidate.version}`);
    }
    languagesMeta[lang] = {
      bytes,
      variant: [...variants].join('+'),
      modelVersion: sha256(hashes.join('')).slice(0, 12),
      pairs: Object.keys(dirs),
      source: [...sources].join(', '),
    };
  }

  mkdirSync(path.join(OUT, 'models'), { recursive: true });
  // 0.4.9 registry format (pair keys -> {model, lex, vocab|srcvocab+trgvocab})
  // plus our own per-language metadata under "$languages". This file is
  // only ever read by the app's download UI — the engine itself is only
  // ever handed an installed-only registry built on the device.
  writeFileSync(path.join(OUT, 'models/registry.json'), JSON.stringify({ ...registry, $languages: languagesMeta, $engine: '0.4.9' }, null, 1));
}

const siteBytes = dirSize(OUT);
log(`Site size: ${(siteBytes / 1e6).toFixed(1)} MB`);
for (const [lang, m] of Object.entries(languagesMeta)) log(`  ${lang}: ${m.variant} ${(m.bytes / 1e6).toFixed(1)} MB from ${m.source} (modelVersion ${m.modelVersion})`);
if (siteBytes > MAX_SITE_BYTES) throw new Error(`_site is ${(siteBytes / 1e6).toFixed(1)} MB, over the ${MAX_SITE_BYTES / 1e6} MB limit`);
writeFileSync(`${OUT}.report.json`, JSON.stringify({ siteBytes, languages: languagesMeta }, null, 1));
