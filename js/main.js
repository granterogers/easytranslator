import * as db from './db.js';
import * as api from './api.js';
import { romanizationFor, needsRomanization, loadRomanizationData } from './transliterate.js';
import { hasDictionary, translateWithDictionary } from './dictionary.js';
import { APP_VERSION } from './version.js';
import * as diag from './diag.js';

// Translating fires on word boundaries (space/newline/punctuation) almost
// immediately, so results update word-by-word as you type. Mid-word we
// wait a bit longer — translating a half-typed word is low value and
// would just look jittery.
const WORD_BOUNDARY_DEBOUNCE_MS = 120;
const MID_WORD_DEBOUNCE_MS = 450;
const WORD_BOUNDARY_RE = /[\s.,!?;:\n]$/;

// How long a pause (mainly meant for dictation — see updatePhraseLed()
// below) has to elapse before the box is cleared for a new phrase.
// Adjustable via #phraseGapInput in the Settings tab; 0 means "off"
// (`Infinity` so the ready check never fires) — a guaranteed way to fully
// disable the auto-reset if it ever causes trouble.
const PHRASE_GAP_KEY = 'lt_phrase_gap_ms';
const DEFAULT_PHRASE_GAP_MS = 4000;

const THEME_KEY = 'lt_theme';

function getPhraseGapMs() {
  const raw = localStorage.getItem(PHRASE_GAP_KEY);
  if (raw === null) return DEFAULT_PHRASE_GAP_MS; // never touched the slider — not the same as explicitly set to 0/Off
  const stored = Number(raw);
  if (stored === 0) return Infinity;
  return stored > 0 ? stored : DEFAULT_PHRASE_GAP_MS;
}

const $ = (id) => document.getElementById(id);

const el = {
  langToggleBtn: $('langToggleBtn'),
  langRow: $('langRow'),
  sourceLang: $('sourceLang'),
  targetLang: $('targetLang'),
  sourceLangName: $('sourceLangName'),
  targetLangName: $('targetLangName'),
  swapBtn: $('swapBtn'),
  sourceText: $('sourceText'),
  sourceOverlay: $('sourceOverlay'),
  phraseLed: $('phraseLed'),
  statusLabel: $('statusLabel'),
  detectedLabel: $('detectedLabel'),
  clearInputBtn: $('clearInputBtn'),
  errorBanner: $('errorBanner'),
  resultBlock: $('resultBlock'),
  resultText: $('resultText'),
  copyResultBtn: $('copyResultBtn'),
  resultRomanized: $('resultRomanized'),
  translationNote: $('translationNote'),
  viewTranslate: $('view-translate'),
  viewHistory: $('view-history'),
  viewSettings: $('view-settings'),
  historyList: $('historyList'),
  historyEmpty: $('historyEmpty'),
  historyNoResults: $('historyNoResults'),
  searchInput: $('searchInput'),
  clearAllBtn: $('clearAllBtn'),
  phraseGapInput: $('phraseGapInput'),
  phraseGapValue: $('phraseGapValue'),
  themeDarkBtn: $('themeDarkBtn'),
  themeLightBtn: $('themeLightBtn'),
  tabBtns: Array.from(document.querySelectorAll('.tab-btn[data-target]')),
  toast: $('toast'),
  versionTag: $('versionTag'),
  langSheet: $('langSheet'),
  offlineBtn: $('offlineBtn'),
  offlineLabel: $('offlineLabel'),
  offlineSheet: $('offlineSheet'),
  offlineSettings: $('offlineSettings'),
  offlinePackList: $('offlinePackList'),
  offlineUsage: $('offlineUsage'),
  problemLogSummary: $('problemLogSummary'),
  problemLogCopyBtn: $('problemLogCopyBtn'),
  problemLogShareBtn: $('problemLogShareBtn'),
  problemLogClearBtn: $('problemLogClearBtn'),
};

const LAST_TARGET_KEY = 'lt_last_target';
const RECENT_LANGUAGES_KEY = 'lt_recent_languages';
const MAX_RECENT_LANGUAGES = 8;
// The dropdowns show a short list, not all ~50 languages: downloaded ones
// first, then a few recently used, then these. "More languages…" at the
// bottom opens the full, searchable list (#langSheet).
const POPULAR_LANGUAGES = ['en', 'es', 'fr', 'de', 'zh', 'pt'];
const MAX_RECENT_SHOWN = 4;
const MORE_LANGUAGES = '__more';
const OFFLINE_PACKS_KEY = 'lt_offline_packs'; // written by js/offline/storage.js
// Which languages this deploy can download for offline use, as the offline
// module last reported it — so the lists can mark them on the next launch
// before that module has loaded.
const OFFLINE_AVAILABLE_KEY = 'lt_offline_available';
// Never offered, whatever a server's language list says: constructed and
// dead languages nobody needs from a phrase translator (asked for in
// v3.1.4: "remove daft languages like esperanto").
const EXCLUDED_LANGUAGES = new Set(['eo', 'ia', 'ie', 'io', 'vo', 'jbo', 'tok', 'la']);

let languages = [];
let languageNames = new Map();
let allEntries = [];
let toastTimer = null;

// ---------- Toast ----------

function showToast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2200);
}

// ---------- Tabs ----------

function activateTab(target) {
  el.tabBtns.forEach((btn) => {
    const active = btn.dataset.target === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  el.viewTranslate.hidden = target !== 'translate';
  el.viewHistory.hidden = target !== 'history';
  el.viewSettings.hidden = target !== 'settings';
  if (target === 'settings') renderProblemLogSummary();
  el.views.scrollTop = 0;
}

el.tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => activateTab(btn.dataset.target));
});
el.views = document.querySelector('.views');

// ---------- Collapsible language row ----------

el.langToggleBtn.addEventListener('click', () => {
  const expanded = el.langToggleBtn.getAttribute('aria-expanded') !== 'false';
  el.langToggleBtn.setAttribute('aria-expanded', String(!expanded));
  el.langToggleBtn.setAttribute('aria-label', expanded ? 'Show language selectors' : 'Hide language selectors');
  el.langRow.hidden = expanded;
});

// ---------- Languages ----------

function computeFallbackTarget() {
  const lastTarget = localStorage.getItem(LAST_TARGET_KEY);
  if (lastTarget && languageNames.has(lastTarget)) return lastTarget;
  const browserLang = (navigator.language || 'en').slice(0, 2);
  if (browserLang !== 'en' && languages.some((l) => l.code === browserLang)) return browserLang;
  if (languages.some((l) => l.code === 'es')) return 'es';
  return languages[0] ? languages[0].code : 'en';
}

// ---------- Most-recently-used language ordering ----------

function getRecentLanguages() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_LANGUAGES_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch (_) {
    return [];
  }
}

// Bumps each given code to the front of the MRU list (most recent last
// argument wins the #1 spot), deduped, capped so the list doesn't grow
// forever. 'auto' is never a real language pick, so it's never recorded.
function recordRecentLanguages(...codes) {
  const recent = getRecentLanguages();
  for (const code of codes) {
    if (!code || code === 'auto') continue;
    const existingIndex = recent.indexOf(code);
    if (existingIndex !== -1) recent.splice(existingIndex, 1);
    recent.unshift(code);
  }
  localStorage.setItem(RECENT_LANGUAGES_KEY, JSON.stringify(recent.slice(0, MAX_RECENT_LANGUAGES)));
}

// Languages with an offline pack on this device, read straight from the
// record js/offline/storage.js keeps, so the first render (before the
// offline module has loaded) already lists them at the top.
function downloadedLanguages() {
  let packs = {};
  try { packs = JSON.parse(localStorage.getItem(OFFLINE_PACKS_KEY) || '{}') || {}; } catch (_) { /* none */ }
  return Object.keys(packs).filter((c) => languageNames.has(c) && c !== 'auto').sort(byLanguageName);
}

// Languages that can be downloaded for offline use on this deploy (not
// necessarily downloaded yet). English is the other half of every pack.
function offlineAvailableLanguages() {
  let codes = null;
  if (offline) {
    try { codes = offline.downloadableLanguages(); } catch (_) { codes = null; }
  }
  if (!codes || !codes.length) {
    try { codes = JSON.parse(localStorage.getItem(OFFLINE_AVAILABLE_KEY) || '[]'); } catch (_) { codes = []; }
  }
  return new Set(Array.isArray(codes) ? codes : []);
}

// The offline module reported its catalogue (or a pack changed): remember
// what can be downloaded for the next launch and redraw the lists.
function onOfflineLanguagesChanged() {
  try {
    const codes = offline.downloadableLanguages();
    if (codes.length) localStorage.setItem(OFFLINE_AVAILABLE_KEY, JSON.stringify(codes));
  } catch (_) { /* cosmetic */ }
  setLanguages(currentSource(), currentTarget());
}

function byLanguageName(a, b) {
  return (languageNames.get(a) || a).localeCompare(languageNames.get(b) || b);
}

// The short list one dropdown shows, as [label, codes] groups. The
// currently selected language is always in it (added to Recent if it
// wouldn't otherwise be), so the select can always show its own value.
function shortListGroups(selected) {
  const seen = new Set();
  const take = (codes, limit = Infinity) => {
    const picked = codes.filter((c) => languageNames.has(c) && c !== 'auto' && !seen.has(c)).slice(0, limit);
    picked.forEach((c) => seen.add(c));
    return picked;
  };
  const downloaded = take(downloadedLanguages());
  const recent = take(getRecentLanguages(), MAX_RECENT_SHOWN);
  if (selected && selected !== 'auto' && languageNames.has(selected) && !seen.has(selected)) {
    recent.unshift(selected);
    seen.add(selected);
  }
  const popular = take(POPULAR_LANGUAGES);
  return [['Downloaded', downloaded], ['Recent', recent], ['Popular', popular]].filter(([, codes]) => codes.length);
}

// A native <option> can only hold text, so a language that can be
// downloaded (but isn't yet) carries a download emoji after its name — an
// icon, not a word (v3.1.5: "instead of saying downloadable… put an icon").
// The closed dropdown's face shows the plain name (updateLanguageFaces()).
const DOWNLOADABLE_MARK = '\u2B07\uFE0F'; // ⬇️
function shortListHtml(selected, withAuto) {
  const available = offlineAvailableLanguages();
  const downloaded = new Set(downloadedLanguages());
  const option = (c) => {
    const name = languageNames.get(c);
    const label = available.has(c) && !downloaded.has(c) ? `${name}  ${DOWNLOADABLE_MARK}` : name;
    return `<option value="${c}">${escapeHtml(label)}</option>`;
  };
  let html = withAuto ? '<option value="auto">Detect language</option>' : '';
  for (const [label, codes] of shortListGroups(selected)) {
    html += `<optgroup label="${label}">${codes.map(option).join('')}</optgroup>`;
  }
  return `${html}<option value="${MORE_LANGUAGES}">More languages…</option>`;
}

function renderLanguageOptions(list) {
  const kept = list.filter((l) => !EXCLUDED_LANGUAGES.has(l.code));
  languages = [...kept].sort((a, b) => a.name.localeCompare(b.name));
  languageNames = new Map(kept.map((l) => [l.code, l.name]));
  languageNames.set('auto', 'Detect language');
}

// Rebuilds both short lists around the given selection and selects it.
// Every path that changes a language goes through here, because a select
// can only show a value it has an option for.
function setLanguages(source, target) {
  el.sourceLang.innerHTML = shortListHtml(source, true);
  el.targetLang.innerHTML = shortListHtml(target, false);
  el.sourceLang.value = source;
  el.targetLang.value = target;
  el.sourceLang.dataset.value = source;
  el.targetLang.dataset.value = target;
  updateLanguageFaces();
}

// The dropdowns are invisible native <select>s laid over a styled face
// (so tapping still opens the phone's own picker); the face shows the
// selected language's plain name.
function updateLanguageFaces() {
  el.sourceLangName.textContent = languageNames.get(currentSource()) || '';
  el.targetLangName.textContent = languageNames.get(currentTarget()) || '';
}

const currentSource = () => el.sourceLang.dataset.value || el.sourceLang.value;
const currentTarget = () => el.targetLang.dataset.value || el.targetLang.value;

// First-ever render on launch: source always starts on English, target
// restores the last-used one (or a sensible guess).
function applyLanguageDefaults() {
  setLanguages(languageNames.has('en') ? 'en' : 'auto', computeFallbackTarget());
}

// Re-rendering the option list later (background upgrade from the live
// server list, a pack downloaded or removed, a new recent language)
// shouldn't yank the language the user is already looking at out from
// under them.
function refreshLanguageOptions(list) {
  const prevSource = currentSource();
  const prevTarget = currentTarget();
  renderLanguageOptions(list);
  const source = languageNames.has(prevSource) ? prevSource : (languageNames.has('en') ? 'en' : 'auto');
  const target = languageNames.has(prevTarget) && prevTarget !== 'auto' ? prevTarget : computeFallbackTarget();
  setLanguages(source, target);
  notifyOfflinePairChange(); // the live list's codes can differ, so the pair itself may have changed
}

// ---------- Full language list (#langSheet) ----------
//
// Opened by "More languages…". A bottom sheet with every language, a search
// box, and sections that say what works offline: "Downloaded", "Can be
// downloaded" (asked for in v3.1.4: "only some languages support download…
// it needs to indicate in the list those that can be downloaded"), then
// everything else, A–Z within each. Picking one selects it (and records it
// as recent, so it's in the short list next time).
const ICON_TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.2l-3.5-3.5L4 14.2l5 5 11-11-1.4-1.4z"/></svg>';
const ICON_CLOUD = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/></svg>';
const ICON_SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 5L20.49 19l-5-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z"/></svg>';

function openLanguageSheet(kind) {
  const sheet = el.langSheet;
  const selected = kind === 'source' ? currentSource() : currentTarget();
  const downloaded = new Set(downloadedLanguages());
  const available = offlineAvailableLanguages();
  sheet.textContent = '';

  const panel = document.createElement('div');
  panel.className = 'lang-sheet-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'langSheetTitle');

  const grip = document.createElement('div');
  grip.className = 'sheet-grip';
  grip.setAttribute('aria-hidden', 'true');

  const head = document.createElement('div');
  head.className = 'lang-sheet-head';
  const title = document.createElement('p');
  title.id = 'langSheetTitle';
  title.className = 'lang-sheet-title';
  title.textContent = kind === 'source' ? 'Translate from' : 'Translate to';
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'text-btn';
  done.textContent = 'Done';
  done.dataset.testid = 'lang-sheet-close';
  head.append(title, done);

  const searchWrap = document.createElement('label');
  searchWrap.className = 'lang-sheet-search-wrap';
  searchWrap.innerHTML = ICON_SEARCH;
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'lang-sheet-search';
  search.placeholder = 'Search languages';
  search.autocomplete = 'off';
  search.setAttribute('aria-label', 'Search languages');
  search.dataset.testid = 'lang-sheet-search';
  searchWrap.appendChild(search);

  const list = document.createElement('ul');
  list.className = 'lang-sheet-list';
  list.dataset.testid = 'lang-sheet-list';

  const addSection = (label, hint) => {
    const li = document.createElement('li');
    li.className = 'lang-sheet-section';
    li.dataset.section = 'true';
    li.innerHTML = `<span>${escapeHtml(label)}</span>${hint ? `<small>${escapeHtml(hint)}</small>` : ''}`;
    list.appendChild(li);
  };
  const addItem = (code, name) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lang-sheet-item';
    btn.dataset.code = code;
    btn.dataset.testid = `lang-option-${code}`;
    if (code === selected) btn.setAttribute('aria-current', 'true');
    const label = document.createElement('span');
    label.className = 'lang-sheet-name';
    label.textContent = name;
    btn.appendChild(label);
    if (downloaded.has(code)) {
      const badge = document.createElement('span');
      badge.className = 'lang-sheet-badge';
      badge.innerHTML = ICON_TICK;
      badge.appendChild(document.createTextNode('Downloaded'));
      btn.appendChild(badge);
    } else if (available.has(code)) {
      const icon = document.createElement('span');
      icon.className = 'lang-sheet-offline';
      icon.dataset.testid = 'lang-downloadable';
      icon.title = 'Can be downloaded for offline use';
      icon.innerHTML = ICON_CLOUD;
      btn.appendChild(icon);
    }
    li.appendChild(btn);
    list.appendChild(li);
  };

  if (kind === 'source') addItem('auto', 'Detect language');
  const isDownloaded = (l) => downloaded.has(l.code);
  const isAvailable = (l) => !downloaded.has(l.code) && available.has(l.code);
  const rest = (l) => !downloaded.has(l.code) && !available.has(l.code);
  if (languages.some(isDownloaded)) {
    addSection('Downloaded', 'Ready offline');
    languages.filter(isDownloaded).forEach((l) => addItem(l.code, l.name));
  }
  if (languages.some(isAvailable)) {
    addSection('Can be downloaded', 'For use offline');
    languages.filter(isAvailable).forEach((l) => addItem(l.code, l.name));
  }
  addSection(downloaded.size || available.size ? 'Online only' : 'All languages');
  languages.filter(rest).forEach((l) => addItem(l.code, l.name));

  const close = () => {
    sheet.hidden = true;
    sheet.textContent = '';
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  done.addEventListener('click', close);
  sheet.onclick = (e) => { if (e.target === sheet) close(); };
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    // Filter the languages, then hide any section left with none showing.
    let section = null;
    let shown = 0;
    const settle = () => { if (section) section.hidden = shown === 0; };
    for (const li of list.children) {
      if (li.dataset.section) { settle(); section = li; shown = 0; continue; }
      const name = li.querySelector('.lang-sheet-name').textContent.toLowerCase();
      li.hidden = Boolean(q) && !name.includes(q);
      if (!li.hidden) shown += 1;
    }
    settle();
  });
  list.addEventListener('click', (e) => {
    const btn = e.target.closest('.lang-sheet-item');
    if (!btn) return;
    close();
    const code = btn.dataset.code;
    if (kind === 'source') setLanguages(code, currentTarget());
    else setLanguages(currentSource(), code);
    onLangChange(code);
  });

  panel.append(grip, head, searchWrap, list);
  sheet.appendChild(panel);
  sheet.hidden = false;
  // Bring the current language into view by scrolling the list itself
  // (scrollIntoView could also scroll the page behind the sheet on iOS).
  const current = list.querySelector('[aria-current="true"]');
  if (current) list.scrollTop = Math.max(0, current.parentElement.offsetTop - list.clientHeight / 2);
}

// Only the target language is remembered across launches — source always
// resets to English on load (see populateLanguageSelects).
function persistLanguageChoice() {
  localStorage.setItem(LAST_TARGET_KEY, el.targetLang.value);
}

// Split so changing the target doesn't also bump "English" to recent (it's
// the source almost all the time) — that would crowd out the far more
// useful "recently used target" signal with a language that's barely a
// meaningful signal at all.
function onLangChange(changedCode) {
  diag.log('language-change', { source: currentSource(), target: currentTarget() });
  persistLanguageChoice();
  recordRecentLanguages(changedCode);
  refreshLanguageOptions(languages); // re-sort with the freshly-updated recency ranks
  notifyOfflinePairChange();
  clearTimeout(debounceTimer);
  runTranslate();
}

// "More languages…" isn't a language: put the select back on what it
// showed and open the full list instead.
function onSelectChange(select, kind) {
  if (select.value === MORE_LANGUAGES) {
    select.value = select.dataset.value;
    openLanguageSheet(kind);
    return;
  }
  select.dataset.value = select.value;
  onLangChange(select.value);
}

el.sourceLang.addEventListener('change', () => onSelectChange(el.sourceLang, 'source'));
el.targetLang.addEventListener('change', () => onSelectChange(el.targetLang, 'target'));

el.swapBtn.addEventListener('click', () => {
  if (currentSource() === 'auto') {
    showToast("Can't swap while using Detect language");
    return;
  }
  const s = currentSource();
  const t = currentTarget();
  setLanguages(t, s);

  const hadResult = !el.resultBlock.hidden;
  // The current phrase, not the whole hidden transcript — that's what
  // produced the shown result, and it's what the box appears to contain.
  const srcVal = getCurrentPhraseText();
  const resVal = el.resultText.textContent;
  if (hadResult) {
    el.sourceText.value = resVal;
    syncInputTracking();
    el.resultText.textContent = srcVal;
    fitResultFontSize(srcVal);
    el.resultRomanized.hidden = true;
    el.translationNote.hidden = true;
  }
  toggleClearButton();
  persistLanguageChoice();
  recordRecentLanguages(t, s);
  refreshLanguageOptions(languages);
  notifyOfflinePairChange();
});

// ---------- Copy translated text ----------

el.copyResultBtn.addEventListener('click', async () => {
  const text = el.resultText.textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied');
  } catch (err) {
    showToast('Could not copy');
  }
});

// ---------- Input handling ----------

function toggleClearButton() {
  el.clearInputBtn.hidden = getCurrentPhraseText().length === 0;
}

// ---------- Dictation phrase splitting ----------
//
// Dictation via the iOS keyboard's mic types straight into the focused
// field, so without help a whole day's worth of separate things you say
// would pile up into one ever-growing block instead of each
// pause-separated thing becoming its own translation.
//
// SIX designs were tried before this one, and the single most important
// thing learned from them: **any** write to `sourceText.value` (or its
// selection) while the mic session may still be live disrupts iOS's
// dictation engine — a stall of up to a minute, the app appearing to
// stop, or a ~10s lag before the next phrase catches up. That held true
// for a synchronous write, a `setTimeout(0)` one, a 700ms-debounced one,
// a `.select()` instead of a write, and even a write performed only
// after several seconds of confirmed silence. A multi-second pause
// between sentences is NOT the same thing as the dictation session
// having ended, so "wait until it's quiet, then write" is not a safe
// strategy — there is no safe moment to write while the mic is on.
// The one design that did NOT disrupt dictation was the one that never
// wrote to the field at all. Its only flaw was cosmetic: the box grew
// into a visible running transcript instead of ever looking like it
// reset for a new phrase.
//
// So: keep the engine that works, and fix the appearance separately.
// `sourceText.value` is never rewritten here — dictation appends to it
// freely for the whole session. `committedWordCount` is a plain JS
// number marking where the current phrase starts inside that value, and
// `#sourceOverlay` (see renderSourceOverlay() below) paints ONLY the
// text from that point onward over the top of the field, whose own
// text is transparent. Visually the box holds exactly the current
// phrase; underneath, the field iOS is dictating into is never touched.
//
// The offset advances in the `input` handler at the moment the first
// chunk of a NEW phrase lands (a real pause elapsed AND the value grew)
// — deliberately NOT on the idle timer. That ordering is the whole
// point: during the pause the offset is unchanged, so the phrase you
// just said stays on screen; the instant you start saying something new
// the offset jumps and the box shows only the new words. Cleared first,
// then filled — with no write to the field to make it happen.
//
// The boundary is recorded as a LENGTH (`previousValue.length`), never by
// matching the old phrase's characters, so iOS retroactively editing the
// old phrase's tail (e.g. swapping its trailing space for a period once
// a new sentence starts) can't make this silently do nothing. Any
// leading separator left at the cut is skipped when slicing.
//
// There's no way to distinguish dictation from manual typing at the
// input-event level, so someone who manually pauses mid-thought past the
// threshold and keeps typing the same sentence will also have the
// earlier part drop out of view — a real, accepted tradeoff, not a bug.
let lastInputAt = Date.now();
let lastInputValue = '';
// How many words at the START of the field belong to phrases already
// finished — deliberately a WORD COUNT, not a character offset. When
// dictation is switched off, iOS commits its final transcript by
// clearing the field and refilling it with the whole session's text (and
// re-punctuating it on the way). A character offset does not survive
// that: the empty value clamps it to 0, the refill arrives with no
// previous value to measure against, and every phrase said all session
// reappears at once. A word count survives it — the same words are still
// there in the same order, whatever happened to the spacing and
// punctuation around them.
let committedWordCount = 0;
// The exact text as of the last commit, when it's still known precisely
// — see getPhraseStart() below. Cleared (`''`) whenever only the
// word-count fallback should be trusted.
let committedPrefixSnapshot = '';
// Set when a pause elapsed but the event that crossed it carried only a
// separator; holds the text the finished phrase ended at until the new
// phrase's first real character arrives.
let pendingBoundaryValue = null;

const PHRASE_SEPARATOR_RE = /[\s.,!?;:]/;

function countWords(text) {
  const words = text.match(/\S+/g);
  return words ? words.length : 0;
}

// Index just past the last committed word, or -1 if the field no longer
// holds that many words at all.
function committedPrefixEnd() {
  const full = el.sourceText.value;
  if (committedWordCount <= 0) return 0;

  const wordRe = /\S+/g;
  let seen = 0;
  let match;
  while ((match = wordRe.exec(full)) !== null) {
    if (++seen === committedWordCount) return match.index + match[0].length;
  }
  return -1;
}

// Where the visible phrase actually begins.
//
// Two mechanisms, in order of preference:
//
// 1. `committedPrefixSnapshot` — the exact old text as of the moment a
//    boundary was last set. As long as the field still starts with that
//    exact string (true for the whole common case: dictation has done
//    nothing but append since then), this is precise down to the
//    character, which matters because word-counting alone cannot be:
//    if dictation ever glues a new phrase's first word directly onto
//    the old phrase's last word with no separating space (observed on a
//    real device), the two merge into a single `\S+` token and no
//    amount of counting whole words can split it back apart — the
//    result was a permanent, compounding bug where every phrase from
//    that point on stayed fused to the tail of the one before it. The
//    snapshot sidesteps the problem entirely: it doesn't need to
//    *discover* the boundary by re-scanning, it already knows.
// 2. `committedWordCount` — used only once the snapshot no longer
//    matches, which happens after a REWRITE (see the 'input' listener):
//    switching dictation off makes iOS re-punctuate/re-capitalize the
//    whole session, so the exact snapshot string is gone, but the same
//    words are still there in the same order — a word count survives
//    that swap where an exact string or a character offset can't.
function getPhraseStart() {
  const full = el.sourceText.value;

  if (committedPrefixSnapshot && full.startsWith(committedPrefixSnapshot)) {
    let i = committedPrefixSnapshot.length;
    while (i < full.length && PHRASE_SEPARATOR_RE.test(full[i])) i++;
    return i;
  }

  // end <= 0 means fewer words are present than we'd committed — the
  // field was replaced or deleted down past the boundary, so there's no
  // committed prefix left to skip and whatever remains is the current
  // phrase. (Without this, typing a fresh short phrase after clearing by
  // hand would render as an empty box.)
  const end = committedPrefixEnd();
  if (end <= 0) return 0;

  let i = end;
  while (i < full.length && PHRASE_SEPARATOR_RE.test(full[i])) i++;
  return i;
}

// The only text this app treats as "what the user is asking to
// translate" — everything before it is a previous phrase that's already
// been translated and saved to history.
function getCurrentPhraseText() {
  return el.sourceText.value.slice(getPhraseStart());
}

// Paints the current phrase (and a caret) over the transparent-text
// textarea, so the box looks like it contains only that phrase.
function renderSourceOverlay() {
  const overlay = el.sourceOverlay;
  const start = getPhraseStart();
  const phrase = el.sourceText.value.slice(start);
  const focused = document.activeElement === el.sourceText;

  overlay.textContent = '';

  if (!phrase) {
    if (focused) overlay.appendChild(makeCaret());
    const placeholder = document.createElement('span');
    placeholder.className = 'source-overlay-placeholder';
    placeholder.textContent = el.sourceText.placeholder;
    overlay.appendChild(placeholder);
    return;
  }

  // Map the real caret into the visible phrase so tapping mid-text still
  // puts the drawn caret where typing will actually land.
  const caretAt = Math.max(0, Math.min(el.sourceText.selectionStart - start, phrase.length));
  overlay.appendChild(document.createTextNode(phrase.slice(0, caretAt)));
  const caret = focused ? overlay.appendChild(makeCaret()) : null;
  overlay.appendChild(document.createTextNode(phrase.slice(caretAt)));

  // The overlay scrolls independently of the textarea (whose own scroll
  // tracks the full hidden transcript, not what's drawn here) — keep the
  // caret in view the way a real field would.
  if (!caret) {
    overlay.scrollTop = 0;
    return;
  }
  const top = caret.offsetTop;
  const bottom = top + caret.offsetHeight;
  if (bottom > overlay.scrollTop + overlay.clientHeight) {
    overlay.scrollTop = bottom - overlay.clientHeight;
  } else if (top < overlay.scrollTop) {
    overlay.scrollTop = top;
  }
}

function makeCaret() {
  const caret = document.createElement('span');
  caret.className = 'source-overlay-caret';
  return caret;
}

// Red while the current phrase has text and the pause threshold hasn't
// elapsed since the last keystroke/dictated chunk (more speech now would
// extend it); green once it has, or whenever the box looks empty. Hidden
// entirely when the feature is off (see getPhraseGapMs()). Polled on an
// interval rather than only on 'input' because the red→green transition
// happens passively as time passes, with no event of its own to react
// to. Note this only READS state — unlike an earlier design, it never
// touches the field or advances the boundary.
function updatePhraseLed() {
  const disabled = !Number.isFinite(getPhraseGapMs());
  el.phraseLed.hidden = disabled;
  if (disabled) return;
  const hasText = getCurrentPhraseText().trim().length > 0;
  const ready = !hasText || (Date.now() - lastInputAt) >= getPhraseGapMs();
  el.phraseLed.classList.toggle('is-ready', ready);
}
setInterval(updatePhraseLed, 250);

// Call after any PROGRAMMATIC change to sourceText.value (the clear
// button, restoring a history entry, swap) — those don't fire a real
// 'input' event, so without this the pause-tracking would compare the
// next real keystroke/dictated chunk against a stale snapshot. Each of
// them also replaces the field's whole content, so the boundary resets
// to 0: the new value counts as one fresh phrase. These are all explicit
// user taps, not dictation-time writes, so they're safe.
function syncInputTracking() {
  lastInputAt = Date.now();
  lastInputValue = el.sourceText.value;
  committedWordCount = 0;
  committedPrefixSnapshot = '';
  pendingBoundaryValue = null;
  renderSourceOverlay();
}

el.sourceText.addEventListener('input', () => {
  const value = el.sourceText.value;

  // iOS dictation has been observed firing 'input' events that don't
  // actually change the value (cursor/selection housekeeping, duplicate
  // interim commits). Treating those as real activity would reset
  // lastInputAt a moment before the *real* next dictated chunk arrived,
  // making the pause look shorter than it really was. Only a genuine
  // value change counts as activity.
  if (value === lastInputValue) return;

  const now = Date.now();
  const gap = now - lastInputAt;
  const previousValue = lastInputValue;
  lastInputAt = now;
  lastInputValue = value;

  // Live dictation and typing only ever APPEND to the end of the field.
  // Switching dictation off is different in kind: iOS throws away what
  // was there and re-commits the whole session, re-punctuated and
  // recapitalised (sometimes as a clear followed by a refill, sometimes
  // as one replacement). Those rewrites must never be read as "a new
  // phrase started" — nothing new was said — so they're handled
  // separately below and can only ever RE-ANCHOR the phrase already on
  // screen, never create a boundary.
  const isAppend = previousValue !== '' && value.startsWith(previousValue);

  if (isAppend) {
    // Require real content in what arrived, not just punctuation: iOS
    // tacking a final "." or "?" onto the last phrase is not the start
    // of a new one, and treating it as one would blank the box at
    // exactly the moment dictation stops.
    const added = value.slice(previousValue.length);
    const addedRealContent = /[^\s.,!?;:]/.test(added);
    let boundaryJustSet = false;

    if (gap >= getPhraseGapMs()) {
      // A real pause just elapsed. Everything already in the field
      // belongs to the finished phrase — but only actually cut once
      // real content shows up. If the pause-crossing event carried
      // nothing but a separator (dictation and typing both routinely
      // deliver the leading space of a new phrase on its own), hold the
      // cut as pending: by the time the first real word lands the gap
      // is milliseconds and would no longer look like a boundary at all.
      if (addedRealContent) {
        committedWordCount = countWords(previousValue);
        committedPrefixSnapshot = previousValue;
        boundaryJustSet = true;
      } else pendingBoundaryValue = previousValue;
    } else if (pendingBoundaryValue !== null && addedRealContent) {
      // The real content the pause was waiting for.
      committedWordCount = countWords(pendingBoundaryValue);
      committedPrefixSnapshot = pendingBoundaryValue;
      pendingBoundaryValue = null;
      boundaryJustSet = true;
    }
    if (addedRealContent) pendingBoundaryValue = null;

    // New text arrived, yet the last committed word now runs to the very
    // end of the field: the boundary MIGHT be stale because those
    // characters merged into it (backspacing into a committed word, then
    // typing on) — hand that word back to the current phrase, otherwise
    // typing would go invisible, since the overlay would have nothing
    // left to draw. But this exact same shape (a word-token that
    // happens to run to the end of the string) is ALSO produced by a
    // brand-new phrase whose first character glued onto the old
    // phrase's last word with no separator at all — a real, confirmed
    // case on real dictation, where the boundary above was JUST
    // (correctly) set in THIS event. The two are indistinguishable from
    // this check alone, so `boundaryJustSet` is the tiebreaker: only run
    // this when the count is something OLDER than this event decided —
    // never immediately after freshly cutting a new phrase, or a
    // same-tick "new phrase" would be mistaken for stale backspill and
    // its own boundary word would be handed right back, permanently
    // gluing every phrase from then on to the tail of the one before it.
    // Tested against committedPrefixEnd() rather than getPhraseStart()
    // on purpose: when a new phrase opens with a space the phrase really
    // is empty for that one keystroke, and skipping separators first
    // would misread that as staleness and leak the previous word back
    // into every phrase.
    if (!boundaryJustSet && committedPrefixEnd() === value.length) {
      committedWordCount = Math.max(0, countWords(value) - 1);
      // The exact-snapshot fast path in getPhraseStart() must not be
      // trusted here even if it happens to still match — we've just
      // admitted the count itself is an approximation for this tick, so
      // force the word-count fallback until the next clean transition
      // re-establishes a precise one.
      committedPrefixSnapshot = '';
    }
  }
  // A REWRITE (not an append) deliberately leaves committedWordCount
  // completely untouched — no attempt to guess or re-anchor anything.
  // This is what "switching dictation off shouldn't change what's on
  // screen" actually means in code: the word count still points at the
  // same words it did before, and since a rewrite only ever changes
  // surrounding punctuation/capitalization (never the words themselves
  // or their order), getPhraseStart() finds the exact same phrase in the
  // freshly-corrected text and the overlay just re-renders it, cleaned
  // up. Trying to be clever here — re-anchoring from the end, comparing
  // word counts before/after — was tried and caused its own visible
  // glitches on a real device; doing nothing is both simpler and correct.

  updatePhraseLed();
  toggleClearButton();
  renderSourceOverlay();
  scheduleTranslate();
});

// The drawn caret has to follow taps/arrow keys, not just typing.
document.addEventListener('selectionchange', () => {
  if (document.activeElement === el.sourceText) renderSourceOverlay();
});
el.sourceText.addEventListener('focus', renderSourceOverlay);
el.sourceText.addEventListener('blur', renderSourceOverlay);

// ---------- Keeping the input ready to type/dictate into ----------

// Focused on launch (and again whenever the app is brought back to the
// foreground, which for an installed PWA is the common "launch") so the
// keyboard and its mic button are one tap away rather than needing a tap
// on the field first. iOS only *opens* the software keyboard off a real
// user gesture, so this can't force it up by itself — but a focused
// field means the single tap that follows goes straight to the keyboard.
function focusSourceText() {
  if (!el.viewTranslate.hidden) el.sourceText.focus();
}

window.addEventListener('pageshow', focusSourceText);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) focusSourceText();
});

// ...and a tap on any dead space in the translate view counts as "I want
// to type here", so the keyboard comes up without having to hit the box
// itself. Anything actually interactive is left alone. Bound to 'click'
// rather than 'pointerdown' for two reasons: pointerdown runs before the
// browser settles focus, so it just gets overridden a moment later; and
// focusing inside a click handler is a genuine user gesture, which is
// the one thing iOS will actually open the software keyboard for.
document.addEventListener('click', (event) => {
  if (el.viewTranslate.hidden) return;
  if (event.target.closest('button, select, input, textarea, a, [tabindex], .tabbar, .offline-sheet, .lang-sheet')) return;
  // If the field is already focused (it is on launch — see `autofocus`
  // above), calling focus() again is a no-op: no focus CHANGE happens,
  // so iOS has nothing to raise the keyboard for, and the tap does
  // nothing visible. Bounce focus instead, so this gesture carries a
  // real blur→focus transition, which is what actually opens it.
  if (document.activeElement === el.sourceText) el.sourceText.blur();
  el.sourceText.focus();
});

el.clearInputBtn.addEventListener('click', () => {
  el.sourceText.value = '';
  syncInputTracking();
  toggleClearButton();
  el.sourceText.focus();
  scheduleTranslate();
});

// ---------- Translate (live — fires automatically as you type) ----------

let debounceTimer = null;
let translateToken = 0;

function setBusy(busy) {
  el.statusLabel.hidden = !busy;
}

function showError(message) {
  el.errorBanner.textContent = message;
  el.errorBanner.hidden = false;
}

function hideError() {
  el.errorBanner.hidden = true;
}

function scheduleTranslate() {
  armUpgradeTimer(); // any input pushes the background history upgrade back
  clearTimeout(debounceTimer);
  const value = getCurrentPhraseText();
  if (!value.trim()) {
    runTranslate(); // nothing to debounce — clear state right away
    return;
  }
  const atWordBoundary = WORD_BOUNDARY_RE.test(value);
  debounceTimer = setTimeout(runTranslate, atWordBoundary ? WORD_BOUNDARY_DEBOUNCE_MS : MID_WORD_DEBOUNCE_MS);
}

// Reuses a prior real translation from this device's own history when
// nothing else can reach the network — works for ANY language pair (not
// just ones with a bundled dictionary or downloaded neural model), since
// it's built from whatever you've actually translated online before,
// through whichever provider (Google, LibreTranslate, MyMemory) answered
// at the time. Exact match only (trimmed, case-insensitive) — this is a
// replay of a real translation, not a rephrasing, so partial/fuzzy
// matches would risk returning something for the wrong sentence. Searches
// newest-first so a since-corrected re-translation of the same text wins
// over an older one.
// Indexed for O(1) lookup rather than scanning allEntries: this is now
// consulted before every single translation (see runTranslate), not just
// on the offline fallback path, and a linear scan of a few thousand
// entries on every keystroke would itself become the slowdown.
const translationIndex = new Map();

function translationKey(source, target, text) {
  return `${source}|${target}|${text.trim().toLowerCase()}`;
}

function indexTranslation(entry) {
  translationIndex.set(translationKey(entry.sourceLang, entry.targetLang, entry.sourceText), entry);
}

function unindexTranslation(entry) {
  translationIndex.delete(translationKey(entry.sourceLang, entry.targetLang, entry.sourceText));
}

// Oldest first, so a newer re-translation of the same text overwrites an
// older one (allEntries is newest-first).
function rebuildTranslationIndex() {
  translationIndex.clear();
  for (let i = allEntries.length - 1; i >= 0; i--) indexTranslation(allEntries[i]);
}

function findHistoryMatch(source, target, text) {
  return translationIndex.get(translationKey(source, target, text)) || null;
}

// Only the dictionary fallback gets a note — that one is a real quality
// caveat the user needs (word-for-word, no grammar). Which server
// actually answered (Google vs. a fallback provider) used to be shown
// too, but that's plumbing, not something the user needs surfaced next
// to a translation that's already right there on screen — by request,
// removed. `provider`/`googleError` are still saved on history entries
// (see runTranslate()) in case that attribution is ever wanted again.
// On-device results pivoted through English (e.g. Bulgarian -> Spanish via
// two models) get a short note too: they're a real translation, but a
// two-step one, and the user deserves to know why wording may drift.
function describeTranslationSource(usedDictionary, provider, googleError, pivoted) {
  if (usedDictionary) return 'Offline word dictionary — approximate, not a full translation';
  if (pivoted) return 'Offline translation via English';
  return null;
}

// ---------- On-device (offline) translation hook-up ----------
//
// js/offline/index.js is imported lazily, after first paint, and every call
// into it goes through offlineCall() — if the module failed to load, or
// throws, the app behaves exactly as it did before offline packs existed.

let offline = null;
const ON_DEVICE_PROVIDERS = new Set(['native', 'bergamot']);
// Online + pair installed + engine warm: how long the network gets before
// the on-device result is shown (the network can still replace it).
const ONLINE_GRACE_MS = 600;
// Cached on-device history entries get ONE online re-translate per session,
// after this long without input.
const UPGRADE_IDLE_MS = 1500;
const RELOAD_DEFER_MAX_MS = 2 * 60 * 1000;

function offlineCall(fn, fallback) {
  if (!offline) return fallback;
  try {
    return fn(offline);
  } catch (err) {
    console.warn('[offline]', err);
    diag.warn('offline-call-failed', { error: err });
    return fallback;
  }
}

function isBenignOfflineError(err) {
  return Boolean(err && (err.benign || err.name === 'OfflineSuperseded'));
}

let pairChangeQueued = false;
// Every path that changes the language pair calls this (onLangChange, the
// swap button, restoreEntry, refreshLanguageOptions, and module load) —
// several can fire in one tick, so it's coalesced into one notification.
function notifyOfflinePairChange() {
  if (pairChangeQueued) return;
  pairChangeQueued = true;
  queueMicrotask(() => {
    pairChangeQueued = false;
    offlineCall((o) => o.onPairChange(el.sourceLang.value, el.targetLang.value));
  });
}

function loadOfflineModuleWhenIdle() {
  const load = () => {
    import('./offline/index.js')
      .then(async (mod) => {
        await mod.init({ languageName: (code) => languageNames.get(code) || code });
        offline = mod;
        mod.mountUi({
          button: el.offlineBtn,
          label: el.offlineLabel,
          sheet: el.offlineSheet,
          settingsSection: el.offlineSettings,
          settingsList: el.offlinePackList,
          settingsUsage: el.offlineUsage,
        }, {
          getPair: () => ({ source: el.sourceLang.value, target: el.targetLang.value }),
          showToast,
          showError,
          hideError,
          onReady: notifyOfflinePairChange,
          // A pack arrived or was removed: only the "Downloaded" group
          // changes, never the pair, so just redraw the lists. (Going
          // through refreshLanguageOptions would also re-trigger the
          // engine pre-warm next to the one onReady starts: two model
          // loads at once.)
          // Also called once the catalogue is known, so the lists can mark
          // the languages that can be downloaded.
          onPacksChanged: onOfflineLanguagesChanged,
        });
        notifyOfflinePairChange();
      })
      .catch((err) => {
        console.warn('[offline] unavailable:', err && err.message);
        diag.error('offline-module-failed', { error: err });
      });
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(load, { timeout: 2000 });
  else setTimeout(load, 300);
}

// ---------- Background upgrade of on-device history entries ----------

const upgradedThisSession = new Set();
let pendingUpgrade = null;
let upgradeTimer = null;

function scheduleUpgrade(entry, token) {
  if (entry.id == null || upgradedThisSession.has(entry.id)) return;
  pendingUpgrade = { entry, token };
  armUpgradeTimer();
}

function armUpgradeTimer() {
  clearTimeout(upgradeTimer);
  if (pendingUpgrade) upgradeTimer = setTimeout(runUpgrade, UPGRADE_IDLE_MS);
}

async function runUpgrade() {
  const job = pendingUpgrade;
  pendingUpgrade = null;
  if (!job) return;
  const { entry, token } = job;
  if (upgradedThisSession.has(entry.id) || api.isNetworkDown()) return;
  upgradedThisSession.add(entry.id);
  try {
    const result = await api.translateText({ text: entry.sourceText, source: entry.sourceLang, target: entry.targetLang });
    if (!ON_DEVICE_PROVIDERS.has(entry.provider)) return; // already replaced meanwhile
    if (result.translatedText === entry.translatedText) return;
    entry.translatedText = result.translatedText;
    entry.romanized = result.romanized || null;
    entry.provider = result.provider || null;
    entry.googleError = result.googleError || null;
    entry.pivoted = false;
    entry.upgradedAt = Date.now();
    await db.updateEntry(entry);
    indexTranslation(entry);
    renderHistory();
    if (token === translateToken) renderTranslation(entry, entry.sourceLang, entry.targetLang);
  } catch (err) {
    // Network still not usable — the on-device result stands.
  }
}

// ---------- Romanized line ----------
//
// Order (see romanizationFor in js/transliterate.js): exact on-device
// scheme for official alphabets → the provider's romanization saved with
// the translation → on-device approximation. If none of those can answer
// yet, fillRomanizationLater() tries the ones that need a fetch: the
// Chinese pinyin table, then (online) asking Google to romanize the text.
const romanizationAsked = new Map(); // `${lang}|${text}` -> Promise<string|null>

function showRomanized(target, translatedText, provided) {
  const romanized = romanizationFor(target, translatedText, provided);
  el.resultRomanized.textContent = romanized || '';
  el.resultRomanized.hidden = !romanized;
  if (!romanized && needsRomanization(translatedText)) fillRomanizationLater(target, translatedText);
}

async function fillRomanizationLater(target, text) {
  const key = `${target}|${text}`;
  if (!romanizationAsked.has(key)) {
    romanizationAsked.set(key, (async () => {
      if (await loadRomanizationData(target)) {
        const local = romanizationFor(target, text);
        if (local) return { value: local, fetched: false };
      }
      if (api.isNetworkDown()) return null;
      const fetched = await api.fetchRomanization(text, target);
      return fetched ? { value: fetched, fetched: true } : null;
    })().catch(() => null));
  }
  const got = await romanizationAsked.get(key);
  if (!got) { romanizationAsked.delete(key); return; } // try again next time it's shown
  // Still the result on screen? Then show it.
  if (!el.resultBlock.hidden && el.resultText.textContent === text && el.resultRomanized.hidden) {
    el.resultRomanized.textContent = got.value;
    el.resultRomanized.hidden = false;
  }
  // A fetched romanization can't be recomputed offline, so keep it with the
  // history entries for this translation.
  if (!got.fetched) return;
  let changed = false;
  for (const entry of allEntries) {
    if (entry.targetLang === target && entry.translatedText === text && !entry.romanized) {
      entry.romanized = got.value;
      changed = true;
      db.updateEntry(entry).catch(() => {});
    }
  }
  if (changed) renderHistory();
}

// ---------- Rendering a result ----------

function renderTranslation(result, source, target) {
  const { translatedText } = result;
  el.resultText.textContent = translatedText;
  fitResultFontSize(translatedText);
  el.resultBlock.hidden = false;
  // Non-Latin scripts (Bulgarian, Chinese, Hindi, Arabic, ...) show a
  // second, smaller romanized line underneath rather than replacing the
  // native script — readable without knowing the script, without hiding
  // what the translation actually says.
  showRomanized(target, translatedText, result.romanized || null);
  const note = describeTranslationSource(Boolean(result.usedDictionary), result.provider || null, result.googleError || null, Boolean(result.pivoted));
  el.translationNote.textContent = note || '';
  el.translationNote.hidden = !note;

  if (source === 'auto' && result.detectedLanguage) {
    const name = languageNames.get(result.detectedLanguage) || result.detectedLanguage;
    el.detectedLabel.textContent = `Detected: ${name}`;
    el.detectedLabel.hidden = false;
  } else {
    el.detectedLabel.hidden = true;
  }
}

function resultFromEntry(entry) {
  return {
    translatedText: entry.translatedText,
    detectedLanguage: entry.detectedLanguage || null,
    usedDictionary: Boolean(entry.usedDictionary),
    provider: entry.provider || null,
    googleError: entry.googleError || null,
    pivoted: Boolean(entry.pivoted),
    romanized: entry.romanized || null,
  };
}

function resultFromApi(r) {
  return {
    translatedText: r.translatedText,
    detectedLanguage: r.detectedLanguage || null,
    usedDictionary: false,
    provider: r.provider || null,
    googleError: r.googleError || null,
    pivoted: false,
    romanized: r.romanized || null,
  };
}

async function onDeviceResult(text, source, target) {
  if (!offline) throw new Error('Offline translation not loaded');
  const r = await offline.translateOnDevice({ text, source, target });
  return {
    translatedText: r.translatedText,
    detectedLanguage: r.detectedLanguage || null,
    usedDictionary: false,
    provider: r.provider,
    googleError: null,
    pivoted: Boolean(r.pivoted),
  };
}

// Every provider failed (or was skipped because the network is known to be
// down). Same order as always, with on-device slotted in before the
// dictionary: history replay, then on-device, then the word dictionary,
// then the original error.
async function fallbackAfterNetworkFailure(apiErr, text, source, target, { tryOnDevice = true } = {}) {
  const historyMatch = source !== 'auto' ? findHistoryMatch(source, target, text) : null;
  if (historyMatch) return resultFromEntry(historyMatch);
  if (tryOnDevice && offline) {
    try {
      return await onDeviceResult(text, source, target);
    } catch (err) {
      if (isBenignOfflineError(err)) throw err;
    }
  }
  if (source !== 'auto' && hasDictionary(source, target)) {
    const result = translateWithDictionary(text, source, target);
    return { translatedText: result.text, detectedLanguage: null, usedDictionary: true, provider: null, googleError: null, pivoted: false };
  }
  throw apiErr;
}

const settle = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Online, pair installed, engine warm: start both. The network gets
// ONLINE_GRACE_MS; past that the on-device result is shown while we keep
// waiting, and replaced if the network answers while it's still current.
async function raceNetworkWithDevice(token, text, source, target) {
  const net = settle(api.translateText({ text, source, target }));
  const dev = settle(onDeviceResult(text, source, target));
  const early = await Promise.race([net, delay(ONLINE_GRACE_MS).then(() => null)]);
  if (early && early.ok) return resultFromApi(early.value);

  if (!early) {
    let netSettled = false;
    net.then(() => { netSettled = true; });
    dev.then((d) => {
      if (d.ok && !netSettled && token === translateToken) {
        renderTranslation(d.value, source, target);
        setBusy(false);
      }
    });
    const n = await net;
    if (n.ok) return resultFromApi(n.value);
  }

  const n = early || (await net);
  const d = await dev;
  if (d.ok) return d.value;
  return fallbackAfterNetworkFailure(n.error, text, source, target, { tryOnDevice: false });
}

async function runTranslate() {
  const text = getCurrentPhraseText().trim();
  const source = el.sourceLang.value;
  const target = el.targetLang.value;

  if (!text) {
    translateToken += 1; // invalidate any in-flight request
    setBusy(false);
    hideError();
    el.resultBlock.hidden = true;
    el.detectedLabel.hidden = true;
    el.resultRomanized.hidden = true;
    el.translationNote.hidden = true;
    return;
  }

  const token = (translateToken += 1);
  hideError();

  // Instant local replay, BEFORE any network call. Anything this device
  // has already translated for this exact pair comes back with no
  // request at all — no round trip, no spinner, works with the network
  // off entirely. This is what makes the app get faster the more it's
  // used, and it covers the realistic dictation case well: re-saying the
  // same phrase, and every intermediate prefix of a phrase you're part
  // way through re-saying, is already indexed from last time.
  // (This used to run only as an offline fallback after the network had
  // already failed, which meant a phrase you'd said a hundred times
  // still cost a full round trip every time.)
  const cached = source !== 'auto' ? findHistoryMatch(source, target, text) : null;
  if (!cached) setBusy(true);

  try {
    let result;
    if (cached) {
      result = resultFromEntry(cached);
      // Saved on-device earlier: once the network's back, quietly fetch the
      // online translation once and upgrade the saved entry if it differs.
      if (ON_DEVICE_PROVIDERS.has(cached.provider) && !api.isNetworkDown()) scheduleUpgrade(cached, token);
    } else {
      const installed = source !== 'auto' && offlineCall((o) => o.readyFor(source, target), false);
      if (installed && api.isNetworkDown()) {
        // Network known to be down: straight to the on-device engine, no
        // provider timeout first. One background probe per 30 s notices
        // when the connection comes back.
        api.probeNetworkInBackground(text, source, target);
        try {
          result = await onDeviceResult(text, source, target);
        } catch (err) {
          if (isBenignOfflineError(err)) return;
          result = await fallbackAfterNetworkFailure(err, text, source, target, { tryOnDevice: false });
        }
      } else if (installed && offlineCall((o) => o.isWarm(source, target), false)) {
        result = await raceNetworkWithDevice(token, text, source, target);
      } else {
        // Exactly today's path; on-device only joins in once every
        // provider has failed.
        try {
          result = resultFromApi(await api.translateText({ text, source, target }));
        } catch (apiErr) {
          result = await fallbackAfterNetworkFailure(apiErr, text, source, target);
        }
      }
    }
    if (token !== translateToken) return; // superseded by newer input/language change

    renderTranslation(result, source, target);

    // Served from the local index — it's already in history, so don't
    // write a duplicate entry every time an old phrase is repeated.
    if (cached) return;

    const entry = {
      sourceText: text,
      translatedText: result.translatedText,
      sourceLang: source,
      targetLang: target,
      detectedLanguage: result.detectedLanguage || null,
      provider: result.provider || null,
      usedDictionary: Boolean(result.usedDictionary),
      pivoted: Boolean(result.pivoted),
      googleError: result.googleError || null,
      romanized: result.romanized || null,
      timestamp: Date.now(),
    };
    const id = await db.addEntry(entry);
    entry.id = id;
    allEntries.unshift(entry);
    indexTranslation(entry);
    renderHistory();
  } catch (err) {
    if (token !== translateToken) return;
    // A newer on-device request replaced this one — that one will render.
    if (isBenignOfflineError(err)) return;
    diag.warn('translate-failed', { source, target, chars: text.length, online: navigator.onLine, error: err });
    showError(err.message || 'Translation failed. Please try again.');
  } finally {
    if (token === translateToken) setBusy(false);
  }
}

// ---------- Adaptive result text size ----------

// Shrinks as the translation gets longer, so a full sentence still fits
// on screen alongside the keyboard instead of scrolling out of view.
function fitResultFontSize(text) {
  const len = text.length;
  let size = 22;
  if (len > 30) size = 20;
  if (len > 60) size = 18;
  if (len > 100) size = 16;
  if (len > 160) size = 14;
  if (len > 240) size = 12;
  el.resultText.style.fontSize = `${size}px`;
}

// ---------- History ----------

function formatTime(ts) {
  const date = new Date(ts);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = date.toDateString() === yesterday.toDateString();

  if (isToday) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (isYesterday) return 'Yesterday';
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString([], sameYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

function langLabel(code) {
  return (languageNames.get(code) || code || '').toString();
}

function historyRomanizedHtml(entry) {
  const romanized = romanizationFor(entry.targetLang, entry.translatedText, entry.romanized || null);
  return romanized ? `<p class="history-romanized">${escapeHtml(romanized)}</p>` : '';
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function buildHistoryItem(entry) {
  const li = document.createElement('li');
  li.className = 'history-item';
  li.dataset.id = String(entry.id);

  const srcLabel = entry.sourceLang === 'auto'
    ? (entry.detectedLanguage ? langLabel(entry.detectedLanguage) : 'Auto')
    : langLabel(entry.sourceLang);
  const tgtLabel = langLabel(entry.targetLang);

  li.innerHTML = `
    <div class="history-item-head">
      <span class="history-langs">${escapeHtml(srcLabel)} → ${escapeHtml(tgtLabel)}</span>
      <span class="history-time">${formatTime(entry.timestamp)}</span>
      <button class="history-delete" type="button" aria-label="Delete this translation">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 7h12l-1 14H7L6 7zm3-4h6l1 2h4v2H4V5h4l1-2zm1 6v9h1v-9h-1zm3 0v9h1v-9h-1z"/></svg>
      </button>
    </div>
    <p class="history-source">${escapeHtml(entry.sourceText)}</p>
    <p class="history-result">${escapeHtml(entry.translatedText)}</p>
    ${historyRomanizedHtml(entry)}
  `;

  li.querySelector('.history-delete').addEventListener('click', (e) => {
    e.stopPropagation();
    handleDelete(entry.id);
  });

  li.addEventListener('click', () => restoreEntry(entry));

  return li;
}

function renderHistory() {
  const query = el.searchInput.value.trim().toLowerCase();
  const filtered = query
    ? allEntries.filter((e) =>
        e.sourceText.toLowerCase().includes(query) ||
        e.translatedText.toLowerCase().includes(query))
    : allEntries;

  el.historyList.innerHTML = '';
  filtered.forEach((entry) => el.historyList.appendChild(buildHistoryItem(entry)));

  el.historyEmpty.hidden = allEntries.length !== 0;
  el.historyNoResults.hidden = !(allEntries.length > 0 && query && filtered.length === 0);
}

function restoreEntry(entry) {
  clearTimeout(debounceTimer);
  translateToken += 1; // invalidate any in-flight/pending translate

  setLanguages(
    languageNames.has(entry.sourceLang) ? entry.sourceLang : currentSource(),
    languageNames.has(entry.targetLang) ? entry.targetLang : currentTarget(),
  );
  persistLanguageChoice();
  // Record target unconditionally, but only record source when it's
  // something other than English — otherwise restoring history (which is
  // almost always en->something) would repeatedly crowd English into the
  // recent-target ranking the same way routine language switching would.
  recordRecentLanguages(entry.targetLang);
  if (entry.sourceLang !== 'en') recordRecentLanguages(entry.sourceLang);
  refreshLanguageOptions(languages);
  notifyOfflinePairChange();

  el.sourceText.value = entry.sourceText;
  syncInputTracking();
  toggleClearButton();
  el.resultText.textContent = entry.translatedText;
  fitResultFontSize(entry.translatedText);
  el.resultBlock.hidden = false;
  showRomanized(entry.targetLang, entry.translatedText, entry.romanized || null);
  const note = describeTranslationSource(Boolean(entry.usedDictionary), entry.provider || null, entry.googleError || null, Boolean(entry.pivoted));
  el.translationNote.textContent = note || '';
  el.translationNote.hidden = !note;
  hideError();

  if (entry.sourceLang === 'auto' && entry.detectedLanguage) {
    el.detectedLabel.textContent = `Detected: ${langLabel(entry.detectedLanguage)}`;
    el.detectedLabel.hidden = false;
  } else {
    el.detectedLabel.hidden = true;
  }

  activateTab('translate');
}

async function handleDelete(id) {
  await db.deleteEntry(id);
  const removed = allEntries.find((e) => e.id === id);
  allEntries = allEntries.filter((e) => e.id !== id);
  // Drop it from the instant-replay index too, or a deleted translation
  // would keep coming back from memory for the rest of the session.
  if (removed) unindexTranslation(removed);
  renderHistory();
}

el.clearAllBtn.addEventListener('click', async () => {
  if (allEntries.length === 0) return;
  if (!window.confirm('Delete all history? This cannot be undone.')) return;
  await db.clearAllEntries();
  allEntries = [];
  translationIndex.clear();
  renderHistory();
});

let searchDebounce = null;
el.searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(renderHistory, 120);
});

// ---------- Init ----------

// ---------- Problem log (Settings) ----------
//
// Explicitly requested: a record of what happened on the phone, kept on the
// device, that the user can hand over (Copy / Share) when something goes
// wrong. See js/diag.js — no typed text or translations are ever in it.

function renderProblemLogSummary() {
  if (!el.problemLogSummary) return;
  const c = diag.counts();
  el.problemLogSummary.textContent = c.total
    ? `${c.total} events${c.errors ? ` · ${c.errors} error${c.errors === 1 ? '' : 's'}` : ''}${c.warnings ? ` · ${c.warnings} warning${c.warnings === 1 ? '' : 's'}` : ''}. Kept on this phone only.`
    : 'Nothing recorded yet. Kept on this phone only.';
}

function initProblemLog() {
  if (!el.problemLogCopyBtn) return;
  renderProblemLogSummary();
  el.problemLogCopyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(diag.exportText());
      showToast('Problem log copied — paste it into a message');
    } catch (_) {
      showToast('Could not copy — try Share');
    }
  });
  if (navigator.share) {
    el.problemLogShareBtn.hidden = false;
    el.problemLogShareBtn.addEventListener('click', () => {
      navigator.share({ title: 'Translate app problem log', text: diag.exportText() }).catch(() => {});
    });
  }
  el.problemLogClearBtn.addEventListener('click', () => {
    diag.clear();
    renderProblemLogSummary();
    showToast('Problem log cleared');
  });
}

function initVersionTag() {
  if (el.versionTag) el.versionTag.textContent = `v${APP_VERSION}`;
}

function formatPhraseGapLabel(seconds) {
  return seconds <= 0 ? 'Off' : `${seconds.toFixed(1)}s`;
}

function initPhraseGapControl() {
  const raw = localStorage.getItem(PHRASE_GAP_KEY);
  const storedMs = raw === null ? null : Number(raw);
  const seconds = storedMs === null ? DEFAULT_PHRASE_GAP_MS / 1000 : (storedMs > 0 ? storedMs / 1000 : 0);
  el.phraseGapInput.value = String(seconds);
  el.phraseGapValue.textContent = formatPhraseGapLabel(seconds);
  el.phraseGapInput.addEventListener('input', () => {
    const value = Number(el.phraseGapInput.value);
    el.phraseGapValue.textContent = formatPhraseGapLabel(value);
    localStorage.setItem(PHRASE_GAP_KEY, String(Math.round(value * 1000)));
    updatePhraseLed();
  });
}

// Applied as early as possible (see the inline <script> in index.html's
// <head>, which sets the same attribute before first paint to avoid a
// flash of the wrong theme) — this just keeps it in sync afterward and
// handles the toggle buttons.
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f8fafc' : '#0f172a');
  el.themeDarkBtn.classList.toggle('active', theme === 'dark');
  el.themeLightBtn.classList.toggle('active', theme === 'light');
}

function initTheme() {
  const stored = localStorage.getItem(THEME_KEY);
  applyTheme(stored === 'light' ? 'light' : 'dark');
  el.themeDarkBtn.addEventListener('click', () => applyTheme('dark'));
  el.themeLightBtn.addEventListener('click', () => applyTheme('light'));
}

// Keeps the installed app in step with whatever is on GitHub: once a new
// service worker is active (a deploy changed sw.js), reload once so the
// page runs the new version instead of the saved copy it opened from.
//
// `clients.claim()` in sw.js fires `controllerchange` even the very first
// time this client is ever controlled (install, not update) — reloading
// on that would loop the very first visit, so that listener is only armed
// when a controller already existed at load time. The version check needs
// no such guard: a first install's worker is this page's own version.
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;

  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  const reloadOntoNewVersion = (why) => {
    if (reloaded) return;
    reloaded = true;
    diag.log('app-update-reload', { why, from: APP_VERSION });
    // Never yank the page out from under an offline-pack download or a
    // first model load — wait for it to finish (2 minutes at most).
    const started = Date.now();
    const reloadWhenIdle = () => {
      const busy = offlineCall((o) => o.isBusy(), false);
      if (busy && Date.now() - started < RELOAD_DEFER_MAX_MS) {
        setTimeout(reloadWhenIdle, 1000);
        return;
      }
      location.reload();
    };
    reloadWhenIdle();
  };

  // The app opens from the worker's saved copy (sw.js), so a new deploy
  // reaches an open page only through the worker: once a newer one is
  // active, this page is running the old files and reloads onto the new.
  // Asked rather than only waited for — WebKit can move the page to the
  // new worker without ever firing controllerchange (found in v3.1.3).
  // One reload per target version, so a mismatch can never loop.
  const checkActiveVersion = (reg) => {
    const worker = reg && reg.active;
    if (!worker || !('MessageChannel' in window)) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      const v = event.data && event.data.version;
      if (!v || v === APP_VERSION) return;
      if (sessionStorage.getItem('lt_reloaded_for') === v) return;
      sessionStorage.setItem('lt_reloaded_for', v);
      reloadOntoNewVersion(`active worker is ${v}`);
    };
    try { worker.postMessage({ type: 'version' }, [channel.port2]); } catch (_) { /* old worker without the handler */ }
  };

  const register = () => {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      const check = () => checkActiveVersion(reg);
      check();
      reg.update().then(check, () => {});
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'activated') check(); });
      });
      // An installed iPhone app usually resumes rather than relaunches:
      // look for a deploy then too.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().then(check, () => {});
      });
    }).catch(() => {});
  };

  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }

  // First install (no controller at load) must not reload: that page is
  // already the newest version.
  if (!hadController) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => reloadOntoNewVersion('controllerchange'));
}

async function init() {
  diag.install();
  initVersionTag();
  initProblemLog();
  initPhraseGapControl();
  initTheme();

  // Focused on launch so the on-screen keyboard (and its dictation mic
  // button) is ready with no tap needed first. iOS Safari generally only
  // opens the software keyboard following an actual user gesture, so
  // this may or may not actually pop the keyboard depending on OS
  // version and standalone-PWA vs. browser-tab context — not something
  // verifiable from this sandbox. Harmless either way: at worst the
  // field is just focused without the keyboard showing yet.
  el.sourceText.focus();

  if ('storage' in navigator && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }

  // Render instantly from the built-in language list — no network wait
  // before the dropdowns (or anything else) are usable. The live/richer
  // server list is fetched quietly afterward and swapped in without
  // disturbing whatever the user has already selected.
  renderLanguageOptions(api.FALLBACK_LANGUAGES);
  applyLanguageDefaults();
  api.fetchLanguages().then(refreshLanguageOptions).catch(() => {});

  allEntries = await db.getAllEntries();
  rebuildTranslationIndex();
  renderHistory();

  toggleClearButton();
  updatePhraseLed();
  renderSourceOverlay();

  registerServiceWorker();
  loadOfflineModuleWhenIdle();
}

init();
