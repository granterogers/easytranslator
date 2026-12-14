// Where the offline translation models come from. Shared by
// scripts/probe-models.mjs (reports what each source has) and
// scripts/build-site.mjs (downloads, verifies and lays out the files).
//
// Only small Marian "student" models of the Bergamot / Firefox Translations
// family are ever considered — the format @browsermt/bergamot-translator
// 0.4.9 loads. Nothing here ever looks at any other model family, and any
// model file over MAX_MODEL_BYTES is rejected outright (it would not fit a
// phone's memory budget).
//
// Every candidate describes its files with the sha256 of the FINAL bytes
// we would serve when the source publishes it (`sha256`), and/or a hash of
// the bytes as transferred (`downloadSha256`, e.g. the .gz blob in git-lfs).
// The build recomputes the final hash itself either way.

export const MAX_MODEL_BYTES = 60 * 1024 * 1024;

const S3_INDEX = 'https://bergamot.s3.amazonaws.com/models/index.json';
const RS_ROOT = 'https://firefox.settings.services.mozilla.com/v1/';
const RS_RECORDS = `${RS_ROOT}buckets/main/collections/translations-models/records`;
const LFS_RAW = 'https://raw.githubusercontent.com/mozilla/firefox-translations-models/main/models';
const LFS_MEDIA = 'https://media.githubusercontent.com/media/mozilla/firefox-translations-models/main/models';
const HF_REPO = 'midudev/firefox-translations';

// Order chosen from the probe workflow's evidence (Actions run 49242679709):
// Hugging Face answered for all 20 directions (base-memory for 7 languages,
// tiny for el/tr/hi); bergamot.s3 and Remote Settings v1 only have tiny;
// git-lfs media downloads return 404 even from Actions. HF is a community
// mirror, so its model files are only accepted when their sha256 matches a
// hash Mozilla itself publishes (see mozillaModelHashes()).
export const SOURCES = ['hf', 's3', 'remote-settings', 'git-lfs'];

export function variantForModelSize(bytes) {
  if (!bytes) return 'unknown';
  if (bytes < 22e6) return 'tiny';
  if (bytes < 36e6) return 'base-memory';
  return 'base';
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function getText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

const memo = new Map();
function once(key, fn) {
  if (!memo.has(key)) memo.set(key, fn().catch((err) => { memo.delete(key); throw err; }));
  return memo.get(key);
}

// ---- 1. bergamot.s3 (0.4.9's own default registry) ----
async function s3Candidates(src, tgt) {
  const index = await once('s3', () => getJson(S3_INDEX));
  const entry = index[`${src}${tgt}`];
  if (!entry) return [];
  const files = {};
  for (const [part, f] of Object.entries(entry)) {
    if (part === 'config' || !f || !f.name) continue;
    files[part] = { url: f.name, size: f.size, sha256: f.expectedSha256Hash, gz: false, name: f.name.split('/').pop() };
  }
  return [{
    source: 's3', variant: variantForModelSize(files.model && files.model.size), version: '0.4.9-registry',
    config: entry.config || null, files,
  }];
}

// ---- 2. Firefox Remote Settings, records with version major 1 ----
function versionKey(v) {
  const m = /^(\d+)\.(\d+)(?:a(\d+))?$/.exec(v || '');
  if (!m) return [-1, -1, -1];
  // A stable release sorts above any alpha of the same number.
  return [Number(m[1]), Number(m[2]), m[3] === undefined ? Infinity : Number(m[3])];
}
function cmpVersion(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return 0;
}

async function rsCandidates(src, tgt) {
  const [root, records] = await once('rs', () => Promise.all([getJson(RS_ROOT), getJson(RS_RECORDS)]));
  const base = root.capabilities && root.capabilities.attachments && root.capabilities.attachments.base_url;
  if (!base) throw new Error('Remote Settings: no attachments base_url');
  const mine = records.data.filter((r) => r.fromLang === src && r.toLang === tgt && /^1\./.test(r.version || ''));
  if (!mine.length) return [];
  const versions = [...new Set(mine.map((r) => r.version))].sort(cmpVersion).reverse();
  const out = [];
  for (const version of versions) {
    const rs = mine.filter((r) => r.version === version);
    const files = {};
    for (const r of rs) {
      const part = r.fileType === 'qualityModel' ? null : r.fileType; // model | lex | vocab | srcvocab | trgvocab
      if (!part) continue;
      files[part] = {
        url: base + r.attachment.location, size: r.attachment.size, sha256: r.attachment.hash,
        gz: /\.gz$/.test(r.attachment.filename), name: r.attachment.filename.replace(/\.gz$/, ''),
        channelFilter: r.filter_expression || '',
      };
    }
    out.push({ source: 'remote-settings', variant: variantForModelSize(files.model && files.model.size), version, files });
  }
  return out;
}

// ---- 3. git-lfs: mozilla/firefox-translations-models ----
function parseLfsPointer(text) {
  const oid = /oid sha256:([0-9a-f]{64})/.exec(text);
  const size = /size (\d+)/.exec(text);
  return oid && size ? { oid: oid[1], size: Number(size[1]) } : null;
}

async function lfsCandidates(src, tgt) {
  const pair = `${src}${tgt}`;
  const out = [];
  for (const variant of ['base-memory', 'tiny']) {
    let meta;
    try { meta = JSON.parse(await getText(`${LFS_RAW}/${variant}/${pair}/metadata.json`)); } catch { continue; }
    const names = {
      model: `model.${pair}.intgemm.alphas.bin`,
      lex: `lex.50.50.${pair}.s2t.bin`,
      vocab: `vocab.${pair}.spm`,
    };
    const files = {};
    let ok = true;
    for (const [part, name] of Object.entries(names)) {
      let pointer = null;
      try { pointer = parseLfsPointer(await getText(`${LFS_RAW}/${variant}/${pair}/${name}.gz`)); } catch { /* missing */ }
      if (!pointer) {
        if (part === 'vocab') {
          // Separate source/target vocabularies (some CJK pairs).
          const s = await getText(`${LFS_RAW}/${variant}/${pair}/srcvocab.${pair}.spm.gz`).then(parseLfsPointer).catch(() => null);
          const t = await getText(`${LFS_RAW}/${variant}/${pair}/trgvocab.${pair}.spm.gz`).then(parseLfsPointer).catch(() => null);
          if (s && t) {
            files.srcvocab = { url: `${LFS_MEDIA}/${variant}/${pair}/srcvocab.${pair}.spm.gz`, downloadSize: s.size, downloadSha256: s.oid, gz: true, name: `srcvocab.${pair}.spm` };
            files.trgvocab = { url: `${LFS_MEDIA}/${variant}/${pair}/trgvocab.${pair}.spm.gz`, downloadSize: t.size, downloadSha256: t.oid, gz: true, name: `trgvocab.${pair}.spm` };
            continue;
          }
        }
        ok = false;
        break;
      }
      files[part] = { url: `${LFS_MEDIA}/${variant}/${pair}/${name}.gz`, downloadSize: pointer.size, downloadSha256: pointer.oid, gz: true, name };
    }
    if (!ok) continue;
    if (meta.hash) files.model.sha256 = meta.hash;
    if (meta.byteSize) files.model.size = meta.byteSize;
    out.push({
      source: 'git-lfs', variant: meta.architecture || variant, version: variant,
      flores: meta.flores || null, files,
    });
  }
  return out;
}

// ---- 4. Hugging Face: midudev/firefox-translations ----
async function hfCandidates(src, tgt) {
  let tree;
  try { tree = await getJson(`https://huggingface.co/api/models/${HF_REPO}/tree/main/${src}-${tgt}`); } catch { return []; }
  if (!Array.isArray(tree)) return [];
  const files = {};
  for (const item of tree) {
    const name = item.path.split('/').pop();
    const part = name.startsWith('model.') ? 'model'
      : name.startsWith('lex.') ? 'lex'
        : name.startsWith('srcvocab.') ? 'srcvocab'
          : name.startsWith('trgvocab.') ? 'trgvocab'
            : name.startsWith('vocab.') ? 'vocab' : null;
    if (!part) continue;
    const gz = name.endsWith('.gz');
    files[part] = {
      url: `https://huggingface.co/${HF_REPO}/resolve/main/${item.path}`,
      gz, name: name.replace(/\.gz$/, ''),
      ...(gz ? { downloadSize: item.size, downloadSha256: item.lfs && item.lfs.oid }
        : { size: item.size, sha256: item.lfs && item.lfs.oid }),
    };
  }
  if (!files.model || !files.lex || !(files.vocab || (files.srcvocab && files.trgvocab))) return [];
  return [{ source: 'hf', variant: variantForModelSize(files.model.size || files.model.downloadSize * 1.3), version: 'main', files }];
}

// Every model sha256 Mozilla publishes for this direction (git-lfs
// metadata.json for each variant, and every Remote Settings record).
export async function mozillaModelHashes(src, tgt) {
  const pair = `${src}${tgt}`;
  const hashes = new Set();
  for (const variant of ['base-memory', 'tiny', 'base']) {
    try {
      const meta = JSON.parse(await getText(`${LFS_RAW}/${variant}/${pair}/metadata.json`));
      if (meta.hash) hashes.add(meta.hash);
    } catch { /* not published for this variant */ }
  }
  try {
    const [, records] = await once('rs', () => Promise.all([getJson(RS_ROOT), getJson(RS_RECORDS)]));
    for (const r of records.data) {
      if (r.fromLang === src && r.toLang === tgt && r.fileType === 'model' && r.attachment) hashes.add(r.attachment.hash);
    }
  } catch { /* Remote Settings unreachable */ }
  return hashes;
}

const BY_SOURCE = { 's3': s3Candidates, 'remote-settings': rsCandidates, 'git-lfs': lfsCandidates, 'hf': hfCandidates };

// Everything every source offers for one direction, with per-source errors
// reported rather than thrown (a dead source must not hide the others).
export async function probeDirection(src, tgt) {
  const results = {};
  for (const source of SOURCES) {
    try {
      results[source] = { candidates: await BY_SOURCE[source](src, tgt) };
    } catch (err) {
      results[source] = { error: err.message, candidates: [] };
    }
  }
  return results;
}

// Build order: base-memory first (better quality, still small), then tiny.
// Within a variant, the order of `sourceOrder`.
export function orderCandidates(probe, sourceOrder = SOURCES) {
  const all = [];
  for (const source of sourceOrder) for (const c of (probe[source] && probe[source].candidates) || []) all.push(c);
  const rank = { 'base-memory': 0, 'tiny': 1 };
  return all
    .filter((c) => c.variant in rank)
    .filter((c) => !c.files.model.size || c.files.model.size <= MAX_MODEL_BYTES)
    .sort((a, b) => (rank[a.variant] - rank[b.variant]) || (sourceOrder.indexOf(a.source) - sourceOrder.indexOf(b.source)));
}
