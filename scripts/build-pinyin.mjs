// Regenerates js/data/pinyin.json — the on-device fallback for Chinese
// romanization (js/transliterate.js), used only when no online provider
// supplied pinyin. One reading per character (Unihan kMandarin's first,
// "most customary" value) for the CJK Unified Ideographs block, which is
// what modern Simplified and Traditional text uses. Per-character, so it
// can't resolve characters with several readings by context the way
// Google's pinyin does; it's a reading aid, not a dictionary.
//
// Usage (the file is committed; rerun only to refresh it):
//   curl -LO https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip
//   unzip Unihan.zip Unihan_Readings.txt
//   node scripts/build-pinyin.mjs Unihan_Readings.txt
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const src = process.argv[2];
if (!src) { console.error('usage: node scripts/build-pinyin.mjs Unihan_Readings.txt'); process.exit(1); }
const FIRST = 0x4e00;
const LAST = 0x9fff;
const readings = new Array(LAST - FIRST + 1).fill('');
let date = '';
for (const line of readFileSync(src, 'utf8').split('\n')) {
  if (line.startsWith('# Date:')) date = line.slice(8).trim();
  const m = /^U\+([0-9A-F]+)\tkMandarin\t(\S+)/.exec(line);
  if (!m) continue;
  const cp = parseInt(m[1], 16);
  if (cp >= FIRST && cp <= LAST) readings[cp - FIRST] = m[2];
}
const out = {
  source: `Unicode Unihan database (kMandarin), ${date}. Unicode License v3: https://www.unicode.org/license.txt`,
  base: FIRST,
  readings: readings.join(','),
};
const dest = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../js/data/pinyin.json');
writeFileSync(dest, JSON.stringify(out));
console.log(`${readings.filter(Boolean).length} characters → ${dest} (${Math.round(JSON.stringify(out).length / 1024)} KB)`);
