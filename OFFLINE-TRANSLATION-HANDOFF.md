# Handoff: make translation work offline

> **Status: implemented in v3.0 (developed as 2.1.x).** This is the historical brief. The
> shipped design is documented in `CLAUDE.md` → "Offline translation
> (on-device)" and "Test lab"; read those, not this, for how it works now.

Written for a more capable model to pick up and actually attempt. This
is not a fresh idea — it's the **third time** this exact feature has
been on the table for this app, and the second attempt left real scar
tissue. Read this whole document, and the git history it points to,
before writing code. Skipping that is how you repeat a crash that's
already been found and removed once.

## What "offline" already means in this app today

Three layers already exist, and none of them is what's being asked for
now:

1. **The app shell itself works offline** — `sw.js` caches it, no work
   needed here.
2. **Repeating something already translated works offline** —
   `findHistoryMatch()` / `translationIndex` in `js/main.js` replay a
   prior real translation from this device's own history, exact match
   only, full quality, zero network. This already covers "I said this
   phrase before and now I have no signal."
3. **A tiny bundled word list for English→Bulgarian** — `js/dictionary.js`,
   ~500 entries, word-for-word substitution, explicitly labeled
   "approximate, not a full translation." Last resort, one language
   pair, not real translation.

**What's actually missing, and what this handoff is about:** translating
*new* text, that's never been seen before, for language pairs the user
hasn't already used online, with no network connection at all. That's
the hard version of "offline," and it's the one that's been tried and
removed twice already.

## The prior attempt — full paper trail

This app had working on-device neural translation once. It was removed
by deliberate request, not because it was unsalvageable, but because
what shipped had real, user-facing crash behavior for part of its
scope. Read these commits in order if you want the actual story instead
of this summary (`git log --oneline --all | grep -iE "nllb|offline|model"`
finds all of them):

- `5148a66` — the original build. `js/translate-worker.js` ran
  `@xenova/transformers` (transformers.js) in a Web Worker; small,
  dedicated bilingual models were downloaded on-demand per language
  pair, strictly opt-in (never triggered just by selecting a language).
  Once downloaded, that pair translated instantly with zero network.
- `8042862` — fixed a ~16s startup hang (unrelated root cause: the
  language dropdowns were blocking on a network call — see "Startup
  performance" in `CLAUDE.md`, still true today, don't reintroduce this
  class of bug). Also: switched to jsdelivr's `+esm` endpoint with an
  esm.sh fallback after a non-ESM bundle path produced a confusing
  syntax error that looked like a network failure; fixed a bug where a
  failed CDN import cached a rejected promise forever, so "retry" replayed
  the same failure without ever hitting the network again.
- `43d9932` — the service worker's `activate` handler was deleting
  *any* cache not matching the current version, which also destroyed
  the separate Cache Storage entry transformers.js uses to persist
  downloaded models. Since this project bumps the version on every
  push, every downloaded model was being silently wiped on every
  deploy. Fixed by scoping deletion to only the app's own
  `CACHE_PREFIX`-matching caches (**this exact fix is still live** in
  `sw.js` today — if you reintroduce model caching, make sure whatever
  cache it uses is either covered by that scoping or explicitly
  excluded from it, don't just assume it's handled).
- `e3b64f9` — self-healing for a model the browser silently evicted
  from Cache Storage: `runTranslate()` had to detect "recorded as
  downloaded but actually throws" and fall back to re-showing the
  download option with a clear message, instead of hard-failing the
  same way on every keystroke forever.
- `4f0f834` — **the actual crash.** Not every language pair has a small
  dedicated bilingual model. The fallback for pairs that don't
  (Bulgarian was the one actually hit) was NLLB-200 — several hundred
  MB — and that is confirmed too much for mobile Safari's WebView
  memory budget. Reported symptom: the download would run for a while,
  then take the whole app down. Fixed at the time by refusing to even
  attempt that fallback (clean "not available offline" message instead
  of a download that reliably crashes), which is a smaller, safer fix
  than what came next.
- `3895e64` — the whole feature was removed outright, not just the
  crash-prone fallback. The explicit standing reason, from `CLAUDE.md`'s
  Translation Backend section: *"large per-pair downloads, plus a
  crash-prone fallback for pairs like Bulgarian with no small model."*
  Note that pairs *with* a dedicated small model had apparently stopped
  crashing by this point — the removal was a scope/complexity call by
  the user, not proof the whole approach was dead. That's worth knowing
  before deciding whether to revive it as-is, fix its remaining rough
  edge, or replace it with something else entirely.

`CLAUDE.md` still says, in the present tense: *"Don't reintroduce a
model-download feature without that being an explicit, deliberate
ask."* This handoff **is** that explicit ask. Update that line once you
land on an approach — don't leave it contradicting whatever ships.

## Constraints that haven't changed and aren't up for debate

- **No backend.** This is a static, client-only PWA — no accounts, no
  server of this project's own. Whatever runs the model runs entirely
  in the browser. Don't quietly introduce a server as "the simple fix."
- **iOS Safari is the real target**, not just "a browser." Confirm
  current WebGPU/WASM support and realistic memory limits in Safari's
  WebView specifically before picking a runtime — the last attempt's
  "several hundred MB crashes mobile Safari" finding may or may not
  still be the exact threshold, but the category of constraint (mobile
  WebView memory is tight, tighter than a desktop browser) should be
  assumed true until you've actually verified otherwise on a real
  device.
- **This sandbox cannot verify any of this.** Network egress here is
  GitHub-only (same restriction the last attempt ran into — see
  `8042862`'s note about jsdelivr/huggingface.co being blocked by org
  policy, not just flaky). You cannot download a real model file, run
  real inference, or observe a real memory crash from this environment.
  Whatever you build has to be handed back to the user for real-device
  testing before it can be called done — exactly like every dictation
  fix in this project's history needed real iPhone confirmation that
  no amount of local simulation could substitute for.
- **Don't touch the dictation phrase-splitting system to do this.**
  `js/main.js`'s `committedWordCount` / `committedPrefixSnapshot` /
  `#sourceOverlay` machinery (see `CLAUDE.md`'s Language Defaults
  section — seven design iterations, real device crashes, read it
  before going near `scheduleTranslate()` or the `input` listener) is
  unrelated to which translation backend answers, but it's easy to
  break by accident if you're restructuring how/when `runTranslate()`
  gets called (e.g. to check "are we offline, try the local model
  first"). If your change touches that function's call sites, verify
  `regression_no_writes.js`'s invariant (zero writes/selection calls on
  `sourceText` during a simulated dictation session) still holds — see
  `HANDOVER.md`'s Testing section for how that's actually been verified
  in this project (no committed suite; ad hoc Playwright against a
  local server with mocked endpoints).
- **Keep Settings minimal.** If this needs a UI (a download button, a
  per-pair availability indicator), follow the existing "icon-only,
  positioned like a native iOS control" pattern already used for
  `#clearInputBtn`/`#copyResultBtn`, and don't let it balloon into a
  general preferences page — `CLAUDE.md`'s UI layout section is
  explicit about this.

## Questions worth answering before writing code

These weren't fully answered last time, or the landscape may have moved
since — actually check current state rather than assuming either the
old findings or your own training-data knowledge are still accurate:

1. **Has the small-model landscape for browser-side MT improved?** The
   last attempt used transformers.js (now distributed as
   `@huggingface/transformers`) with per-pair dedicated models. Are
   there now smaller/faster quantized options, or a genuinely small
   multilingual model (not NLLB-200-sized) that covers more pairs
   without the per-pair download cost? Check current model zoo state,
   don't assume January-2026-era knowledge is still current.
2. **What's Safari's actual current WebGPU status?** This determines
   whether inference is WASM-only (slower, safer memory-wise,
   historically more consistent on iOS) or can use WebGPU (faster,
   less proven on Safari as of the last attempt).
3. **Should this cover all language pairs, or a deliberately small,
   honest subset?** Given the exact failure mode last time was "falls
   back to something huge for pairs with no small model," the simplest
   way to never repeat that crash is to not offer offline translation
   for pairs that don't have a genuinely small model, full stop — no
   fallback-to-something-bigger at all. That's a product decision, not
   just a technical one; surface it to the user rather than deciding
   unilaterally.
4. **Does the download/storage UX need to change** given it's now
   competing conceptually with the already-fast "instant replay from
   history" feature? Users may not immediately understand why a phrase
   they've typed before is instant but a new one with the pack
   downloaded still takes a moment — worth a sentence of UI copy, not
   a redesign.

## Suggested shape of the work, not a prescription

1. Research current state of browser-side MT (model size vs. quality vs.
   Safari compatibility) rather than re-deriving 2026-era assumptions.
2. Decide scope explicitly: which language pairs, what happens for
   pairs outside that scope (clean "not available offline," never a
   giant fallback model).
3. Implement behind the same opt-in pattern as before (never auto-
   triggered by selecting a language), reusing what's provably fixed
   from the prior attempt (the cache-scoping fix in `sw.js`, the
   rejected-promise retry bug, the self-healing-on-eviction pattern) —
   check `git show <hash>` on the commits above for the actual diffs if
   you want to lift the fix directly rather than rediscovering it.
4. Keep `scheduleTranslate()`/`runTranslate()`'s existing structure and
   call sites intact; add the offline-model path as another provider
   in the existing fallback chain (`js/api.js`'s `translateText()`
   already has a clean three-provider fallback pattern with per-session
   failure demotion — a fourth, on-device "provider" that's tried
   first when available fits that shape naturally).
5. Verify `regression_no_writes.js`'s invariant still holds.
6. Hand back to the user for real iPhone testing before considering
   this done — this cannot be verified from this sandbox, full stop.
7. Update `CLAUDE.md`'s Translation Backend section (the "no on-device
   model" paragraph is now stale) and `README.md`'s offline section
   once something real ships.
