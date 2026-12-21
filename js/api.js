// LibreTranslate client. Talks directly to a LibreTranslate-compatible
// server from the browser — no backend of our own, no API key required.
//
// Public LibreTranslate mirrors are free but flaky (rate limits, downtime,
// CORS lockdowns) and the pool of them churns constantly. Rather than
// hard-failing on one dead mirror, we race a short list of known-good ones
// and remember whichever answers first. This list is the *official*
// no-API-key clearnet mirror list published at
// https://github.com/LibreTranslate/Documentation (docs/community/mirrors),
// not a guessed/hardcoded set — that page is the source of truth going
// forward, since third-party mirrors that seemed fine at any one point in
// time regularly disappear.

const RESOLVED_ENDPOINT_KEY = 'lt_endpoint_resolved';

const CANDIDATE_ENDPOINTS = [
  'https://translate.cutie.dating',
  'https://translate.fedilab.app',
];

// Lower than a typical "generous" API timeout on purpose: a slow provider
// is indistinguishable from a dead one to the user, and every provider
// here is a plain text-translation call that should answer in well under
// a second when actually up — this just bounds how long a genuinely dead
// one can stall the fallback chain before the next provider gets a turn.
const REQUEST_TIMEOUT_MS = 5000;

// Exported so the UI can render the language dropdowns instantly on
// launch instead of waiting on a network round trip first (see
// js/main.js init()) — this list is also the network-failure fallback
// used internally by fetchLanguages() below.
export const FALLBACK_LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'sq', name: 'Albanian' },
  { code: 'ar', name: 'Arabic' },
  { code: 'az', name: 'Azerbaijani' },
  { code: 'eu', name: 'Basque' },
  { code: 'bn', name: 'Bengali' },
  { code: 'bg', name: 'Bulgarian' },
  { code: 'ca', name: 'Catalan' },
  { code: 'zh', name: 'Chinese' },
  { code: 'zt', name: 'Chinese (traditional)' },
  { code: 'cs', name: 'Czech' },
  { code: 'da', name: 'Danish' },
  { code: 'nl', name: 'Dutch' },
  { code: 'eo', name: 'Esperanto' },
  { code: 'et', name: 'Estonian' },
  { code: 'fi', name: 'Finnish' },
  { code: 'fr', name: 'French' },
  { code: 'gl', name: 'Galician' },
  { code: 'ka', name: 'Georgian' },
  { code: 'de', name: 'German' },
  { code: 'el', name: 'Greek' },
  { code: 'he', name: 'Hebrew' },
  { code: 'hi', name: 'Hindi' },
  { code: 'hu', name: 'Hungarian' },
  { code: 'id', name: 'Indonesian' },
  { code: 'ga', name: 'Irish' },
  { code: 'it', name: 'Italian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'lv', name: 'Latvian' },
  { code: 'lt', name: 'Lithuanian' },
  { code: 'ms', name: 'Malay' },
  { code: 'nb', name: 'Norwegian' },
  { code: 'fa', name: 'Persian' },
  { code: 'pl', name: 'Polish' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'ro', name: 'Romanian' },
  { code: 'ru', name: 'Russian' },
  { code: 'sk', name: 'Slovak' },
  { code: 'sl', name: 'Slovenian' },
  { code: 'es', name: 'Spanish' },
  { code: 'sv', name: 'Swedish' },
  { code: 'tl', name: 'Tagalog' },
  { code: 'th', name: 'Thai' },
  { code: 'tr', name: 'Turkish' },
  { code: 'uk', name: 'Ukrainian' },
  { code: 'ur', name: 'Urdu' },
  { code: 'vi', name: 'Vietnamese' },
];

function getResolvedEndpoint() {
  return localStorage.getItem(RESOLVED_ENDPOINT_KEY);
}

function rememberResolved(base) {
  localStorage.setItem(RESOLVED_ENDPOINT_KEY, base);
}

async function parseErrorMessage(res) {
  try {
    const data = await res.json();
    if (data && data.error) return data.error;
  } catch (_) { /* not JSON */ }
  return `Server responded with ${res.status}`;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (_) {
    return url;
  }
}

async function attempt(base, path, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}${path}`, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(await parseErrorMessage(res));
    return { base, res };
  } catch (err) {
    // Tag with which mirror + why, so a total failure can report specifics
    // instead of a single opaque "unreachable" message.
    const reason = controller.signal.aborted ? 'timed out' : (err.message || 'network error');
    const tagged = new Error(`${hostOf(base)}: ${reason}`);
    tagged.base = base;
    throw tagged;
  } finally {
    clearTimeout(timer);
  }
}

// Steady state costs exactly one request: whichever mirror worked last time
// is tried alone first. Only when that fails (first ever call, or a mirror
// that just went down) do we fan out and race the rest concurrently, so a
// dead mirror never blocks a working one — and pay that extra cost only
// once, since the newly-resolved winner gets remembered for next time.
async function raceEndpoints(path, options) {
  const resolved = getResolvedEndpoint();
  let resolvedFailure = null;
  if (resolved) {
    try {
      const { res } = await attempt(resolved, path, options);
      return res;
    } catch (err) {
      resolvedFailure = err;
      console.warn('[translate] resolved mirror failed, falling back:', err.message);
    }
  }

  const remaining = CANDIDATE_ENDPOINTS.filter((b) => b !== resolved);
  try {
    const { base, res } = await Promise.any(remaining.map((b) => attempt(b, path, options)));
    rememberResolved(base);
    return res;
  } catch (aggregate) {
    const reasons = [
      ...(resolvedFailure ? [resolvedFailure.message] : []),
      ...(aggregate.errors || []).map((e) => e.message),
    ];
    console.error('[translate] all mirrors failed:', reasons);
    const detail = reasons.length ? ` (${reasons.join('; ')})` : '';
    throw new Error(`Could not reach any translation server${detail}. Check your connection and try again.`);
  }
}

export async function fetchLanguages() {
  try {
    const res = await raceEndpoints('/languages', { method: 'GET' });
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) throw new Error('Empty language list');
    return data.map((l) => ({ code: l.code, name: l.name }));
  } catch (err) {
    return FALLBACK_LANGUAGES;
  }
}

async function translateViaLibreTranslate(text, source, target) {
  const res = await raceEndpoints('/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: text, source, target, format: 'text' }),
  });
  const data = await res.json();
  return {
    translatedText: data.translatedText,
    detectedLanguage: data.detectedLanguage ? data.detectedLanguage.language : null,
  };
}

// MyMemory's documented free/anonymous-tier limit — requests over this are
// NOT cleanly rejected, they come back HTTP 200 with a silently truncated
// translation, which reads as "the app didn't translate everything I typed"
// with no error to explain why. Guarded in translateText() below by
// skipping MyMemory entirely past this length, the same "unsupported, not
// attempted-then-failed" treatment already used for source === 'auto'.
const MYMEMORY_MAX_CHARS = 500;

// MyMemory (https://mymemory.translated.net) is a long-running, genuinely
// independent public translation API — not a small community-run
// LibreTranslate mirror, so it doesn't share their reliability problems.
// No API key, CORS-open by design (it's built for exactly this — embedding
// in browser widgets with no backend). Doesn't support source === 'auto'.
async function translateViaMyMemory(text, source, target) {
  if (source === 'auto') throw new Error('MyMemory does not support language auto-detection');

  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${source}|${target}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`MyMemory responded with ${res.status}`);
    const data = await res.json();
    const translatedText = data && data.responseData && data.responseData.translatedText;
    if (typeof translatedText !== 'string') throw new Error('Unexpected MyMemory response shape');
    if (data.responseStatus && Number(data.responseStatus) >= 400) {
      throw new Error(data.responseDetails || `MyMemory error ${data.responseStatus}`);
    }
    return { translatedText, detectedLanguage: null };
  } finally {
    clearTimeout(timer);
  }
}

// The undocumented endpoint Google's own web widgets (and most third-party
// "free Google Translate" libraries/extensions) call under the hood — no
// API key, no billing account, unlike the official Cloud Translation API.
// Deliberately NOT the official API: this app has no backend, so an
// official API key would have to live in the public JS bundle, where
// anyone could lift it and run up charges on whoever's Google Cloud
// billing account it's tied to. This endpoint has none of that risk since
// there's no key at all, but the tradeoff is real: it's unsupported by
// Google, undocumented, and could be rate-limited or blocked without
// notice — the same category of risk as the LibreTranslate mirrors above,
// just from a single provider instead of a pool of them. Response shape
// verified against public documentation of this well-known endpoint, not
// a live call (this dev sandbox's egress is restricted to GitHub only).
// Multi-sentence (or multi-line) input comes back as multiple segments, one
// per sentence Google's own segmenter split the source into — naively
// joining segment[0] values with '' loses whatever whitespace/newlines sat
// between them in the original, which reads as sentences run together or
// line breaks silently disappearing compared to the real Google Translate
// app. Each segment also carries its original-language chunk (segment[1]),
// so this locates that chunk in the real source text and copies the exact
// gap that was actually there (spaces, newlines, punctuation) verbatim
// between translated chunks, instead of assuming there was none.
function reassembleSegments(text, segments) {
  let cursor = 0;
  let result = '';
  for (const seg of segments) {
    if (!Array.isArray(seg)) continue;
    const translated = seg[0] || '';
    const original = seg[1] || '';
    const idx = original ? text.indexOf(original, cursor) : -1;
    if (idx !== -1) {
      result += text.slice(cursor, idx);
      result += translated;
      cursor = idx + original.length;
    } else {
      // Couldn't locate this chunk's original position (defensive fallback,
      // not expected in practice) — still separate it with a space rather
      // than jamming words together with no boundary at all.
      if (result && translated && !/\s$/.test(result) && !/^\s/.test(translated)) result += ' ';
      result += translated;
    }
  }
  return result;
}

// Our codes where Google's differ (LibreTranslate's zt = Traditional Chinese).
const GOOGLE_CODES = { zt: 'zh-TW' };
const googleCode = (code) => GOOGLE_CODES[code] || code;

// With dt=rm the response also carries a romanization entry among the
// segments: [null, null, romanizedTranslation, romanizedSource]. It's
// only present when the target (or source) isn't written in Latin letters.
function romanizationSegment(segments) {
  return segments.find((s) => Array.isArray(s) && s[0] == null && s[1] == null && s.length >= 3) || null;
}

async function translateViaGoogleUnofficial(text, source, target) {
  const sl = source === 'auto' ? 'auto' : googleCode(source);
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${googleCode(target)}&dt=t&dt=rm&q=${encodeURIComponent(text)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Google responded with ${res.status}`);
    const data = await res.json();
    // Shape: [[[translatedChunk, originalChunk, ...], ...], null, detectedSourceLang, ...]
    const segments = Array.isArray(data) ? data[0] : null;
    if (!Array.isArray(segments)) throw new Error('Unexpected Google response shape');
    const rm = romanizationSegment(segments);
    const translatedText = reassembleSegments(text, segments.filter((s) => s !== rm));
    if (!translatedText) throw new Error('Empty translation from Google');
    const detectedLanguage = source === 'auto' && typeof data[2] === 'string' ? data[2] : null;
    const romanized = rm && typeof rm[2] === 'string' && rm[2].trim() ? rm[2].trim() : null;
    return { translatedText, detectedLanguage, romanized };
  } finally {
    clearTimeout(timer);
  }
}

// Romanization of text already in `lang`, for a translation that another
// provider (or the device) produced in a script that has no on-device
// scheme (Thai, Japanese with kanji). Asks Google to "translate" it to
// English with dt=rm only and reads the source-side romanization. Never
// part of the provider chain: a failure just means no second line.
export async function fetchRomanization(text, lang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${googleCode(lang)}&tl=en&dt=rm&q=${encodeURIComponent(text)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const rm = Array.isArray(data) && Array.isArray(data[0]) ? romanizationSegment(data[0]) : null;
    const value = rm && typeof rm[3] === 'string' ? rm[3].trim() : '';
    return value || null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const PROVIDER_KEY = 'lt_provider_resolved';
const GOOGLE_ERROR_KEY = 'lt_google_last_error';

// Once a non-Google provider is remembered as reliable, the translation
// itself never waits on Google again — but we still want to know if it's
// come back, and why it's failing if not. checkGoogleInBackground() fires
// a real Google attempt without being awaited by the caller, so it can
// never add latency to the translation actually shown to the user; its
// outcome just updates localStorage for whichever call reads it next
// (this one, if it resolves in time, or a future one otherwise). Bounded
// to once per page load so it doesn't turn into a background request on
// every keystroke.
let googleCheckedThisSession = false;

function checkGoogleInBackground(text, source, target) {
  translateViaGoogleUnofficial(text, source, target)
    .then(() => {
      markNetworkUp();
      localStorage.setItem(PROVIDER_KEY, 'google');
      localStorage.removeItem(GOOGLE_ERROR_KEY);
      failedThisSession.delete('google');
    })
    .catch((err) => {
      console.warn('[translate] google failed (background check):', err.message);
      localStorage.setItem(GOOGLE_ERROR_KEY, err.message);
    });
}

// Free/undocumented endpoints like these three routinely rate-limit or
// wobble under sustained real use, even mid-session — "worked the first
// few times, then every call hangs" is exactly what it looks like when a
// provider that's remembered as `preferred` (see below) starts failing:
// every subsequent call would otherwise keep retrying that SAME
// now-broken provider first and pay its full REQUEST_TIMEOUT_MS before
// ever falling through to one that still works. This is a plain,
// in-memory, per-page-load set (never persisted) of providers that have
// failed at least once this session — they're demoted to the back of the
// order (tried last, not skipped outright, since a rate limit can lift
// mid-session) rather than kept in front just because they used to work.
const failedThisSession = new Set();

// ---------- Network-down detection (for on-device routing) ----------
//
// `isNetworkDown()` is true when the browser says it's offline, or when a
// provider attempt failed with a NETWORK error or a timeout in the last
// NETWORK_DOWN_WINDOW_MS (an HTTP error like 429/500 means the network is
// fine and the provider isn't — that doesn't count). Any success, or the
// window's 'online' event, clears it. While it's set, js/main.js translates
// installed pairs on-device without paying a provider timeout first, and
// calls probeNetworkInBackground() so the flag clears itself once the
// connection is back.
const NETWORK_DOWN_WINDOW_MS = 30000;
let lastNetworkFailureAt = 0;
let lastProbeAt = 0;

function isNetworkishError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  return /timed out|failed to fetch|networkerror|network error|load failed|network connection/i.test(err.message || '');
}

export function isNetworkDown() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return lastNetworkFailureAt > 0 && Date.now() - lastNetworkFailureAt < NETWORK_DOWN_WINDOW_MS;
}

function markNetworkUp() {
  lastNetworkFailureAt = 0;
}

if (typeof window !== 'undefined') window.addEventListener('online', markNetworkUp);

// At most one un-awaited provider attempt per NETWORK_DOWN_WINDOW_MS while
// the network is believed down; its success clears the flag.
export function probeNetworkInBackground(text, source, target) {
  if (!isNetworkDown()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return; // the 'online' event will tell us
  const now = Date.now();
  if (now - lastProbeAt < NETWORK_DOWN_WINDOW_MS) return;
  lastProbeAt = now;
  translateText({ text, source, target }).catch(() => {});
}

// Three independent providers, tried in whichever order worked last time
// (so once one proves reliable for this user, we go straight to it instead
// of re-trying a known-dead one on every call). Google is listed first as
// the default order for a never-yet-resolved user — generally the best
// quality of the three — but that's only the starting point; the memory
// above means the actual steady-state order is whatever's proven reliable
// for this specific user for this specific browser, and the demotion
// above keeps that memory from becoming a liability the moment it's
// wrong for this particular session.
export async function translateText({ text, source, target }) {
  const providers = [
    { id: 'google', supported: true, run: () => translateViaGoogleUnofficial(text, source, target) },
    { id: 'libretranslate', supported: true, run: () => translateViaLibreTranslate(text, source, target) },
    {
      id: 'mymemory',
      supported: source !== 'auto' && text.length <= MYMEMORY_MAX_CHARS,
      run: () => translateViaMyMemory(text, source, target),
    },
  ];
  const preferred = localStorage.getItem(PROVIDER_KEY);
  if (preferred && preferred !== 'google') {
    if (!googleCheckedThisSession) {
      googleCheckedThisSession = true;
      checkGoogleInBackground(text, source, target);
    }
    providers.sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0));
  }
  // Demotion is the primary sort key, applied after (so it overrides)
  // the "preferred" ordering above — a provider that's already failed
  // this session goes last regardless of past reputation.
  providers.sort((a, b) => (failedThisSession.has(a.id) ? 1 : 0) - (failedThisSession.has(b.id) ? 1 : 0));

  // A provider that doesn't apply here (e.g. MyMemory + auto-detect) is
  // skipped silently — its "not supported" rejection must never overwrite
  // a real attempt's more useful error message below.
  let lastErr;
  for (const provider of providers) {
    if (!provider.supported) continue;
    try {
      const result = await provider.run();
      markNetworkUp();
      failedThisSession.delete(provider.id);
      localStorage.setItem(PROVIDER_KEY, provider.id);
      if (provider.id === 'google') localStorage.removeItem(GOOGLE_ERROR_KEY);
      // Surface *why* Google is currently down (from this call's own
      // attempt, or the last background check) so the UI can say "Google
      // error: <real reason>" instead of a vague "unavailable".
      const googleError = provider.id === 'google' ? null : localStorage.getItem(GOOGLE_ERROR_KEY);
      return { ...result, provider: provider.id, googleError };
    } catch (err) {
      lastErr = err;
      if (isNetworkishError(err) || isNetworkishError(err && err.cause)) lastNetworkFailureAt = Date.now();
      failedThisSession.add(provider.id);
      if (provider.id === 'google') localStorage.setItem(GOOGLE_ERROR_KEY, err.message);
      console.warn(`[translate] ${provider.id} failed:`, err.message);
    }
  }
  throw lastErr || new Error('No translation provider available for this language selection.');
}
