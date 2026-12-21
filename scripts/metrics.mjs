// Speed / memory / accuracy numbers from the e2e lab.
//
//   node scripts/metrics.mjs summary   <dir...>   markdown table (to $GITHUB_STEP_SUMMARY when set)
//   node scripts/metrics.mjs check     <dir...>   fail if tests/thresholds.json exists and any number is out of bounds
//   node scripts/metrics.mjs calibrate <dir...>   write tests/thresholds.json from green runs
//                                                 (give it the metrics of TWO or more runs: one
//                                                 run's max understates runner-to-runner noise)
//
// Inputs are the JSON files tests write to test-results/metrics/
// (flows-*, memory-*, accuracy-*). Only real-engine runs count: fake-engine
// timings say nothing about the device.
//
// Calibration rule (from the brief): time and memory = observed × 1.3,
// chrF = observed − 8, never looser than the ceilings below. The first green
// run is report-only (no thresholds file yet); commit the calibrated file.
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const THRESHOLDS = path.join(ROOT, 'tests/thresholds.json');
export const CEILINGS = { coldMs: 6000, warmP95Ms: 400, keystrokeP95Ms: 600, pivotP95Ms: 800, firstLoadMB: 350, pivotMB: 500 };

const [cmd, ...dirs] = process.argv.slice(2);

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : (p.endsWith('.json') ? [p] : []);
  });
}

function load(dirsIn) {
  const rows = new Map(); // `${profile}|${lang}` -> merged numbers
  const row = (profile, lang) => {
    const k = `${profile}|${lang}`;
    if (!rows.has(k)) rows.set(k, { profile, lang });
    return rows.get(k);
  };
  for (const f of dirsIn.flatMap(walk)) {
    const base = path.basename(f);
    let j;
    try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { continue; }
    if (base.startsWith('flows-')) {
      if (j.engine !== 'real') continue;
      const r = row(j.profile, j.lang);
      const colds = (j.cold || []).concat((j.timings || []).filter((t) => t.kind === 'cold').map((t) => t.ms));
      if (colds.length) r.coldMs = Math.round(Math.max(...colds));
      if (j.warmP95 != null) r.warmP95Ms = Math.round(j.warmP95);
      if (j.keystrokeP95 != null) r.keystrokeP95Ms = Math.round(j.keystrokeP95);
      if (j.pivotP95 != null) r.pivotP95Ms = Math.round(j.pivotP95);
    } else if (base.startsWith('memory-')) {
      const r = row(j.profile, j.lang);
      r.firstLoadMB = j.firstLoadMB;
      r.afterSwitchesMB = j.afterSwitchesMB;
      if (j.pivotMB != null) r.pivotMB = j.pivotMB;
      if (j.engineFirstMB != null) r.engineFirstMB = j.engineFirstMB;
      if (j.enginePivotMB != null) r.enginePivotMB = j.enginePivotMB;
    } else if (base.startsWith('accuracy-')) {
      const r = row(j.profile, j.lang);
      if (j.roundTripChrF != null) r.roundTripChrF = j.roundTripChrF;
      if (j.googleChrF != null) r.googleChrF = j.googleChrF;
    }
  }
  return [...rows.values()].sort((a, b) => `${a.profile}${a.lang}`.localeCompare(`${b.profile}${b.lang}`));
}

const COLS = [
  ['profile', 'Profile'], ['lang', 'Lang'], ['coldMs', 'Cold ms'], ['warmP95Ms', 'Warm p95 ms'],
  ['keystrokeP95Ms', 'Typing p95 ms'], ['pivotP95Ms', 'Pivot p95 ms'], ['firstLoadMB', 'Mem first MB'],
  ['afterSwitchesMB', 'Mem after 5 switches MB'], ['pivotMB', 'Mem pivot MB'],
  ['engineFirstMB', 'Engine +MB'], ['enginePivotMB', 'Engine pivot +MB'],
  ['roundTripChrF', 'chrF round-trip'], ['googleChrF', 'chrF vs Google'],
];

function table(rows) {
  if (!rows.length) return '_No real-engine metrics in this run._\n';
  const head = `| ${COLS.map((c) => c[1]).join(' | ')} |\n|${COLS.map(() => '---').join('|')}|\n`;
  return head + rows.map((r) => `| ${COLS.map(([k]) => (r[k] ?? '–')).join(' | ')} |`).join('\n') + '\n';
}

function out(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(text);
}

const rows = load(dirs.length ? dirs : ['test-results/metrics']);

if (cmd === 'summary') {
  out(`### Offline lab metrics${process.env.PROFILE ? ` — ${process.env.PROFILE}` : ''}\n\n${table(rows)}`);
} else if (cmd === 'check') {
  if (!existsSync(THRESHOLDS)) {
    out('_tests/thresholds.json not committed yet: report-only run._\n');
    process.exit(0);
  }
  const t = JSON.parse(readFileSync(THRESHOLDS, 'utf8'));
  const problems = [];
  for (const r of rows) {
    const lim = (t.profiles || {})[r.profile] || {};
    for (const k of Object.keys(CEILINGS)) {
      if (r[k] != null && lim[k] != null && r[k] > lim[k]) problems.push(`${r.profile}/${r.lang}: ${k} ${r[k]} > ${lim[k]}`);
    }
    const minChrF = (t.roundTripChrF || {})[r.lang];
    if (r.roundTripChrF != null && minChrF != null && r.roundTripChrF < minChrF) problems.push(`${r.profile}/${r.lang}: round-trip chrF ${r.roundTripChrF} < ${minChrF}`);
  }
  if ((t.unmetCeilings || []).length) {
    out(`#### Unmet ceilings (accepted, see CLAUDE.md "Memory")\n\n${t.unmetCeilings.map((u) => `- ${u.profile}/${u.lang}: ${u.metric} observed ${u.observed} > ceiling ${u.ceiling}`).join('\n')}\n`);
  }
  if (problems.length) {
    out(`#### Threshold failures\n\n${problems.map((p) => `- ${p}`).join('\n')}\n`);
    process.exit(1);
  }
  out('_All numbers within tests/thresholds.json._\n');
} else if (cmd === 'calibrate') {
  const profiles = {};
  const chrf = {};
  const unmet = [];
  for (const r of rows) {
    const p = (profiles[r.profile] ||= {});
    for (const [k, ceiling] of Object.entries(CEILINGS)) {
      if (r[k] == null) continue;
      if (r[k] > ceiling) {
        // Already over the brief's ceiling on a run whose tests all passed:
        // capping would make the gate flip on noise forever, dropping it
        // silently would loosen it. Record it (for the whole profile) so
        // `check` reports it on every run until someone decides.
        unmet.push({ profile: r.profile, lang: r.lang, metric: k, observed: r[k], ceiling });
        p[k] = 'unmet';
        continue;
      }
      if (p[k] === 'unmet') continue;
      const v = Math.min(ceiling, Math.ceil(r[k] * 1.3));
      p[k] = Math.max(p[k] || 0, v);
    }
    if (r.roundTripChrF != null) chrf[r.lang] = Math.min(chrf[r.lang] ?? Infinity, Math.floor((r.roundTripChrF - 8) * 10) / 10);
  }
  for (const p of Object.values(profiles)) for (const k of Object.keys(p)) if (p[k] === 'unmet') delete p[k];
  // Limits the owner set by hand (`manualOverrides`) survive recalibration:
  // a limit is never calibrated below one of them.
  let manualOverrides = null;
  if (existsSync(THRESHOLDS)) {
    try { manualOverrides = JSON.parse(readFileSync(THRESHOLDS, 'utf8')).manualOverrides || null; } catch { /* none */ }
  }
  for (const [profile, limits] of Object.entries((manualOverrides && manualOverrides.profiles) || {})) {
    const p = (profiles[profile] ||= {});
    for (const [k, v] of Object.entries(limits)) p[k] = Math.max(p[k] || 0, v);
  }
  const doc = {
    comment: 'Calibrated by scripts/metrics.mjs calibrate from a green Actions run: time/memory = observed x 1.3, chrF = observed - 8, capped at the ceilings. Re-run calibrate (see CLAUDE.md) instead of editing by hand.',
    calibratedFrom: process.env.CALIBRATED_FROM || null,
    ceilings: CEILINGS,
    profiles,
    roundTripChrF: chrf,
    unmetCeilings: unmet,
    ...(manualOverrides ? { manualOverrides } : {}),
  };
  writeFileSync(process.env.THRESHOLDS_OUT || THRESHOLDS, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(JSON.stringify(doc, null, 2));
} else {
  console.error('usage: metrics.mjs summary|check|calibrate <dir...>');
  process.exit(2);
}
