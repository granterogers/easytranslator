// Romanization for languages whose target script isn't the Latin alphabet
// — shown as a second line under the native-script result (see
// js/main.js), never replacing it, so the reader gets both the real
// translation and a way to read it aloud without knowing the script.
// Pure character substitution, no network or external dependency — safe
// to apply to every result in these languages, and fully deterministic
// (same input always romanizes the same way).
//
// makeTransliterator() does the actual per-character substitution, with
// case preserved from the source character. `digraphs` (checked longest
// match first, before falling back to single characters) exist only for
// Greek, where a handful of two-letter combinations represent a single
// sound that isn't the sum of its parts (e.g. μπ sounds like "b", not
// "mp").
function makeTransliterator(map, digraphs = []) {
  const sortedDigraphs = [...digraphs].sort((a, b) => b[0].length - a[0].length);

  return function transliterate(text) {
    if (!text) return text;
    const lower = text.toLowerCase();
    let out = '';
    let i = 0;
    while (i < text.length) {
      let matched = false;
      for (const [seq, replacement] of sortedDigraphs) {
        if (lower.startsWith(seq, i)) {
          const original = text.slice(i, i + seq.length);
          const isUpper = original[0] !== original[0].toLowerCase();
          out += isUpper ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
          i += seq.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      const ch = text[i];
      const chLower = ch.toLowerCase();
      const mapped = map[chLower];
      if (mapped === undefined) {
        out += ch;
      } else {
        out += ch !== chLower ? mapped[0].toUpperCase() + mapped.slice(1) : mapped;
      }
      i += 1;
    }
    return out;
  };
}

// Bulgarian: the official government "Streamlined System" (what Bulgaria
// itself uses on road signs and in passports since 2006).
const BG_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
  ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sht', ъ: 'a', ь: 'y', ю: 'yu', я: 'ya',
};
export const transliterateBulgarian = makeTransliterator(BG_MAP);

// Russian: a common simplified phonetic scheme (close to BGN/PCGN). Hard
// and soft signs (ъ, ь) have no sound of their own, so they're dropped
// rather than mapped to a letter.
const RU_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya',
};
export const transliterateRussian = makeTransliterator(RU_MAP);

// Greek: a common phonetic scheme. The digraphs below aren't optional
// flourish — μπ/ντ/γκ/τσ/τζ/αυ/ευ each represent one sound that a plain
// per-letter map would render wrong (e.g. "μπάλα" letter-by-letter would
// come out "mpála" instead of the actual "bála").
const EL_MAP = {
  α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i', κ: 'k',
  λ: 'l', μ: 'm', ν: 'n', ξ: 'x', ο: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's', τ: 't',
  υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o',
  ά: 'a', έ: 'e', ή: 'i', ί: 'i', ό: 'o', ύ: 'y', ώ: 'o', ΐ: 'i', ΰ: 'y',
};
const EL_DIGRAPHS = [
  ['μπ', 'b'], ['ντ', 'd'], ['γκ', 'g'], ['τσ', 'ts'], ['τζ', 'dz'],
  ['αυ', 'av'], ['ευ', 'ev'],
];
export const transliterateGreek = makeTransliterator(EL_MAP, EL_DIGRAPHS);

// Ukrainian: the official national system (2010), without its
// word-initial special cases (є/ї/й/ю/я are always ye/yi/y/yu/ya here).
const UK_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye', ж: 'zh', з: 'z',
  и: 'y', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ь: '', ю: 'yu', я: 'ya', 'ʼ': '', '’': '',
};
export const transliterateUkrainian = makeTransliterator(UK_MAP);

// Georgian: the official national system (2002). Georgian has no case.
const KA_MAP = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i', კ: "k'",
  ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: "p'", ჟ: 'zh', რ: 'r', ს: 's', ტ: "t'", უ: 'u',
  ფ: 'p', ქ: 'k', ღ: 'gh', ყ: "q'", შ: 'sh', ჩ: 'ch', ც: 'ts', ძ: 'dz', წ: "ts'",
  ჭ: "ch'", ხ: 'kh', ჯ: 'j', ჰ: 'h',
};
export const transliterateGeorgian = makeTransliterator(KA_MAP);

// ---------- Hindi and Bengali (Brahmic scripts) ----------
//
// These write syllables: a consonant carries an "inherent" a unless a vowel
// sign or a virama (्) follows it. Spoken Hindi drops that a at the end of
// a word and in the middle of many (कमल is "kamal", समझना "samajhnaa"), so
// the common schwa-deletion rule is applied: drop a word-final inherent a,
// and a medial one between two syllables that keep their vowels. Long
// vowels are doubled (aa, ee, oo), the way most people informally write
// Hindi in Latin letters. The Bengali block mirrors Devanagari's layout
// 0x80 code points higher, so both share one table of offsets.
const INDIC_CONSONANTS = {
  0x15: 'k', 0x16: 'kh', 0x17: 'g', 0x18: 'gh', 0x19: 'ng', 0x1a: 'ch', 0x1b: 'chh',
  0x1c: 'j', 0x1d: 'jh', 0x1e: 'ny', 0x1f: 't', 0x20: 'th', 0x21: 'd', 0x22: 'dh',
  0x23: 'n', 0x24: 't', 0x25: 'th', 0x26: 'd', 0x27: 'dh', 0x28: 'n', 0x29: 'n',
  0x2a: 'p', 0x2b: 'ph', 0x2c: 'b', 0x2d: 'bh', 0x2e: 'm', 0x2f: 'y', 0x30: 'r',
  0x31: 'r', 0x32: 'l', 0x33: 'l', 0x34: 'l', 0x35: 'v', 0x36: 'sh', 0x37: 'sh',
  0x38: 's', 0x39: 'h', 0x58: 'q', 0x59: 'kh', 0x5a: 'gh', 0x5b: 'z', 0x5c: 'r',
  0x5d: 'rh', 0x5e: 'f', 0x5f: 'y', 0x4e: 't', 0x70: 'r', 0x71: 'w',
};
// Consonant + nukta (़) → the sound it marks (क़ q, ज़ z, फ़ f, ड़ r ...).
const INDIC_NUKTA = { 0x15: 'q', 0x16: 'kh', 0x17: 'gh', 0x1c: 'z', 0x21: 'r', 0x22: 'rh', 0x2b: 'f', 0x2f: 'y' };
const INDIC_VOWELS = {
  0x05: 'a', 0x06: 'aa', 0x07: 'i', 0x08: 'ee', 0x09: 'u', 0x0a: 'oo', 0x0b: 'ri',
  0x0c: 'li', 0x0d: 'e', 0x0e: 'e', 0x0f: 'e', 0x10: 'ai', 0x11: 'o', 0x12: 'o',
  0x13: 'o', 0x14: 'au', 0x60: 'ri', 0x61: 'li',
};
const INDIC_SIGNS = {
  0x3e: 'aa', 0x3f: 'i', 0x40: 'ee', 0x41: 'u', 0x42: 'oo', 0x43: 'ri', 0x44: 'ri',
  0x45: 'e', 0x46: 'e', 0x47: 'e', 0x48: 'ai', 0x49: 'o', 0x4a: 'o', 0x4b: 'o',
  0x4c: 'au', 0x62: 'li', 0x63: 'li', 0x57: '',
};
const VIRAMA = 0x4d;
const NUKTA = 0x3c;
const INHERENT = '\u0001';

function indicOffset(cp, bases) {
  for (const base of bases) if (cp >= base && cp < base + 0x80) return { base, off: cp - base };
  return null;
}

function makeIndicTransliterator(bases, overrides = {}) {
  return function transliterate(text) {
    if (!text) return text;
    let out = '';
    let word = []; // units: { c, v, tail }
    const flush = () => {
      if (!word.length) return;
      // Schwa deletion, right to left (see above).
      const last = word[word.length - 1];
      if (word.length > 1 && last.v === INHERENT && !last.tail) last.v = '';
      for (let i = word.length - 2; i >= 1; i--) {
        const u = word[i];
        const prev = word[i - 1];
        const next = word[i + 1];
        if (u.v === INHERENT && u.c && !u.tail && prev.v !== '' && next.c && next.v !== '') u.v = '';
      }
      for (const u of word) out += (u.c || '') + (u.v === INHERENT ? 'a' : u.v) + (u.tail || '');
      word = [];
    };
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i++) {
      const cp = chars[i].codePointAt(0);
      if (cp === 0x0964 || cp === 0x0965) { flush(); out += '.'; continue; }
      const hit = indicOffset(cp, bases);
      if (!hit) { flush(); out += chars[i]; continue; }
      const { base, off } = hit;
      const key = `${base}:${off}`;
      if (off >= 0x66 && off <= 0x6f) { flush(); out += String(off - 0x66); continue; }
      // An override is the letter's own sound; after a virama (as the second
      // half of a conjunct, e.g. Bengali ন্য "ny") the shared table applies.
      if (overrides[key] !== undefined && !(word.length && word[word.length - 1].v === '')) {
        word.push({ c: overrides[key], v: INHERENT, tail: '' });
      } else if (INDIC_CONSONANTS[off] !== undefined) {
        let c = INDIC_CONSONANTS[off];
        const nextCp = chars[i + 1] && chars[i + 1].codePointAt(0);
        if (nextCp === base + NUKTA) { c = INDIC_NUKTA[off] || c; i++; }
        word.push({ c, v: INHERENT, tail: '' });
      } else if (INDIC_SIGNS[off] !== undefined) {
        if (word.length) word[word.length - 1].v = INDIC_SIGNS[off];
      } else if (off === VIRAMA) {
        if (word.length) word[word.length - 1].v = '';
      } else if (INDIC_VOWELS[off] !== undefined) {
        word.push({ c: null, v: INDIC_VOWELS[off], tail: '' });
      } else if (off === 0x01 || off === 0x02) {
        // Anusvara / chandrabindu: a nasal — m before p, b, m; n otherwise.
        const nextHit = chars[i + 1] && indicOffset(chars[i + 1].codePointAt(0), bases);
        const labial = nextHit && [0x2a, 0x2b, 0x2c, 0x2d, 0x2e].includes(nextHit.off);
        if (word.length) word[word.length - 1].tail += labial ? 'm' : 'n';
        else out += 'n';
      } else if (off === 0x03) {
        if (word.length) word[word.length - 1].tail += 'h';
      } else if (off === 0x50) {
        word.push({ c: null, v: 'om', tail: '' });
      }
      // Anything else (avagraha, accents, a stray nukta) has no sound of its own.
    }
    flush();
    return out;
  };
}

export const transliterateHindi = makeIndicTransliterator([0x0900]);
// Bengali য is pronounced j, and has no separate v (ব is b).
export const transliterateBengali = makeIndicTransliterator([0x0980], { '2432:47': 'j' });

// ---------- Arabic, Persian and Urdu ----------
//
// These scripts usually leave short vowels unwritten, so without a
// dictionary a romanization can only show the consonants and long vowels
// that are on the page (مرحبا → "mrhba"). When the text does carry vowel
// marks (harakat), they're used. The online provider's romanization, which
// knows the words, is preferred over this whenever there is one (see
// romanizationFor).
const ARABIC_LETTERS = {
  'ا': 'a', 'أ': 'a', 'إ': 'i', 'آ': 'aa', 'ٱ': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th',
  'ج': 'j', 'ح': 'h', 'خ': 'kh', 'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's',
  'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z', 'ع': "'", 'غ': 'gh', 'ف': 'f',
  'ق': 'q', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'ة': 'a', 'ء': "'",
  'ى': 'a', 'ئ': "'", 'ؤ': "'", 'پ': 'p', 'چ': 'ch', 'ژ': 'zh', 'گ': 'g', 'ک': 'k',
  'ٹ': 't', 'ڈ': 'd', 'ڑ': 'r', 'ں': 'n', 'ھ': 'h', 'ہ': 'h', 'ۃ': 'a', 'ۓ': 'e',
};
const ARABIC_MARKS = { 'َ': 'a', 'ِ': 'i', 'ُ': 'u', 'ً': 'an', 'ٍ': 'in', 'ٌ': 'un', 'ْ': '', 'ٰ': 'a' };
const ARABIC_PUNCT = { '،': ',', '؟': '?', '؛': ';', '٪': '%', 'ـ': '', '\u200c': '', '۔': '.' };
const isArabicLetter = (ch) => Boolean(ch) && (ARABIC_LETTERS[ch] !== undefined || 'وويیےۍې'.includes(ch));

function makeArabicTransliterator(lang) {
  const w = lang === 'ar' ? 'w' : 'v';
  return function transliterate(text) {
    if (!text) return text;
    const chars = Array.from(text);
    let out = '';
    let lastConsonant = '';
    let lastConsonantEnd = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const prev = chars[i - 1];
      const next = chars[i + 1];
      const cp = ch.codePointAt(0);
      if (cp >= 0x0660 && cp <= 0x0669) { out += String(cp - 0x0660); continue; }
      if (cp >= 0x06f0 && cp <= 0x06f9) { out += String(cp - 0x06f0); continue; }
      if (ARABIC_PUNCT[ch] !== undefined) { out += ARABIC_PUNCT[ch]; continue; }
      if (ARABIC_MARKS[ch] !== undefined) { out += ARABIC_MARKS[ch]; continue; }
      // Shadda doubles the consonant, even if a vowel mark came first.
      if (ch === 'ّ') { out = out.slice(0, lastConsonantEnd) + lastConsonant + out.slice(lastConsonantEnd); continue; }
      const atStart = !isArabicLetter(prev);
      const atEnd = !isArabicLetter(next) && !ARABIC_MARKS[next];
      if (ch === 'و') {
        if (atStart && atEnd) out += lang === 'ur' ? 'o' : `${w}a`;
        else if (atStart || next === 'ا' || prev === 'ا' || next === 'و') out += w;
        else out += lang === 'ar' ? 'u' : 'u';
        continue;
      }
      if (ch === 'ي' || ch === 'ی') {
        if (atStart || next === 'ا' || next === 'و') out += 'y';
        else out += 'i';
        continue;
      }
      if (ch === 'ے') { out += 'e'; continue; }
      if ((ch === 'ه' || ch === 'ہ') && atEnd && !atStart) { out += lang === 'ar' ? 'h' : (lang === 'fa' ? 'e' : 'a'); continue; }
      const mapped = ARABIC_LETTERS[ch];
      if (mapped === undefined) { out += ch; lastConsonant = ''; continue; }
      out += mapped;
      lastConsonant = mapped;
      lastConsonantEnd = out.length;
    }
    return out;
  };
}

export const transliterateArabic = makeArabicTransliterator('ar');
export const transliteratePersian = makeArabicTransliterator('fa');
export const transliterateUrdu = makeArabicTransliterator('ur');

// ---------- Hebrew ----------
//
// Same limitation as Arabic: vowels are normally unwritten. ו and י are
// read as vowels between consonants (o, i) and as v/y at the start of a
// word; vowel points (niqqud) are used when present.
const HE_LETTERS = {
  'א': '', 'ב': 'v', 'ג': 'g', 'ד': 'd', 'ה': 'h', 'ז': 'z', 'ח': 'kh', 'ט': 't',
  'כ': 'kh', 'ך': 'kh', 'ל': 'l', 'מ': 'm', 'ם': 'm', 'נ': 'n', 'ן': 'n', 'ס': 's',
  'ע': '', 'פ': 'f', 'ף': 'f', 'צ': 'ts', 'ץ': 'ts', 'ק': 'k', 'ר': 'r', 'ש': 'sh', 'ת': 't',
};
const HE_DAGESH = { 'ב': 'b', 'כ': 'k', 'פ': 'p' };
const HE_GERESH = { 'ג': 'j', 'ז': 'zh', 'צ': 'ch' };
const HE_POINTS = {
  'ְ': '', 'ֱ': 'e', 'ֲ': 'a', 'ֳ': 'o', 'ִ': 'i', 'ֵ': 'e', 'ֶ': 'e', 'ַ': 'a', 'ָ': 'a', 'ֻ': 'u', 'ֹ': 'o',
};
const isHebrewLetter = (ch) => Boolean(ch) && (HE_LETTERS[ch] !== undefined || ch === 'ו' || ch === 'י');

export function transliterateHebrew(text) {
  if (!text) return text;
  const chars = Array.from(text);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '־') { out += '-'; continue; }
    if (HE_POINTS[ch] !== undefined) { out += HE_POINTS[ch]; continue; }
    if ('ּׁׂ׳\'״'.includes(ch)) continue;
    let j = i + 1;
    const marks = [];
    while (chars[j] && /[\u0591-\u05C7]/.test(chars[j])) { marks.push(chars[j]); j++; }
    const prevLetter = isHebrewLetter(chars[i - 1]);
    const nextLetter = isHebrewLetter(chars[j]);
    if (ch === 'ו') {
      // וֹ is o and וּ is u (the vowel marks are consumed with the letter);
      // otherwise v at the start of a word or doubled, o between consonants.
      if (marks.includes('ֹ')) { out += 'o'; i = j - 1; continue; }
      if (marks.includes('ּ')) { out += 'u'; i = j - 1; continue; }
      if (!prevLetter || chars[j] === 'ו' || chars[i - 1] === 'ו') out += 'v';
      else out += 'o';
      continue;
    }
    if (ch === 'י') {
      if (!prevLetter || chars[j] === 'י' || chars[i - 1] === 'י') out += 'y';
      else out += 'i';
      continue;
    }
    if (ch === 'ה' && !nextLetter && prevLetter) { out += 'a'; continue; }
    if (HE_LETTERS[ch] === undefined) { out += ch; continue; }
    if (chars[j] === '׳' || chars[j] === "'") { out += HE_GERESH[ch] || HE_LETTERS[ch]; continue; }
    if (ch === 'ש' && marks.includes('ׂ')) { out += 's'; continue; }
    out += marks.includes('ּ') && HE_DAGESH[ch] ? HE_DAGESH[ch] : HE_LETTERS[ch];
  }
  return out;
}

// ---------- Korean ----------
//
// Hangul syllables decompose arithmetically into initial, vowel and final
// jamo; each maps to Revised Romanization (the South Korean standard). The
// pronunciation changes between syllables (감사합니다 is said
// "gamsahamnida") aren't applied, so this spells rather than pronounces.
const KO_INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const KO_VOWEL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const KO_FINAL = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];

export function transliterateKorean(text) {
  if (!text) return text;
  let out = '';
  let prevFinal = -1;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0xac00 || cp > 0xd7a3) { out += ch; prevFinal = -1; continue; }
    const s = cp - 0xac00;
    const l = Math.floor(s / 588);
    const v = Math.floor((s % 588) / 28);
    const t = s % 28;
    // ㄹ after a final ㄹ is "l" (ll), and an initial ㄹ at the start of a word is "r".
    out += (l === 5 && prevFinal === 8 ? 'l' : KO_INITIAL[l]) + KO_VOWEL[v] + KO_FINAL[t];
    prevFinal = t;
  }
  return out;
}

// ---------- Japanese (kana only) ----------
//
// Hiragana and katakana map to Hepburn syllable by syllable (with small
// ゃゅょ combinations, っ doubling the next consonant and ー lengthening
// the vowel). Kanji need a dictionary to read, so text containing any is
// left to the online provider's romanization (transliterateFor returns
// null rather than a half-romanized line).
const KANA = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so', た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no', は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo', や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro', わ: 'wa', ゐ: 'i', ゑ: 'e', を: 'o', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go', ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do', ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po', ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', ゎ: 'wa',
};
const KANA_SMALL_Y = { ゃ: 'a', ゅ: 'u', ょ: 'o' };
const JA_PUNCT = { '。': '. ', '、': ', ', '？': '? ', '！': '! ', '「': '"', '」': '"', '・': ' ', '　': ' ' };

export function transliterateJapanese(text) {
  if (!text) return text;
  // Katakana → hiragana (same layout, 0x60 apart), so one table serves both.
  const kana = Array.from(text, (ch) => {
    const cp = ch.codePointAt(0);
    return cp >= 0x30a1 && cp <= 0x30f4 ? String.fromCodePoint(cp - 0x60) : ch;
  });
  let out = '';
  let double = false;
  for (let i = 0; i < kana.length; i++) {
    const ch = kana[i];
    if (ch === 'っ') { double = true; continue; }
    if (ch === 'ー') { const m = /[aeiou]$/.exec(out); out += m ? m[0] : ''; continue; }
    if (JA_PUNCT[ch] !== undefined) { out += JA_PUNCT[ch]; double = false; continue; }
    let syl = KANA[ch];
    if (syl === undefined) { out += ch; double = false; continue; }
    const small = KANA_SMALL_Y[kana[i + 1]];
    if (small && /i$/.test(syl) && syl.length > 1) {
      syl = /^(shi|chi|ji)$/.test(syl) ? syl.slice(0, -1) + small : `${syl.slice(0, -1)}y${small}`;
      i++;
    }
    if (double) { syl = (syl.startsWith('ch') ? 't' : syl[0]) + syl; double = false; }
    out += syl;
  }
  return out.replace(/\s+$/, '');
}

// ---------- Chinese (pinyin, loaded on demand) ----------
//
// One reading per character from the Unicode Unihan database
// (js/data/pinyin.json, ~40 KB compressed, built by
// scripts/build-pinyin.mjs). Fetched only the first time a Chinese
// translation needs it, so nobody else pays for it. Per-character, so a
// character with several readings gets its most common one; the online
// provider's pinyin, which reads whole words, is preferred when present.
let pinyinTable = null;
let pinyinLoading = null;
const ZH_PUNCT = { '，': ', ', '。': '. ', '？': '? ', '！': '! ', '、': ', ', '：': ': ', '；': '; ', '“': '"', '”': '"', '‘': "'", '’': "'", '（': ' (', '）': ') ', '《': '"', '》': '"', '　': ' ' };

function loadPinyin() {
  if (pinyinTable) return Promise.resolve(true);
  if (!pinyinLoading) {
    pinyinLoading = fetch(new URL('./data/pinyin.json', import.meta.url))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`pinyin table ${r.status}`))))
      .then((data) => { pinyinTable = { base: data.base, readings: data.readings.split(',') }; return true; })
      .catch(() => { pinyinLoading = null; return false; });
  }
  return pinyinLoading;
}

export function transliterateChinese(text) {
  if (!text || !pinyinTable) return null;
  let out = '';
  let lastWasHan = false;
  for (const ch of text) {
    const reading = pinyinTable.readings[ch.codePointAt(0) - pinyinTable.base];
    if (reading) {
      if (out && !/[\s("']$/.test(out)) out += ' ';
      out += reading;
      lastWasHan = true;
    } else if (ZH_PUNCT[ch] !== undefined) {
      out += ZH_PUNCT[ch];
      lastWasHan = false;
    } else {
      if (lastWasHan && /[\p{L}\p{N}]/u.test(ch)) out += ' ';
      out += ch;
      lastWasHan = false;
    }
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

// ---------- Lookup ----------

// Keyed by target language code so js/main.js can look one up generically
// instead of hardcoding a per-language if-chain.
const TRANSLITERATORS = {
  bg: transliterateBulgarian,
  ru: transliterateRussian,
  uk: transliterateUkrainian,
  el: transliterateGreek,
  ka: transliterateGeorgian,
  hi: transliterateHindi,
  bn: transliterateBengali,
  ar: transliterateArabic,
  fa: transliteratePersian,
  ur: transliterateUrdu,
  he: transliterateHebrew,
  ko: transliterateKorean,
  ja: transliterateJapanese,
  zh: transliterateChinese,
  zt: transliterateChinese,
};

// Alphabets with an official, letter-for-letter scheme: the on-device
// result is exact and consistent, so it's used even when an online
// provider sends its own romanization. For every other script the
// provider's (which knows the words: vowels in Arabic, kanji readings,
// pinyin by word) wins, and the on-device one is the fallback.
const EXACT_LOCALLY = new Set(['bg', 'ru', 'uk', 'el', 'ka']);

const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const HAN = /\p{Script=Han}/u;

// True when `text` has letters outside the Latin alphabet, i.e. a reader
// who only knows Latin letters needs a romanized line to read it aloud.
export function needsRomanization(text) {
  return Boolean(text) && NON_LATIN_LETTER.test(text);
}

// Returns the romanized form of `text` for `targetLang`, or null if this
// language has no on-device scheme (already Latin-script, Thai, Japanese
// with kanji, Chinese before its table has loaded) — js/main.js uses null
// to mean "don't show a second line" rather than displaying a no-op
// identical copy.
export function transliterateFor(targetLang, text) {
  const fn = TRANSLITERATORS[targetLang];
  if (!fn || !text) return null;
  if (targetLang === 'ja' && HAN.test(text)) return null;
  const result = fn(text);
  if (!result || result === text) return null;
  return result;
}

// The line shown under a translation: see EXACT_LOCALLY for the order.
// `provided` is the romanization an online provider returned with the
// translation (saved on the history entry, since it can't be recomputed
// offline).
export function romanizationFor(targetLang, text, provided = null) {
  if (!needsRomanization(text)) return null;
  if (EXACT_LOCALLY.has(targetLang)) return transliterateFor(targetLang, text);
  const p = typeof provided === 'string' ? provided.trim() : '';
  if (p && p !== text && !needsRomanization(p)) return p;
  return transliterateFor(targetLang, text);
}

// Loads whatever data a language's on-device scheme needs (only Chinese
// has any). Resolves true once transliterateFor can answer for it.
export function loadRomanizationData(targetLang) {
  if (targetLang === 'zh' || targetLang === 'zt') return loadPinyin();
  return Promise.resolve(Boolean(TRANSLITERATORS[targetLang]));
}
