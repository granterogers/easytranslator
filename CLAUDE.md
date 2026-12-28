# Project conventions

## Language defaults

- Source language always resets to English on load — never restored from
  a previous session. Target language is the one thing remembered
  (`lt_last_target` in `localStorage`).
- Translation fires on word boundaries (space/newline/punctuation) with a
  short debounce, and a longer one mid-word (`WORD_BOUNDARY_DEBOUNCE_MS` /
  `MID_WORD_DEBOUNCE_MS` in `js/main.js`) — the goal is visibly updating
  word-by-word, not waiting for the user to stop typing entirely.
- Dictation via the iOS keyboard's mic types straight into the focused
  `sourceText` field, so without help a whole day's worth of separate
  things you say would pile up into one ever-growing block instead of
  each pause-separated thing becoming its own translation. **Seven
  designs were tried here. The decisive finding, paid for with six real-
  device failures: ANY write to `sourceText.value` (or any call to
  `.select()` / `setSelectionRange()`) while the mic session may still
  be live disrupts iOS's dictation engine** — a stall of up to a minute,
  the app appearing to stop, or a ~10s lag before the next phrase
  catches up. That held for a synchronous write, a `setTimeout(0)` one,
  a 700ms-debounced one, a `.select()` instead of a write, and — this is
  the important one — even a write performed only after several seconds
  of *confirmed silence*. **A multi-second pause between sentences is
  not the same thing as the dictation session having ended**, so "wait
  until it's quiet, then write" is NOT a safe strategy; while the mic is
  on there is no safe moment to write at all. The one design that never
  disrupted dictation (confirmed by the user) was the one that never
  wrote to the field — but its flaw was cosmetic and unacceptable: the
  box visibly grew into a running transcript instead of ever looking
  like it reset for a new phrase.
  **The current design keeps the engine that works and fixes the
  appearance separately, which is why it satisfies both constraints at
  once.** `sourceText.value` is never rewritten while dictation may be
  live — the field accumulates the whole session freely. What makes the
  box *look* cleared is that the textarea's own text is rendered
  invisible (`color: transparent; caret-color: transparent` in
  `css/styles.css`) and `#sourceOverlay` — an absolutely-positioned div
  matching the textarea's box and text metrics exactly — paints only the
  current phrase over the top. `renderSourceOverlay()` in `js/main.js`
  draws that text plus its own blinking caret, mapping the real
  `selectionStart` into the visible slice so tapping mid-text still puts
  the drawn caret where typing will actually land. **If you change
  `.source-text`'s font, padding, or line-height, change
  `.source-overlay` identically or the visible text will drift out of
  alignment with the field it's standing in for.**
  Which text is "current" is `committedWordCount`, a plain JS number:
  **how many words at the start of the field belong to already-finished
  phrases** — deliberately a word count, not a character offset. When
  dictation is switched off, iOS commits its final transcript by
  clearing the field and refilling it with the whole session's text,
  re-punctuated. A character offset did not survive that: the empty
  value clamped it to 0, the refill arrived with no previous value to
  measure against, and every phrase said all session reappeared at once
  (a real reported bug). A word count does survive it — the same words
  are still there in the same order, whatever happened to the spacing
  and punctuation around them. For the same reason it is **never
  clamped when the value shrinks**: a transient empty value is exactly
  what iOS produces mid-commit. `getPhraseStart()` instead handles
  "fewer words present than committed" by treating the whole field as
  current, and skips any separator characters at the boundary so a new
  phrase never renders with a leading `" "` or `". "` left over.
  One guard goes with this: if new text arrives and the last committed
  word now runs to the very end of the field, those characters merged
  into it (backspacing into a committed word, then typing on), so the
  count hands that word back — otherwise typing goes invisible. That
  test uses `committedPrefixEnd()`, **not** `getPhraseStart()`: when a
  new phrase opens with a space the phrase really is empty for one
  keystroke, and skipping separators first misreads that as staleness
  and leaks the previous word back into every phrase.
  **A pure word count is still not enough on its own — it cannot split
  apart a token that two words got glued into.** A real, 100%-repeatable
  bug: if dictation ever delivers a new phrase's first word with no
  separating space from the old phrase's last word (confirmed — this
  happens on a real device), `\S+`-based counting treats the two as ONE
  token forever, and the exact backspace-guard above (which cannot tell
  that case apart from a legitimate backspace-merge, since both produce
  a word-token running to the end of the string) hands the merged word
  back to the wrong phrase — permanently, since every later phrase then
  glues onto the tail of the corrupted one. This read as "works the
  first time, then stays broken" and was invisible to any test that
  (like real speech usually does) always inserted a space at the
  boundary; it only showed up once a test specifically omitted it.
  `getPhraseStart()` therefore has a preferred, EXACT mechanism ahead of
  the word count: `committedPrefixSnapshot`, the literal old text as of
  the moment a boundary was last set. As long as the field still
  `.startsWith()` that exact string — true for the entire common case,
  since dictation only ever appends — the boundary is read directly off
  its length, with no re-discovery, no tokenization, and therefore
  nothing for a missing separator to corrupt. The word count is now
  purely the fallback for when that snapshot no longer matches, which
  happens precisely on a REWRITE (mic-off re-punctuates the whole
  session, so the exact string is gone) — the one case the snapshot
  can't survive and the word count was built for. The snapshot is
  cleared (forcing the fallback) wherever the count itself stops being
  precise: the backspace-merge guard, and `syncInputTracking()`'s reset.
  Every place that sets a fresh, trustworthy boundary sets BOTH
  together, always in the same breath.
  `getCurrentPhraseText()` is what the live-translate
  flow translates and saves to history, what `toggleClearButton()` and
  `updatePhraseLed()` read, and what `swapBtn` reverses — **not** the raw
  field value, which holds the whole hidden transcript.
  **Live dictation and typing only ever APPEND to the end of the field;
  switching dictation off is different in kind** — iOS discards what was
  there and re-commits the whole session re-punctuated, sometimes as a
  clear followed by a refill, sometimes as one replacement, sometimes in
  chunks. The handler branches on
  `previousValue !== '' && value.startsWith(previousValue)` to tell the
  two apart, and on a REWRITE (the `else` branch — not an append)
  `committedWordCount` is deliberately left completely untouched. An
  earlier version tried to be clever here — re-anchoring by counting
  back from the end of the new text so "the last thing I said" stayed
  last — which fixed one reported bug (the last two phrases running
  together after stopping dictation) but introduced a different one, a
  real user reported visible glitches in the text box right as dictation
  stopped. Doing nothing is both simpler and correct: a rewrite only
  ever changes surrounding punctuation/capitalization, never the words
  themselves or their order, so the untouched word count still points at
  the exact same words in the freshly-corrected text, and the overlay
  just re-renders them, cleaned up, with no adjustment visible at all.
  The count advances in the `input` handler at the moment the first
  chunk of a NEW phrase lands (a real pause elapsed AND the value grew)
  — deliberately **not** on the idle timer. That ordering is the whole
  point and was an explicit user requirement: during the pause the
  count is unchanged, so the phrase you just said stays on screen with
  its translation; the instant you start saying something new the count
  jumps and the box shows only the new words. Cleared first, then
  filled, with no write to the field to make it happen. An earlier
  version that advanced this on the idle poll wiped the English the
  moment the LED went green, which is wrong — "idle" is not "starting a
  new phrase".
  A pause-crossing event that carried only a separator does NOT cut
  immediately — dictation and typing both routinely deliver the leading
  space of a new phrase on its own, and by the time the first real word
  lands the measured gap is milliseconds and no longer looks like a
  boundary at all. `pendingBoundaryValue` holds the cut until real
  content (`/[^\s.,!?;:]/`) arrives. The same test stops iOS tacking a
  final "." onto the last phrase from being read as a new phrase, which
  would blank the box at exactly the moment dictation stops.
  The boundary is recorded by COUNTING the previous value's words, never
  by matching the old phrase's characters, so iOS retroactively editing
  the old phrase's tail (e.g. swapping its trailing space for a period
  once a new sentence starts — a real bug in an earlier round) can't
  make this silently do nothing. There's no way to distinguish dictation from manual
  typing at the input-event level, so someone who manually pauses
  mid-thought past the threshold and keeps typing the same sentence will
  also see the earlier part drop out of view — a real, accepted
  tradeoff, not a bug to chase. `syncInputTracking()` re-syncs
  `lastInputAt`/`lastInputValue` and resets the count to 0 after every
  *programmatic* change to `sourceText.value` (clear button, restoring a
  history entry, swap) — those don't fire a real `input` event, and each
  replaces the whole field, so the new value is one fresh phrase. Those
  three are explicit user taps rather than dictation-time writes, which
  is why they're safe to do at all.
  **Regression guard:** `regression_no_writes.js` instruments
  `HTMLTextAreaElement.prototype.value`'s setter plus `select()` /
  `setSelectionRange()` and asserts **zero** calls across a simulated
  multi-phrase dictation session. If a future change reintroduces a
  dictation-time write, that test catches it. Keep it passing.
- **The `input` listener bails immediately if `el.sourceText.value`
  didn't actually change** (`value === lastInputValue`), before touching
  `lastInputAt` at all — iOS dictation has been observed firing `input`
  events with no real value change, which would otherwise reset the
  pause clock right as a real chunk arrives and make that chunk's own
  measured gap look too small.
- The pause threshold has an "Off" position, kept as a fallback for
  anyone who'd rather not have phrase-splitting at all: dragging
  `#phraseGapInput` to its minimum stores `0` in `lt_phrase_gap_ms`, and
  `getPhraseGapMs()` returns `Infinity` for that specific stored value,
  permanently short-circuiting the `gap >=` check so the boundary never
  advances — the whole session reads as one continuously-extending
  phrase, same as before this feature existed.
  `initPhraseGapControl()` reads the raw stored value directly (not
  through `getPhraseGapMs()`) when initializing the slider, specifically
  to avoid setting the slider's HTML `value` to the string `"Infinity"`.
  `formatPhraseGapLabel()` shows "Off" instead of "0.0s" at that
  position. Both `getPhraseGapMs()` and `initPhraseGapControl()` check
  `localStorage.getItem(PHRASE_GAP_KEY) === null` (never touched the
  slider) *before* calling `Number()` on it — `Number(null)` is `0`,
  which is indistinguishable from the explicit "Off" sentinel unless the
  `null` case is handled first. Getting this wrong silently defaulted
  every fresh install (or anyone who cleared storage) to Off instead of
  the intended 4s, a real bug caught after the fact — don't collapse
  these back into a single `Number(localStorage.getItem(...))` call.
- `#phraseLed` (below the source textarea, `updatePhraseLed()` in
  `js/main.js`) visualizes that same pause window: red while the box has
  text and less than `getPhraseGapMs()` has elapsed since the last
  keystroke/dictated chunk (more speech now would extend the current
  phrase), green once it's elapsed or whenever the box is empty. Hidden
  entirely (`hidden` attribute) when the feature is Off, since a
  permanently-green LED would just be visual noise. Polled on a
  `setInterval(250ms)` rather than only from the `input` handler, since
  the red→green transition happens passively as time passes with no DOM
  event of its own — an interval is the only way to notice it. Note it
  only READS state: unlike an earlier design, it must never advance the
  phrase boundary or touch the field, or the English disappears the
  instant the LED turns green.
- Keeping the field ready to dictate into: `autofocus` on the textarea,
  plus `focusSourceText()` on `pageshow` and on `visibilitychange`
  (returning from the background is what "launching" usually means for
  an installed PWA), plus a document-level **`click`** handler that
  focuses it when a tap lands on dead space in the translate view.
  That last one is bound to `click`, not `pointerdown`: pointerdown runs
  before the browser settles focus so it just gets overridden a moment
  later (verified — it silently did nothing), and focusing inside a
  click handler is a real user gesture, which is the only thing iOS will
  open the software keyboard for. It bails on
  `button, select, input, textarea, a, [tabindex], .tabbar` so it can't
  steal focus from a control the user actually tapped.
  **That handler blurs before focusing when the field is already
  focused**, which it is right after launch thanks to `autofocus`:
  calling `focus()` on the already-focused element is a no-op, no focus
  CHANGE occurs, and iOS therefore raises nothing — so the tap did
  nothing at all in exactly the case that matters most. Bouncing focus
  gives the gesture a real blur→focus transition to act on.
- **The keyboard cannot be opened on launch, and this is not worth
  retrying.** WebKit only raises the software keyboard in response to a
  genuine user gesture; `focus()` from page load (or a timer, or
  `requestAnimationFrame`, or a synthesised touch/click event) focuses
  the field but leaves the keyboard down, by design. The achievable goal
  is what's implemented above: the field is already focused, so the
  user's first tap — anywhere in the translate view, not just on the box
  — brings the keyboard straight up.
- `sourceText` is focused at the end of `init()` (synchronously, after
  the theme/phrase-gap setup but before the `await db.getAllEntries()`
  point) so the on-screen keyboard — and its dictation mic button — is
  ready with no tap needed first. Whether this actually pops the
  keyboard depends on iOS's user-gesture rules for the software keyboard
  and can vary by OS version and standalone-PWA vs. Safari-tab context —
  not verifiable from this sandbox. Harmless either way: worst case the
  field is just focused without the keyboard appearing yet.

## Versioning

- Single source of truth: `js/version.js` (`APP_VERSION`). Also duplicated
  as a plain constant at the top of `sw.js` (service workers can't import
  ES modules from a classic script scope) — **keep both in sync**.
- Bump the patch number on every push to GitHub (e.g. `1.0.1` → `1.0.2`).
  Bump minor/major only for deliberately larger changes, at your judgment.
- Shown subtly at the bottom of the Settings tab (`#versionTag`), not
  anywhere prominent in the main UI.
- After actually pushing, end the reply's very last line with
  `Pushed to GitHub vX.X.X` (nothing after it) so it's visible without
  scrolling up. Only write it once the push has actually succeeded.

## Cache-busting / auto-update

- **The app opens from the service worker's saved copy, always** (v3.1.3,
  asked: "why the app is so slow upon first load"). It used to be
  network-first with `cache: 'no-store'`, so every launch waited on the
  network — index.html, then main.js, then its six modules, then the
  offline module's chain, one round trip after another, even with the
  whole app saved. Measured over a simulated phone connection (150 ms /
  400 ms round trips): UI after 1.1 s / 2.3 s on EVERY launch, offline
  features after 1.9 s / 4.2 s. Now: 60–90 ms, whatever the connection;
  only `sw.js` (the update check) goes out. A brand-new device's very
  first visit still needs the network, once. In `sw.js`, `appFile()`
  reads only this version's own cache (never an older one's, so a page
  gets one consistent set of files — ES modules from two versions fail to
  link); a missing file comes from the network, and only a plain
  same-origin 200 is saved (`usable()`): an error page or a redirect
  elsewhere is never saved over the good copy. `models/registry.json` is
  likewise the saved copy at once, refreshed in the background.
- **How a deploy still arrives, promptly:** the browser re-checks `sw.js`
  on every launch (and `js/main.js` asks again via `reg.update()`, plus on
  `visibilitychange` — an installed iPhone app usually resumes rather than
  relaunches). A deploy changes `sw.js`: its version, and `SHELL_HASH`,
  the app's fingerprint that `scripts/build-site.mjs` stamps in — so even
  a change that forgot the version bump is noticed. The new worker
  installs the new files into a NEW cache (`translate-history-v<version>
  +<fingerprint>`, fetched with `cache: 'reload'` so nothing stale comes
  from the HTTP cache) while the old one keeps serving, takes over, and
  the page reloads once onto it. The page doesn't rely on
  `controllerchange` alone: it also asks the active worker its version
  (a `message` handshake) and reloads once per target version
  (`lt_reloaded_for` in sessionStorage, so a mismatch can never loop).
- **Two WebKit traps found doing this (v3.1.3) — don't undo either:**
  - Module URLs carry the fingerprint (`main.js?v=<hash>`, and every
    relative import, rewritten by `scripts/build-site.mjs`; `appFile()`
    matches with `ignoreSearch`). WebKit keeps scripts in a memory cache
    keyed by URL, and on the reload onto a new version ran the OLD ones
    from there without asking the service worker — about half the time.
    The tests' fake deploy (`scripts/derive-site.mjs --version-suffix`)
    changes the fingerprint too, as a real deploy does.
  - No `<link rel="modulepreload">` in index.html: WebKit served the
    preloaded modules past the service worker from that same memory
    cache, so the app never moved onto a new version. It would only have
    saved one round trip on a first visit.
  `tests/e2e/launch-speed.spec.mjs` covers: an online launch fetches
  nothing but `sw.js` (and the background catalogue refresh), a deploy
  still arrives (page reloads onto v2, one shell cache left), the build
  stamped the fingerprint, and no modulepreload.
- **No usable internet** — on a phone that usually means requests that
  HANG (one bar of signal, Wi-Fi with nothing behind it, a captive
  portal), not ones that fail. Network-first left a blank screen for a
  minute or more there (v3.1.1 added a 3 s launch timeout; v3.1.3's
  saved-copy-first made it unnecessary — nothing waits on the network
  any more). `tests/e2e/weak-signal.spec.mjs` covers the hang
  (`setHanging()` in `tests/serve.mjs`: connections open, nothing ever
  answers) and an all-503 server (not shown, not saved over the app).
- `sw.js`'s cache name is versioned (`translate-history-v${APP_VERSION}+${SHELL_HASH}`),
  so a new version or fingerprint also invalidates the old offline-fallback cache on
  `activate` — `activate`'s cleanup only ever deletes keys starting with
  `CACHE_PREFIX`, never anything outside it, in case something else on the
  origin ever uses Cache Storage too.
- `js/main.js` reloads the page once when a new service worker takes
  control (`controllerchange`, or the version handshake above), so a
  fresh deploy takes effect within a second or two of launch — deferred (2 minutes at most)
  while an offline download or first model load is running. Downloaded
  models live in `offline-models-v1`, outside `CACHE_PREFIX`, so a version
  bump never deletes them (see "Offline translation" below).
- Deployment is the `pages.yml` workflow (Pages source: GitHub Actions),
  not the legacy branch build: the site needs a build step to vendor the
  engine and fetch models.

## Translation backend

- `js/api.js`'s `CANDIDATE_ENDPOINTS` is **not a guessed list** — it's kept
  in sync with the official mirror list at
  https://github.com/LibreTranslate/Documentation
  (`src/content/docs/community/mirrors.md`). A hardcoded list built from
  training-data knowledge instead of that source went stale almost
  immediately (most of a first attempt at this list were already dead).
  If translations start failing, re-check that page before guessing new
  URLs.
- Steady state costs exactly one request (whichever mirror is cached in
  `lt_endpoint_resolved` is tried alone); a dead mirror triggers a fan-out
  race across the rest, and the new winner gets remembered.
- `translateText()` in `js/api.js` has two more independent providers above
  the LibreTranslate-mirror layer: Google, via `translateViaGoogleUnofficial()`
  — the same undocumented no-key endpoint
  (`translate.googleapis.com/translate_a/single`) most "free Google
  Translate" libraries and browser extensions use, deliberately **not**
  the official Cloud Translation API (that needs a billing-linked API key,
  which would have to sit in this app's public JS with no backend to hide
  it behind — anyone could lift it and run up charges on our bill). And
  MyMemory (`translateViaMyMemory()`), a long-running public translation
  API that doesn't share small community LibreTranslate mirrors'
  reliability problems. Google is listed first as the default order for a
  user who's never resolved a provider yet (generally the best quality of
  the three), but whichever provider actually worked last is remembered
  (`lt_provider_resolved`) and tried first next time regardless, same
  memory pattern as the mirror-level one above — so the real steady-state
  order is just whatever's proven reliable for that specific user.
  MyMemory doesn't support `source === 'auto'` — that combination is
  skipped, not attempted-then-failed, specifically so its "unsupported"
  rejection can never overwrite a real provider's more useful error
  message when everything is exhausted. The Google endpoint's response
  shape was verified against public documentation of this well-known
  endpoint, not a live call (this dev sandbox's egress is restricted to
  GitHub only) — if it starts failing, check whether Google changed the
  response shape before assuming it's just rate-limited.
- Once a non-Google provider is remembered as reliable (`lt_provider_resolved`),
  the translation itself never waits on Google again — but
  `checkGoogleInBackground()` in `js/api.js` still fires one real,
  un-awaited Google attempt per page load to find out if it's come back
  (and why, if not), without ever adding latency to the translation
  actually shown to the user. Its outcome (success reclaims
  `lt_provider_resolved`; failure is saved to `lt_google_last_error`)
  only affects the *next* call, not the one that triggered it — a
  synchronous "wait for Google once per session" version of this was
  tried first and caused a real, reported slowdown whenever Google's
  failure was slow rather than instant. Bounded to once per page load
  (`googleCheckedThisSession`) so it doesn't turn into a background
  request on every keystroke.
- `translateText()`'s `failedThisSession` (a plain in-memory `Set`, never
  persisted) demotes a provider to the back of the try-order the moment
  it fails, rather than only reordering around whichever provider most
  recently *succeeded* (`lt_provider_resolved`). The two mostly overlap,
  but not always: if the last-successful provider doesn't apply to a
  given call (MyMemory skipped for `auto`-detect or long text, say), the
  *other* two fall back to their hardcoded default order — which still
  put Google first even in a session where Google had already failed
  outright. Free/undocumented endpoints like these can start rate-
  limiting mid-session, and every call that still tries a known-dead one
  first pays its full `REQUEST_TIMEOUT_MS` before reaching one that
  works. Demotion isn't permanent — a provider can recover mid-session
  (removed from the set on its next success, including via
  `checkGoogleInBackground()`) — it's just never trusted first again
  until it proves itself again.
- `api.translateText()` returns which provider actually answered
  (`provider` field) plus `googleError` (Google's last known failure
  reason, from this call's own attempt or the background check above).
  These are still saved on the history entry (`provider`, `usedDictionary`,
  `googleError` fields) for whenever that attribution is wanted, but
  `js/main.js`'s `describeTranslationSource()` no longer surfaces the
  provider/error part in `#translationNote` — an earlier version showed
  "Translated via LibreTranslate/MyMemory (Google unavailable — Google
  error: ...)" whenever a fallback provider answered, on the reasoning
  that a wording difference from the real Google Translate app deserved
  an honest explanation. By explicit request, that's gone: it read as
  visible plumbing/debug noise next to a translation that's already
  right there and working — nice to have in `git log` for debugging
  provider issues, not something to put in front of the user by default.
  `describeTranslationSource()` now only ever returns the dictionary
  warning below, which is a real quality caveat (word-for-word, no
  grammar) rather than attribution. A JSON-parse error in `googleError`
  means Google served an HTML block/CAPTCHA page instead of a
  translation (200 OK, so `res.ok` doesn't catch it); "Failed to fetch"
  means the request never got a response at all (network-level — CORS is
  the prime suspect, though unconfirmed without a live device test) —
  still useful context if debugging provider failures from saved history
  data directly, just not shown in the UI.
- `REQUEST_TIMEOUT_MS` (5s) bounds how long a single dead provider can
  stall the fallback chain — every provider here is a plain text-
  translation call that should answer in well under a second when
  actually up, so a generous multi-second "API timeout" default would
  just make a dead provider feel like a hung app.
- `MYMEMORY_MAX_CHARS` (500) guards against MyMemory's documented
  free/anonymous-tier limit — a request over that length doesn't error,
  it comes back HTTP 200 with a **silently truncated** translation, which
  looks exactly like "the app didn't translate everything I typed" with
  no error to explain why. Guarded the same way as `source === 'auto'`:
  MyMemory is marked `unsupported` for long text and skipped, not
  attempted-then-failed, so a longer message falls through to Google or
  LibreTranslate (neither of which shares this specific limit) instead of
  quietly losing its tail end.
- Google's response for multi-sentence (or multi-line) input comes back as
  multiple segments, one per sentence — `reassembleSegments()` locates
  each segment's original-language chunk (`segment[1]`) in the real source
  text and copies the *actual* gap between chunks (spaces, newlines,
  whatever was really there) into the output, rather than the naive
  `segments.map(s => s[0]).join('')` this replaced, which silently
  dropped whatever whitespace sat between sentences — sentences would run
  together or line breaks would vanish compared to the real Google
  Translate app. Falls back to inserting a single space between chunks
  only if a chunk's original text can't be located verbatim in the
  source (not expected in practice, but better than jamming words
  together with zero boundary).
- The Settings tab has no control to pin a custom server manually — the
  app only ever picks automatically between the providers above. If
  self-hosting support is ever needed, that's a feature to add
  deliberately (a server-URL field in Settings), not something implied
  by Settings existing now.
- **`runTranslate()` checks the local index BEFORE it touches the
  network at all**, not only as an offline fallback. `findHistoryMatch()`
  is an exact (trimmed, case-insensitive) lookup against this device's
  own saved history for the same source/target pair; a hit is rendered
  immediately with no request, no spinner, and no history row written
  (it's already in there — don't duplicate it). This is the main reason
  the app feels faster the more it's used, and it's a real answer to
  "make it work offline": once a phrase has been translated online once
  (through whichever provider — Google, LibreTranslate, MyMemory — was
  live at the time), saying it again with no network at all replays the
  real saved result, full quality, no `#translationNote` disclaimer.
  This used to run only *after* the network had already failed, so a
  phrase said a hundred times still cost a full round trip every time.
  It's exact-match only, deliberately — no fuzzy/partial matching, since
  a near-miss could replay the wrong sentence's translation with no way
  for the user to tell. Only text that's never been translated before
  goes to the network, and only then to the dictionary below.
- The lookup is backed by `translationIndex`, a `Map` keyed by
  `` `${source}|${target}|${normalizedText}` ``, **not** a scan of
  `allEntries` — it's consulted before every translation now (so, in
  effect, on every word boundary while typing or dictating), and a linear
  scan over thousands of entries at that rate would itself become the
  slowdown. Keep it in sync with `allEntries`: `rebuildTranslationIndex()`
  on load (oldest-first, so a newer re-translation wins),
  `indexTranslation()` on each new entry, `unindexTranslation()` on single
  delete, `.clear()` on clear-all. Forgetting the delete paths means a
  deleted translation keeps coming back from memory for the rest of the
  session.
- `index.html` preconnects to `https://translate.googleapis.com` so the
  first translation of a session doesn't pay DNS + TLS setup on top of
  the request. Harmless if that provider goes unused (a different one is
  remembered, or everything comes from the index above).
- `js/dictionary.js` is the true last resort, below even the servers and
  the history-reuse lookup above: a bundled word/phrase list
  (`DICTIONARIES`, keyed by `"src:tgt"`) used only when `api.translateText()`
  throws (every server exhausted) AND `findHistoryMatch()` comes up empty.
  Pure word-for-word substitution, no grammar or word order, so a
  translated result always shows `#translationNote` ("approximate, not a
  full translation") — never silently pass this off as equivalent to a
  real translation. Entries are stored in the target's native script
  (Cyrillic for Bulgarian); romanization is applied afterward by the same
  `transliterateBulgarian()` call every other Bulgarian result goes
  through, so `dictionary.js` doesn't need to know about romanization at
  all. Only `en:bg` exists today (~500 entries) — the one pair this
  project originally needed it for. It now sits *below* the on-device
  engine (see below): it only answers when no pack is installed for the
  pair, or the engine failed. Adding another pair means adding another
  `"src:tgt"` entry to `DICTIONARIES`, nothing else.
- On-device translation is back (v3.0; developed as 2.1.x), **by explicit request this time**
  and rebuilt from scratch with the earlier failure modes designed out —
  see "Offline translation (on-device)" below. The dictionary stays the
  true last resort underneath it.

## Offline translation (on-device)

Goal, in priority order: speed, then accuracy, then never crashing. Brand-new
text translates with no network in any modern browser, iPhone Safari
included, once the app has been opened online once and a language
downloaded. **Never fall back to a large model** — no NLLB, M2M100,
Seamless, transformers.js or any LLM, and `resolvedEntriesFor()` in
`js/offline/storage.js` rejects any single model file over 60 MB. A pair
with no small models simply shows nothing to download ("Offline translation
isn't available for this pair" is the honest state, not an error).

**Three tiers**, tried in this order by `translateOnDevice()`
(`js/offline/index.js`):

1. **Browser Translator API** (`js/offline/native.js`; Chrome 138+, Edge
   148+). One cached instance per pair. `create()` is only called without a
   user gesture when `availability()` is already `'available'`; otherwise
   only from the download tap, with progress from `monitor`. Its storage is
   the browser's, not counted in our budget. Source `auto` goes through
   `LanguageDetector`. `TO_BCP47` maps our codes (`pb`→`pt`, `zt`→`zh-Hant`).
2. **Bergamot WASM** (`js/offline/bergamot.js`):
   `@browsermt/bergamot-translator@0.4.9`, vendored **unmodified** to
   `/vendor/bergamot/` by `scripts/build-site.mjs` (layout kept: the engine
   starts its worker from `./worker/translator-worker.js` relative to
   `translator.js`). Firefox Translations models, served from our own Pages
   site under `models/v1/<pair>/<hash>/`, catalogue in `models/registry.json`
   (0.4.9's registry format plus `$languages` with bytes / variant /
   modelVersion / source per language).
3. **History replay + the bundled dictionary**, unchanged.

**Installed-only registry.** The engine is never shown the public catalogue:
`installedRegistry()` builds a registry of only the packs whose every file
is confirmed in Cache Storage (`offline-models-v1`), with absolute URLs, and
the engine gets it as a `blob:` URL (revoked on `delete()`). So it can never
start a download on its own, and a pivot (xx→en→yy) is only possible when
both packs are installed.

**One pair loaded, ever.** Pair change: `await delete()` (bounded to 2 s —
it can hang if the worker never started), drop the references, create the
new translator. Options `{pivotLanguage:'en', cacheSize:1000,
downloadTimeout:0}`. **`onerror` is set on the backing after construction,
never in the options**: 0.4.9 posts its options object to the worker, and a
function in it throws DataCloneError so the worker never starts (found the
hard way). Requests go through a latest-wins queue: a newer call supersedes
the waiting one (`OfflineSuperseded` — silent, never reaches `showError()`,
same for the engine's own SupersededError/CancelledError); pre-warm calls
never displace a real one.

**Timeouts and the crash marker.** 20 s for a call that includes model
loading, 4 s warm. On timeout or error: delete the translator, mark that
route failed for the session, fall through to the next tier.
`localStorage.lt_offline_loading = {pair, attempts}` is written before a
load and cleared after; two consecutive unfinished loads (the tab died
mid-load) mark the pair `unsupported-device` and the button shows "Try
again", which resets the marker. This is what keeps an old/low-memory phone
from crash-looping.

**Downloads are opt-in**, one tap per language on `#offlineBtn`
(`data-testid="offline-download"`). Since v3.1.5 it's a **full-width strip
on its own line straight under the dropdowns**, still inside `#langRow`
(which wraps; collapsing the row hides it too): a cloud icon in a tinted
circle, a title ("Use Portuguese offline", "Downloading Portuguese…"),
one line under it (`#offlineLabel`: "Download once · 70 MB", "45% of
70 MB", "Download stopped at 60% · tap to resume", "Try again"), an action
pill on the right ("Download", the percentage, "Resume", "Retry", "Done"),
and a thin progress bar along the bottom while downloading. History of
this placement, so it isn't flip-flopped again: v3.0 put it beside the
target dropdown on request ("not taking up unnecessarily vertical screen
real estate"); v3.1 made it a tile there (the bare icon was "small and
crappy looking"), which meant squeezing the row; v3.1.5 moved it to its
own line on request ("considering how much vertical real estate we
have… you don't need to squish the top part… spread them over a couple
of lines"). With the row no longer shared, the dropdowns are 60 px faces
with a "From"/"To" caption over a 17 px name, and "Portuguese" fits on a
375 px iPhone (320 px phones truncate with an ellipsis). Both directions
(xx→en, en→xx) per language.

**How a download works — rebuilt after a real iPhone report** ("error
downloading Portuguese, then the app totally froze"; the server files were
verified fine, so it was the device). The first version fetched every file
at once, held each ~32 MB model in memory three times to hash it (≈200 MB
spike on top of a loaded engine's ~500 MB), gave up on the first network
hiccup, deleted everything, and showed one generic toast whatever the
cause. Now (`downloadPack()` in `js/offline/storage.js`):
- **One file at a time, streamed straight into Cache Storage** while an
  incremental SHA-256 (`js/offline/sha256.js` — WebCrypto can only hash a
  whole buffer) checks it; size and hash are verified after `cache.put`,
  and a bad file is deleted again. Memory stays flat. If a browser can't
  `cache.put` a streamed body it falls back to buffering ONE file
  (`download-buffered-mode` in the log). Smallest files first.
- **The loaded engine is unloaded before a download starts**, and
  `prewarm()` refuses to load one while a download runs.
- **Retries per file**: up to 4 attempts (backoff 1.5 s / 4 s / 10 s) for a
  dropped connection, a stall (no bytes for 30 s), HTTP 5xx/408/429, or one
  damaged copy; waits up to 45 s for `navigator.onLine` first. A 404 is not
  retried. A failure partway through a file counts as a network drop
  whatever the browser calls it (Firefox: bare `NS_ERROR_FAILURE`).
- **Resume**: every verified file is recorded in `lt_offline_partial`
  (`{code, files, loaded, total, at}`); a failure keeps them, the button
  goes to state `resumable` (retry icon), and the next tap fetches only
  what's missing. Starting another language discards the old partial;
  `reconcile()` drops one older than 7 days; out of space discards it.
- **Errors say what happened**: failures are `DownloadError`s with a
  `kind` (offline / network / stalled / http / integrity / storage /
  unavailable / busy) and `describeDownloadError()` in `js/offline/index.js`
  turns them into a sentence in `#errorBanner` — e.g. "the connection kept
  dropping (tried 4 times)… 60% is saved — tap ↻…", or "a file is missing
  on the server (error 404). This is a problem with the app, not your
  connection." Never the old one-size-fits-all toast.
- `sw.js` lets these downloads bypass the service worker entirely: a 30 MB
  stream through the worker only added a place to fail (Safari reports a
  dropped one as a page error). The bypass keys on a `?download=1` marker
  (`DOWNLOAD_MARKER` in storage.js; the cache key stays the plain URL),
  not only on `cache: 'no-store'`: Chromium reported the no-store requests
  to the worker as `'reload'` under Playwright, so every model file went
  through the old worker — and flow 10 showed an update waiting behind
  that traffic sometimes never activating (found in v3.1, ~1 run in 4).
The pack is recorded in `lt_offline_packs` (`{code: {bytes, variant,
modelVersion, files, registryEntries, downloadedAt, lastUsed}}`) only after
every file is in. Vendor files are stored with their original response
headers, so the `.wasm` keeps `application/wasm` (instantiateStreaming
refuses anything else). `lastUsed` is written at most once a minute;
`reconcile()` at startup drops records whose files are gone. A catalogue
that failed to load (app opened with no signal) is retried on the next
status check and on the `online` event — it isn't remembered as missing.

**Storage budget**: `min(400 MB, 50% × (quota − usage + our bytes))`, or
400 MB when `navigator.storage.estimate()` is missing. Over budget opens the
in-app removal sheet (`#offlineSheet` — not `window.confirm`): "Bulgarian
needs 36 MB. Remove Spanish (34 MB, last used 3 weeks ago) to make room?",
least-recently-used packs preselected until the new one fits, toggleable,
**never** the current pair's languages; Cancel downloads nothing.
QuotaExceeded → the same sheet, "Not enough space on this device". On iOS in
a Safari tab (`navigator.standalone === false`) the sheet adds "Tip: install
to your Home Screen first — downloads don't carry over". Settings has an
**"Offline languages"** section (explicitly requested — part of the minimal
Settings, not a step toward a sprawling one): name, size, last used, remove
✕, "Using X MB of Y MB", and "update available" when the catalogue's
modelVersion moved on — never an automatic re-download. Removing the last
pack deletes the vendor files too.

**Speed routing** (`runTranslate()` in `js/main.js`):
- a) History hit → rendered instantly, as before. If that entry came from
  the device (`provider` `native`/`bergamot`) and the network is up, one
  background re-translate per entry per session after 1.5 s idle; if the
  text differs, `db.updateEntry` + index + re-render if still current.
- b) `api.isNetworkDown()` and installed → on-device immediately, no
  provider timeout first (one background probe per 30 s notices recovery).
- c) Online, installed and warm → the network chain runs; if it hasn't
  answered in 600 ms the on-device result is rendered and the network one
  replaces it when it lands. Exactly ONE history row per call.
- d) Not installed → exactly today's path.
- e) Network failed, no history → on-device, then dictionary, then error.
On-device rows are saved with `provider` `native`/`bergamot` and `pivoted`;
a pivoted result shows "Offline translation via English" in
`#translationNote`. `isNetworkDown()` (js/api.js) is true when
`navigator.onLine` is false or a provider failed with a network error or
timeout in the last 30 s; cleared on any success or the `online` event.

**Pre-warm**: a one-word engine translation at idle and after every pair
change. Every path that changes the pair must call
`notifyOfflinePairChange()` explicitly — `onLangChange`, `swapBtn`,
`restoreEntry`, `refreshLanguageOptions` — plus `init()`. Missing one means
the first real translation after that path pays the cold load.

**Loading**: `js/offline/index.js` is a dynamic `import()` at idle
(`loadOfflineModuleWhenIdle()`), after first render; every entry point is
wrapped in `offlineCall()` (try/catch → today's behaviour), so a broken
offline module can never take the app down with it. Test hooks
(`window.__offlineTestHooks`, fake engine, `?budgetMB=`, `?native=0`) exist
only with `?test=1`.

**Service worker rules** (`sw.js`): `js/offline/*.js` are in `APP_SHELL`;
`/models/` and `/vendor/bergamot/` never are. `/models/v1/*` and
`/vendor/bergamot/*` are cache-first from `offline-models-v1` — a name
deliberately **outside** `CACHE_PREFIX`, so a version bump's cleanup never
deletes downloaded packs — and a miss goes to the network **without**
storing (only an explicit download stores). Range requests and the
download's own requests (`?download=1`, or `cache: 'no-store'`) are never intercepted. `models/registry.json` is the saved copy at once, refreshed in the background (the network when nothing is
saved yet); a 404 catalogue just means offline is unavailable, no error. The
`controllerchange` reload is deferred while a download or first model load
runs (`offline.isBusy()`), 2 minutes at most.

**Models** come from `scripts/model-sources.mjs`, in the order the probe
(`.github/workflows/probe-models.yml`) proved reachable: Hugging Face
`midudev/firefox-translations` (base-memory where it exists, ~32 MB model),
Mozilla's bergamot S3 bucket, Remote Settings, then the git-lfs repo (whose
media downloads 404). Hugging Face files are only accepted when their SHA-256
matches a hash Mozilla itself published (git-lfs metadata or Remote
Settings). `offline-languages.json` lists the languages built (bg, es, pt,
fr, de, it, ru, el, tr, hi); for each language and direction the build tries
base-memory then tiny, and if the site would exceed 900 MB it switches the
largest languages to tiny first. **Model files are never committed** — the
build fetches them on Actions every run.

**Memory — measured, and decided.** Bergamot 0.4.9's worker
hard-codes `workspace: 128` and grows its WASM heap to ~440–520 MB, and it
can't be configured without modifying the vendored files (not allowed). On
the CI runners (Chromium, renderer RSS via CDP + `/proc`) one base-memory
direction adds ~390 MB on top of the open app (~520 MB renderer total), and
a pivot (two models in one worker) adds ~570 MB (~700 MB total). Tiny models
measured locally add ~316 MB / ~536 MB pivot. So the brief's ceilings (350
MB, 500 MB pivot) can't be met by this engine with either variant; they are
recorded under `unmetCeilings` in `tests/thresholds.json` (reported on every
run) rather than silently capped or dropped. Memory does go back down on
pair changes (after five switches it stays within 20% of the first load,
which IS enforced), and the crash marker is the backstop if a device kills
the tab for memory. **Decision (v2.1.5, owner): keep base-memory models and
pivots as they are** — the priority order is speed, then accuracy, then no
crashes, and neither alternative (tiny everywhere: less accuracy, still over
for pivots; no pivots on mobile: loses a feature) meets the ceilings either.
Revisit only if real devices are seen killing the tab during model load.

## Problem log (js/diag.js)

- Explicitly requested ("I hope you're keeping a log of what I'm doing on
  the app, errors, that kind of thing"). `js/diag.js` keeps the newest 400
  events in `localStorage.lt_diag_log`, **on the device only** — this app
  has no backend, and nothing is sent anywhere. Settings → **Problem log**
  shows counts and has Copy / Share (Share only where `navigator.share`
  exists) / Clear, so the user can paste it into a message.
- **Never logs what the user typed or the translations** — lengths,
  language codes, states, timings, error names/messages only. The
  download-resilience test asserts typed text isn't in it.
- Records: app start (version, standalone, online, screen, device memory,
  storage estimate), language changes, translation failures, every
  download step (tap, start, 25% milestones, retries, resume, done, failed
  with `kind`), engine loads/failures, the crash marker tripping, uncaught
  errors and unhandled rejections, online/offline, visibility.
- **Freeze detector**: a 1 s heartbeat; if it fires ≥ 2.5 s late while
  visible, `app-stalled` is logged with the gap (and JS heap where the
  browser exposes it).
- **"Died in the middle of something"**: `beginInflight(what)` /
  `endInflight(what)` (`lt_diag_inflight`, keyed so a download and a model
  load can overlap) around downloads and model loads; still set at the next
  launch → `previous-session-ended-unexpectedly` (on iOS that's usually the
  tab killed for memory).
- Writes are batched (~0.4 s; errors immediately, and on `pagehide`), so
  tests must poll for an event rather than read straight after it.
- `js/diag.js` and `js/offline/sha256.js` are in `sw.js`'s `APP_SHELL`.

## Test lab (tests/, .github/workflows/pages.yml)

- `npm test` (`tests/run-local.mjs`) runs the local suite: fake-engine flows
  2, 4, 5, 7, 8, 9, 10, 11 plus `regression_no_writes.js` and the SW canary
  in Chromium and WebKit, then a real-engine check (real bg models: flows 1,
  2, 8 and memory) — the WASM must initialize from the service worker cache
  after a cold offline launch with zero network hits. `SKIP_REAL=1` skips
  the real part; `LOCAL_PROFILES=chromium` narrows browsers;
  `PHRASE_IDS=a,b` narrows phrases while debugging (CI always runs all).
- `tests/serve.mjs` mimics Pages under `/easytranslator/` with explicit
  content types (`.wasm` → `application/wasm`). `setFaults([{match, mode,
  status, times}])` injects download failures at the server (works in every
  browser, unlike routes): `drop` sends half a file then cuts the
  connection, `status` answers with an HTTP error.
  `tests/e2e/download-resilience.spec.mjs` uses it: button placement, a
  drop retried silently, a drop that never clears (plain-language banner,
  progress kept, app still usable, problem log has it, one tap resumes and
  fetches only the missing file), a 404 (not retried, "problem with the
  app"), and no connection at all. `tests/e2e/language-picker.spec.mjs`
  covers the short list, the sheet (search, Done, picking), Downloaded at
  the top (also after a reload), swap across lists, the download strip under
  the dropdowns, the ⬇️ marking and the sections, no Esperanto,
  and the romanized line (Thai from the mocked `dt=rm` segment and saved
  to history, Chinese from the pinyin table, Hindi on-device, none for
  Spanish). Providers are always mocked
  (`mockProviders()` in `tests/helpers.mjs`), except in the non-blocking
  `e2e-live-providers` job.
- **WebKit and Firefox under Playwright can't use `context.setOffline()`
  with a service worker** (it breaks even the SW's responses from its own
  cache), and **WebKit's routes never see requests from a SW-controlled
  page** — both verified. So on those two `setNetwork()` makes the test
  server drop connections instead (what a phone with no signal sees) and
  providers are mocked in-page. Chromium uses real `setOffline()`. Don't
  "simplify" this back to setOffline everywhere.
- Input is human-like: taps by testid/role, 60–180 ms per key (20–60 ms over
  100 chars — faster than the unchanged 120 ms boundary debounce, so the
  word-by-word assertion only applies to phrases ≤ 100 chars), dictation as
  `el.value += chunk` + `input` event via the original setter.
- `pages.yml`: `build` (real + fake sites, sizes and sources in the step
  summary) → `sw-canary` (Chromium/WebKit/Firefox; SW flows 8, 10 and the
  cold part of 11 only run where it passes) → `e2e` (4 profiles × 3
  language shards, bg in every shard; fake-engine UI flows block on every
  profile, real-engine flows block on android/desktop-chrome/desktop-firefox
  and on iphone only if the engine initialized there — `tests/ci-real.mjs`)
  → `report` → `pages-artifact` → `deploy` (main only; upload and deploy are separate jobs so a failed deploy re-runs alone against one artifact, and only `deploy` holds the `pages` concurrency slot) → `live-smoke` (flows 1, 2, 8, 9
  against the live URL on desktop-chrome and iphone). Weekly schedule: test
  + live-smoke, no deploy.
- Browser installs: apt is given connection timeouts/retries
  (`/etc/apt/apt.conf.d/99-ci-timeouts`) and each `playwright install`
  attempt is capped at 7 min (3 attempts) — a stalled Ubuntu mirror twice
  hung the whole 20-minute sw-canary job before any test ran.
- **Metrics**: cold / warm / pivot are the engine's own timings
  (`window.__offlineTestHooks.timings`, i.e. engine call durations).
  Typing is last keystroke → final translation for phrases ending on a
  word boundary (so it includes the unchanged 120 ms debounce); a phrase
  ending mid-word pays the unchanged 450 ms debounce and is recorded
  separately (`endMidWordMs`). Memory is Chromium renderer RSS via CDP +
  `/proc`, total and as the engine's increase over the open app.
- **Real-iPhone checklist** (the lab can't be a real iPhone): open the
  live site in Safari, Add to Home Screen, launch from the icon; download
  Bulgarian (progress ring, then tick); airplane mode; force-quit and
  relaunch from the icon; type a brand-new sentence (Cyrillic + romanized
  line, no error); also relaunch on Wi-Fi with no internet behind it (or
  one bar of signal) — the app must open within a few seconds; dictate three phrases with pauses, then stop the mic
  (each phrase resets the box, no stall); swap languages (reverse
  direction translates); download a second language and try a pivot
  (note "Offline translation via English"); back online, repeat an
  offline-translated phrase and see it upgrade after ~1.5 s; Settings →
  Offline languages shows sizes and removes cleanly. If the tab reloads
  during model loading twice, the button must show "Try again".
- **Thresholds**: `tests/thresholds.json` (time/memory = observed × 1.3,
  round-trip chrF = observed − 8, capped at cold 6 s, warm 400 ms, typing
  600 ms, pivot 800 ms, memory 350 MB / 500 MB pivot), per profile. To
  recalibrate: download the `metrics-*` artifacts of **two or more** green
  runs and run `node scripts/metrics.mjs calibrate <dirs...>` over all of
  them, review, commit `tests/thresholds.json`. One run is not enough — the
  first attempt calibrated from a single run and the next run tripped on
  plain runner noise (43 ms vs a 42 ms warm limit). The `report` job's
  `thresholds-proposed` artifact is that single-run proposal, a starting
  point only. A metric already observed over its ceiling on a run whose
  tests passed is listed under `unmetCeilings` (printed by every `check`)
  rather than capped (permanently red) or dropped (silently loosened): today
  that is memory on Chromium (see "Memory" above) and iPhone typing p95
  (602 ms once, the 395-character paragraph in WebKit). Never loosen a
  threshold to get a red run green — not on your own. The owner can, and
  did once: in v3.1.2 they raised the through-English (pivot) p95 limit to
  150 ms for android and desktop-firefox, after three runs in a row
  measured 105–109 ms against limits of 94 / 65 ms with every test
  passing. That lives under `manualOverrides` in `tests/thresholds.json`,
  and `calibrate` never sets a limit below one. Round-trip chrF is blocking; chrF vs
  Google is informational and skips on any error/CAPTCHA/429.

## Non-Latin scripts show a romanized second line

- **Every translation not written in Latin letters gets a romanized second
  line** (explicitly requested for all such languages in v3.1, not just
  the three it started with). `#resultRomanized` under the result, and
  `.history-romanized` under each history row. **The native script is
  never replaced** — `#resultText` always shows the real translation;
  the romanized line is purely a reading aid, like the Google Translate
  app. (Bulgarian once had its Cyrillic converted away before display and
  saving — don't reintroduce that.)
- **Where the line comes from**, decided by `romanizationFor(lang, text,
  provided)` in `js/transliterate.js`, in this order:
  1. Alphabets with an official letter-for-letter scheme (`EXACT_LOCALLY`:
     bg Streamlined System, ru, uk national 2010, el, ka national 2002) —
     always on-device, so the same text always reads the same way.
  2. The provider's romanization: Google's request carries `dt=rm`, which
     adds a `[null, null, romanizedTranslation, romanizedSource]` segment
     (filtered out before `reassembleSegments()`); returned as `romanized`
     and **saved on the history entry** (`entry.romanized`), because it
     can't be recomputed offline. Google knows the words: Arabic vowels,
     kanji readings, pinyin by word, Hindi schwa deletion.
  3. On-device approximations: Hindi and Bengali (Brahmic, with
     inherent-vowel handling and the common schwa-deletion rule —
     कमल "kamal", समझना "samajhnaa"), Arabic/Persian/Urdu and Hebrew
     (consonants and long vowels only unless vowel marks are present —
     these scripts don't write short vowels, so "mrhba" is the honest
     ceiling without a dictionary), Korean (Revised Romanization by
     syllable decomposition, no sound-change rules), Japanese kana
     (Hepburn; any kanji → `null`, never a half-romanized line), Chinese
     (per-character pinyin from `js/data/pinyin.json`).
  4. Nothing on-device (Thai; Japanese with kanji; Chinese before its table
     loads): `fillRomanizationLater()` in `js/main.js` loads the pinyin
     table, or, online, calls `api.fetchRomanization()` (Google, `sl=<lang>
     &tl=en&dt=rm`, reads index 3). A fetched result is shown if that
     translation is still on screen and saved onto matching history
     entries. Never part of the provider chain; failure = no line.
- `js/data/pinyin.json` (84 KB, ~40 KB compressed) is one Unihan
  `kMandarin` reading per character for U+4E00–U+9FFF, generated by
  `scripts/build-pinyin.mjs` (committed; rerun only to refresh). Loaded
  only the first time a Chinese result needs it; in `sw.js`'s `APP_SHELL`
  so it works offline. Per-character, so a character with several readings
  gets its most common one — Google's pinyin is preferred when present.
- `transliterateFor(lang, text)` returns `null` when there's no scheme or
  nothing changed, which `js/main.js` treats as "don't show a second line".
  `needsRomanization(text)` (any letter outside the Latin script) decides
  whether a line is wanted at all, independent of the language code.
- Greek needs `digraphs` (μπ→b, ντ→d, γκ→g, τσ→ts, τζ→dz, αυ→av, ευ→ev)
  checked before per-character mapping. Don't assume one Cyrillic map fits
  another language (Ukrainian has its own; Serbian/Macedonian would need
  their own maps) — add a map and a `TRANSLITERATORS` entry.
- Pre-existing Bulgarian history saved under the old behaviour has Latin
  text as `translatedText`: `needsRomanization()` is false, no second
  line — harmless, not something to migrate.

## UI layout

- **Look (v3.1.4 clean-up, asked: "slicker, better spaced out")**: cards
  share one recipe — `--radius-lg` corners, `--border`, `--shadow-card`
  (defined in both themes). The result card (`.result-text-wrap`) is
  accent-tinted and holds the translation AND its romanized line
  (`#resultRomanized`, under a hairline); `#resultText` itself has no box
  any more, so `fitResultFontSize()` and copy (`textContent`) are
  unchanged. Settings is grouped: small uppercase section labels
  (`h3.settings-label`) over `.settings-card`s; the pause slider's value
  sits right-aligned in `#phraseGapValue`; problem-log buttons are
  `.pill-btn`s. History rows put the time beside the delete button. The
  active tab's icon sits in an accent pill. Sheets slide up with a grip
  (motion off under `prefers-reduced-motion`). The textarea and its
  overlay moved to 16 px padding together — they must stay identical.
  v3.1.5 used the vertical room the app has instead of squeezing the top:
  two-line dropdown faces ("From"/"To") with a round swap button between
  them, and the offline download strip on its own line underneath.
- No app header — removed to save vertical space. There IS a Settings
  tab (three tabs total: Translate, History, Settings, gear icon,
  `#view-settings`) — this was deliberately re-added by request after a
  long stretch of this project explicitly avoiding one; don't read old
  history/commit messages about "no Settings screen" as still current.
  It holds the theme toggle, the dictation pause-threshold slider
  (`#phraseGapInput` — see Language defaults above), the "Offline
  languages" list (explicitly requested — see Offline translation below),
  the "Problem log" (explicitly requested — see Problem log above), and the
  version tag (see Versioning above). Keep it minimal — this isn't an invitation to
  start accumulating every future preference into a sprawling
  Settings page just because the destination now exists.
- Light/dark theme (`applyTheme()`/`initTheme()` in `js/main.js`,
  `lt_theme` in `localStorage`, default dark) is applied via
  `data-theme="light"|"dark"` on `<html>`, with the light palette defined
  under `:root[data-theme="light"]` in `css/styles.css` — every color in
  the base `:root` needs a real value there too (or the light override
  needs its own), since anything left as a hardcoded hex/rgba outside the
  variable system (as several colors used to be — `.clear-btn`'s overlay,
  the error banner, the tab bar backdrop, the toast) silently stays
  dark-only regardless of the toggle. index.html's inline `<script>` in
  `<head>` (before the stylesheet/body) sets the same attribute from
  `localStorage` synchronously on load — without it there'd be a flash of
  the wrong theme on every launch while `js/main.js` (a module script,
  deferred) loads and runs.
- The language row is collapsible (`#langToggleBtn` / `#langRow`) for the
  same space reason; state isn't persisted across launches, always starts
  expanded.
- `js/main.js`'s `fitResultFontSize()` shrinks the result text as it gets
  longer (stepped, not a formula) so a full sentence stays visible above
  the keyboard instead of scrolling off; called everywhere `resultText` is
  set (translate, restore-from-history, swap).
- Icon-only controls, deliberately not text buttons/pills: `#clearInputBtn`
  (an X-in-circle absolutely positioned inside `.source-text-wrap`, top-right
  corner of the textarea — same pattern as native iOS text fields) and
  `#copyResultBtn` (same positioning, inside `.result-text-wrap`, copies
  `resultText.textContent` via `navigator.clipboard.writeText()` with a
  toast for success/failure). Both `.source-text` and `.result-text` carry
  extra right padding (`44px`) so real text content never renders under
  the floating icon.
- No history-count badge on the History tab, and deleting a single history
  entry (the trash icon on a row) has no confirmation dialog — it deletes
  immediately on tap. "Clear all" (wiping the entire history at once) is
  the one exception that still confirms, since it's a much bigger,
  harder-to-undo action than removing one entry.

## Language dropdowns: short list + "More languages…"

- **Each dropdown shows a short list, not all ~50 languages** (explicitly
  requested in v3.1: "the top 5 or 6 most popular… and a show more
  option"). `shortListHtml()` in `js/main.js` builds `<optgroup>`s:
  **Downloaded** (languages with an offline pack — read straight from
  `lt_offline_packs` so they're at the top even before the offline module
  loads; requested: "once we download a language, that should be at the
  top"), **Recent** (up to `MAX_RECENT_SHOWN` = 4 from the MRU list), and
  **Popular** (`POPULAR_LANGUAGES`: en, es, fr, de, zh, pt), deduped in
  that order, then a last option **"More languages…"** (`__more`). The
  source dropdown also starts with "Detect language".
- **Languages that can be downloaded are marked** (asked for in v3.1.4:
  "only some languages support download… it needs to indicate in the list
  those that can be downloaded"). Only the languages in
  `offline-languages.json` have packs; `offlineAvailableLanguages()` in
  `js/main.js` reads `offline.downloadableLanguages()` (the catalogue's
  `$languages` mapped back through `TO_PACK`, English left out — it's the
  other half of every pack), and remembers it in `lt_offline_available`
  so the next launch marks them before the offline module loads. The
  offline module calls `onPacksChanged` once the catalogue is known (at
  mount, and when a catalogue that failed at startup arrives later). An
  `<option>` holds only text, so a not-yet-downloaded one carries a
  download emoji after the name — "Spanish  ⬇️" (`DOWNLOADABLE_MARK`;
  v3.1.5 asked for an icon instead of the word "downloadable" it said in
  v3.1.4); downloaded ones are already under "Downloaded". The sheet groups languages into **Downloaded**, **Can be
  downloaded** (each with a cloud icon, `data-testid="lang-downloadable"`)
  and **Online only**, A–Z within each, sticky headers, and the search
  hides a section left empty. The browser's own Translator API (Chrome)
  may cover more pairs than this marks; the download strip still appears
  for those — the marking reflects the packs this site ships.
- **The dropdowns are invisible `<select>`s over a styled face**
  (`.lang-pick`: `#sourceLangName` / `#targetLangName` plus a chevron;
  the select is `opacity: 0`, stretched over the face's border). A tap
  still opens the phone's own picker; the face shows the plain name
  (never the ⬇️) under a "From"/"To" caption, and truncates with an ellipsis, which a bare
  `<select>` can't. `setLanguages()` updates the faces
  (`updateLanguageFaces()`), which is one more reason every pair change
  must go through it. Tests still drive the selects themselves
  (`selectOption`, `inputValue`); Playwright treats `opacity: 0` as
  visible.
- **Constructed and dead languages are never offered**
  (`EXCLUDED_LANGUAGES` in `js/main.js`: Esperanto, Interlingua,
  Interlingue, Ido, Volapük, Lojban, Toki Pona, Latin), filtered in
  `renderLanguageOptions()` so it covers the built-in list and any
  server's live list alike (asked for in v3.1.4: "remove daft languages
  like esperanto"). The mocked server list in `tests/helpers.mjs` offers
  Esperanto on purpose, so the test proves it's filtered.
- A native `<select>` can't grow in place on iOS (choosing an option
  closes the picker, and it can't be reopened from script), so "More
  languages…" opens `#langSheet` (`openLanguageSheet()`): a bottom sheet
  with every language (in the sections above), a search box, "Downloaded"
  badges and Done.
  `onSelectChange()` first puts the select back on its previous value
  (`select.dataset.value`), so `__more` never reaches `onLangChange()`.
  Picking from the sheet records the language as recent, so it's in the
  short list from then on.
- **A select can only show a value it has an option for**, so every path
  that changes the pair goes through `setLanguages(source, target)`, which
  rebuilds both short lists around the selection (the selected language
  is added to Recent if it wouldn't otherwise appear) — swap, restore from
  history, the sheet, refreshes. Don't set `el.sourceLang.value` /
  `el.targetLang.value` directly to a language: if it isn't in that
  list, the select silently goes blank.
- The lists re-render after a download finishes or a pack is removed
  (`onPacksChanged` hook from `js/offline/index.js`), and at offline-module
  mount (startup may have dropped evicted packs). That hook calls
  `setLanguages()` only — **not** `refreshLanguageOptions()`, which also
  calls `notifyOfflinePairChange()`: a second pre-warm next to the one
  `onReady` starts meant two model loads at once, and (found by flow 10)
  left the old service worker with an unfinished fetch, so an update could
  never activate.
- MRU (`lt_recent_languages`, capped at `MAX_RECENT_LANGUAGES`): **recording
  is deliberately asymmetric between source and target** —
  `onLangChange()` only records whichever one the user actually just
  changed. Recording both was a real bug: source is "English" almost
  permanently, so it crowded out the far more useful "recently used
  target" signal. `restoreEntry()` records target unconditionally, source
  only if it isn't `'en'`; `swapBtn` records both (a swap makes both
  equally "just used").
- Tests pick languages with `chooseLanguage()` (`tests/helpers.mjs`): the
  short list if the option is there, otherwise "More languages…" and a tap
  in the sheet — the way a person would.

## Startup performance

- The language dropdowns render synchronously from `api.FALLBACK_LANGUAGES`
  on load (`renderLanguageOptions` + `applyLanguageDefaults` in
  `js/main.js` `init()`) — they must **never** wait on
  `api.fetchLanguages()` first. That network call races translation
  mirrors with a 5s-per-attempt timeout (`REQUEST_TIMEOUT_MS` in
  `js/api.js`); blocking initial render on it was the actual cause of the
  app appearing to hang on launch whenever both mirrors were unreachable.
  The live list is fetched afterward in the background and swapped in via
  `refreshLanguageOptions`, which preserves whatever the user already has
  selected.
