// Tier 1: the browser's own on-device translator (the `Translator` /
// `LanguageDetector` APIs — Chrome 138+, Edge 148+ desktop). The browser
// manages that storage itself, so it never counts against our budget.
//
// - Feature-detected; absent everywhere else (Safari, Firefox), where this
//   whole tier is simply skipped.
// - One cached instance per pair, reused.
// - create() WITHOUT a user gesture only when availability() is
//   'available' (nothing to download). For 'downloadable'/'downloading' it is
//   called only from the download tap (downloadFromGesture), with progress
//   from `monitor`.

// App language codes -> BCP 47 for the browser API. Explicit on purpose:
// the live LibreTranslate list uses its own codes (e.g. 'pb', 'zt'); any
// code not listed here is unsupported by this tier.
const TO_BCP47 = {
  en: 'en', sq: 'sq', ar: 'ar', az: 'az', eu: 'eu', bn: 'bn', bg: 'bg', ca: 'ca',
  zh: 'zh', zt: 'zh-Hant', cs: 'cs', da: 'da', nl: 'nl', eo: 'eo', et: 'et', fi: 'fi',
  fr: 'fr', gl: 'gl', ka: 'ka', de: 'de', el: 'el', he: 'he', hi: 'hi', hu: 'hu',
  id: 'id', ga: 'ga', it: 'it', ja: 'ja', ko: 'ko', lv: 'lv', lt: 'lt', ms: 'ms',
  nb: 'nb', fa: 'fa', pl: 'pl', pt: 'pt', pb: 'pt', ro: 'ro', ru: 'ru', sk: 'sk',
  sl: 'sl', es: 'es', sv: 'sv', tl: 'fil', th: 'th', tr: 'tr', uk: 'uk', ur: 'ur', vi: 'vi',
};

let disabled = false;
export function setDisabled(value) { disabled = Boolean(value); }

export function isSupported() {
  return !disabled && typeof self !== 'undefined' && 'Translator' in self && typeof self.Translator.availability === 'function';
}

export function mapCode(code) {
  return TO_BCP47[code] || null;
}

const instances = new Map(); // 'en>bg' -> Promise<Translator>
const availabilityCache = new Map();

function pairOptions(source, target) {
  const sourceLanguage = mapCode(source);
  const targetLanguage = mapCode(target);
  return sourceLanguage && targetLanguage && sourceLanguage !== targetLanguage ? { sourceLanguage, targetLanguage } : null;
}

// 'available' | 'downloadable' | 'downloading' | 'unavailable'
export async function availability(source, target) {
  if (!isSupported()) return 'unavailable';
  const opts = pairOptions(source, target);
  if (!opts) return 'unavailable';
  try {
    const value = await self.Translator.availability(opts);
    availabilityCache.set(`${source}>${target}`, value);
    return value;
  } catch (_) {
    return 'unavailable';
  }
}

export function cachedAvailability(source, target) {
  return availabilityCache.get(`${source}>${target}`) || null;
}

export function isReady(source, target) {
  return instances.has(`${source}>${target}`) || cachedAvailability(source, target) === 'available';
}

async function getInstance(source, target) {
  const key = `${source}>${target}`;
  if (instances.has(key)) return instances.get(key);
  if ((await availability(source, target)) !== 'available') throw new Error('Built-in translator not ready for this pair');
  const promise = self.Translator.create(pairOptions(source, target));
  instances.set(key, promise);
  promise.catch(() => instances.delete(key));
  return promise;
}

export async function translate(text, source, target) {
  const translator = await getInstance(source, target);
  return translator.translate(text);
}

// Must be called synchronously from the tap handler (transient user
// activation), before any await. Starts both directions at once.
export function downloadFromGesture(pairs, onProgress = () => {}) {
  const progress = new Map();
  const report = () => {
    const values = [...progress.values()];
    onProgress(values.length ? values.reduce((a, b) => a + b, 0) / pairs.length : 0);
  };
  return Promise.all(pairs.map(([source, target]) => {
    const opts = pairOptions(source, target);
    if (!opts) return Promise.reject(new Error('Unsupported pair'));
    const key = `${source}>${target}`;
    const promise = self.Translator.create({
      ...opts,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => { progress.set(key, Number(e.loaded) || 0); report(); });
      },
    });
    instances.set(key, promise);
    promise.then(() => availabilityCache.set(key, 'available'), () => instances.delete(key));
    return promise;
  }));
}

// ---------- Language detection (for source = 'auto') ----------

let detectorPromise = null;

export async function detectLanguage(text) {
  if (disabled || typeof self === 'undefined' || !('LanguageDetector' in self)) return null;
  try {
    if (!detectorPromise) {
      const avail = await self.LanguageDetector.availability();
      if (avail !== 'available') return null;
      detectorPromise = self.LanguageDetector.create();
      detectorPromise.catch(() => { detectorPromise = null; });
    }
    const detector = await detectorPromise;
    const results = await detector.detect(text);
    const best = results && results[0];
    if (!best || best.detectedLanguage === 'und' || best.confidence < 0.5) return null;
    const lang = best.detectedLanguage.split('-')[0];
    return Object.keys(TO_BCP47).find((k) => TO_BCP47[k] === lang) || null;
  } catch (_) {
    return null;
  }
}

export function hasDetector() {
  return !disabled && typeof self !== 'undefined' && 'LanguageDetector' in self;
}
