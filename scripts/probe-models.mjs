// Reports, for every language in offline-languages.json and both
// directions, what each model source offers: variant, version, file sizes,
// and whether the model file is actually reachable. Writes probe-results.json
// and (on Actions) a summary table to $GITHUB_STEP_SUMMARY.
//
// Exit code 1 if Bulgarian lacks a reachable model in either direction from
// every source — the feature's reason for existing.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { probeDirection, orderCandidates, SOURCES } from './model-sources.mjs';

const { languages } = JSON.parse(readFileSync(new URL('../offline-languages.json', import.meta.url)));

async function reachable(url) {
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-15' } });
    await res.arrayBuffer().catch(() => {});
    return res.ok ? `ok ${res.status}` : `HTTP ${res.status}`;
  } catch (err) {
    return `error ${err.message}`;
  }
}

const results = {};
const rows = [];
for (const lang of languages) {
  for (const [src, tgt] of [[lang, 'en'], ['en', lang]]) {
    const pair = `${src}${tgt}`;
    const probe = await probeDirection(src, tgt);
    for (const source of SOURCES) {
      const r = probe[source];
      if (r.error) { rows.push([pair, source, 'ERROR', r.error, '', '']); console.log(pair, source, 'ERROR', r.error); continue; }
      if (!r.candidates.length) { rows.push([pair, source, '—', 'none', '', '']); console.log(pair, source, 'none'); continue; }
      for (const c of r.candidates) {
        const m = c.files.model;
        c.reach = await reachable(m.url);
        const mb = ((m.size || m.downloadSize || 0) / 1e6).toFixed(1);
        const parts = Object.keys(c.files).join('+');
        rows.push([pair, source, c.variant, c.version, `${mb} MB (${parts})`, c.reach]);
        console.log(pair, source, c.variant, c.version, `${mb}MB`, parts, c.reach, m.url);
      }
    }
    results[pair] = probe;
    const best = orderCandidates(probe).find((c) => c.reach && c.reach.startsWith('ok'));
    console.log(`=> ${pair} best: ${best ? `${best.source} ${best.variant} ${best.version}` : 'NONE'}`);
  }
}

writeFileSync('probe-results.json', JSON.stringify(results, null, 1));
const table = ['| pair | source | variant | version | model size (files) | reachable |', '|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Model source probe\n\n${table}\n`);

const ok = (pair) => orderCandidates(results[pair]).some((c) => c.reach && c.reach.startsWith('ok'));
if (!ok('bgen') || !ok('enbg')) {
  console.error('No reachable Bulgarian model in at least one direction — stopping.');
  process.exit(1);
}
