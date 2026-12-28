# Translate History

A mobile-first Progressive Web App for translating text, with every
translation saved automatically to a searchable local history.

- Runs entirely in the browser — **no backend, no accounts, no login**.
- Translates live as you type (word by word), no button to press. Result
  text shrinks as the translation gets longer, so it stays visible above
  the keyboard.
- Translates via a public [LibreTranslate](https://libretranslate.com/)
  server and other free providers (**no API key required** — see
  Translation server below). If every server is unreachable, it falls
  back to your own translation history and then a small bundled
  word-for-word dictionary as a last resort (see below).
- Every translation into a non-Latin script (Bulgarian, Russian, Greek,
  Chinese, Japanese, Korean, Hindi, Arabic, Thai, Hebrew, …) shows the
  real native-script result plus a smaller romanized line underneath, in
  the result and in History, so you can read it aloud without knowing the
  script — same idea as the real Google Translate app. It never replaces
  the actual translation. Online it uses Google's romanization where that
  reads better; offline it's worked out on the phone (Thai, and Japanese
  with kanji, only get one when Google has answered at least once for that
  text).
- Dictating with the keyboard's mic types straight into the input box, so
  without help everything you say in one sitting would pile up into one
  ever-growing block. After a pause (adjustable in Settings, default 4s,
  or turn it Off to disable this and just let text pile up as before)
  the next thing you say starts a fresh phrase instead of tacking onto
  the last one. What you just said stays on screen with its translation
  for as long as you're not saying anything new — the box only makes way
  for the next phrase at the moment you actually start it. A small
  red/green dot under the input box shows whether you're still within
  that pause window (red) or a new phrase is ready to start (green, also
  shown whenever the box is empty; hidden entirely when the pause
  feature is Off).
- A small copy icon sits on the translated text — tap it to copy the
  result to your clipboard. The input box has a matching small clear
  (✕) icon in its corner instead of a separate "Clear" text link.
- The language dropdowns are short: languages you've downloaded for
  offline use at the top, then a few you used recently, then the popular
  ones (English, Spanish, French, German, Chinese, Portuguese). Languages
  that can be downloaded for offline use carry a ⬇️ icon, and once you
  pick one, a "Use … offline" strip under the dropdowns downloads it in
  one tap. "More languages…" at the bottom opens the full list
  with a search box, grouped into Downloaded, Can be downloaded and
  Online only. Constructed and dead languages (Esperanto, Latin and the
  like) aren't offered.
- Minimal chrome — no header, and the language row can be collapsed to
  make more room for reading.
- History is stored locally in **IndexedDB** and persists forever on the
  device until you delete it. Deleting a single entry is immediate, no
  confirmation prompt — only "Clear all" (wiping everything at once)
  still asks first.
- Light and dark mode, switchable in Settings (defaults to dark).
- Installable as a PWA, optimized for iPhone Safari.

## Running it

Any static file server works for the app itself — the app code has no
build step:

```sh
python3 -m http.server 8080
# then open http://localhost:8080 in a browser
```

Offline languages need the assembled site (vendored engine + models),
which GitHub Actions builds and deploys. To build and serve it locally:

```sh
npm ci
npm run build -- --langs bg      # writes _site/ (downloads the bg models)
node tests/serve.mjs _site 8080  # http://127.0.0.1:8080/easytranslator/
```

`npm test` runs the local test suite (see `HANDOVER.md`).

To install on iPhone: open the site in Safari, tap the Share icon, then
**Add to Home Screen**.

## Translation server

The app tries three independent, key-free providers and remembers
whichever one works: Google Translate's free, undocumented public
endpoint (the one browser extensions and "free Google Translate"
libraries use — not the official paid Cloud API, which would need a
billing-linked key this app has nowhere safe to hide); then a couple of
public LibreTranslate mirrors; then [MyMemory](https://mymemory.translated.net/),
a separate independent public translation API. Whichever one actually
answers is remembered so it's tried first next time — there's no way to
pin a specific one manually, it's fully automatic.

## When something goes wrong

Settings → **Problem log** keeps a record of what the app did and any
errors (downloads, retries, freezes, the app being closed mid-download) —
on your phone only, never sent anywhere, and without anything you typed.
Tap **Copy** or **Share** and paste it into a message when reporting a
problem.

## Speed and offline

Once you've opened the app online once, it opens instantly from its saved
copy — online, offline, or on one bar of signal — and works in airplane
mode, from the Home Screen or a browser tab. A new version is picked up in
the background and the app reloads onto it once, a second or two after
opening. Each translation is answered
by the fastest thing that can answer it:

1. **Your own history first — before the network, not after it.** If
   you've translated this exact phrase before, it comes straight back
   from local storage with no request at all: instant, and identical
   whether you're online or completely offline. This works for *any*
   language pair and keeps getting faster the more you use the app.
2. **On-device translation, for brand-new text with no network.** Tap the
   **Offline** button at the end of the language row once per language;
   it fetches both directions (to and from English), one file at a time,
   and shows a tick when done. A shaky connection is retried automatically;
   if it still fails you're told why in plain words, what's downloaded is
   kept, and the button turns into ↻ to pick up where it stopped. From then on new text in that
   language translates on your device: in Chrome/Edge through the
   browser's own built-in translator where available, everywhere else
   (iPhone Safari included) through a small open-source engine (Bergamot,
   the one inside Firefox Translations) with Mozilla's compact models.
   Two downloaded languages also translate between each other via English
   ("Offline translation via English"). When you're online and the server
   is slow, you see the on-device result after ~0.6 s and the server's
   wording replaces it when it arrives; anything first translated offline
   is quietly upgraded the next time you're online.
3. **Bundled word dictionary**, only if nothing above can answer. A small
   built-in word-for-word list (~500 entries for English → Bulgarian),
   labeled "approximate, not a full translation".

Downloads are never automatic, and they never silently fill your phone:
offline languages share a budget (at most 400 MB, and never more than half
the space the browser offers). If a new one doesn't fit, the app asks which
least-recently-used language to remove first. Settings → Offline languages
lists what's installed, how much space it uses, and lets you remove any of
it. On iPhone, install to the Home Screen *before* downloading — downloads
made in a Safari tab don't carry over to the installed app.

## Settings

The Settings tab (gear icon) holds the few things that are actually
adjustable: light/dark appearance, the dictation pause-duration slider,
the offline languages you've downloaded, and the app version at the
bottom. Kept deliberately small — this isn't
meant to grow into a catch-all preferences page.

## Project layout

- `index.html` — app shell and markup; also has a tiny inline script in
  `<head>` that applies the saved light/dark theme before first paint
- `css/styles.css` — mobile-first styling, light and dark themes via
  CSS variables (`:root[data-theme="light"]`)
- `js/api.js` — translation client: Google, LibreTranslate mirrors, MyMemory
- `js/db.js` — IndexedDB wrapper for history
- `js/transliterate.js` — romanization for non-Latin scripts, shown as a
  second line under the real translation (`js/data/pinyin.json`: Chinese
  readings, from the Unicode Unihan database, built by
  `scripts/build-pinyin.mjs`)
- `js/dictionary.js` — bundled word-for-word dictionary, last resort when
  no server is reachable and there's no matching history entry to replay
- `js/main.js` — UI wiring: tabs, translate flow, history, the short
  language lists and the "More languages…" sheet
- `js/offline/` — on-device translation: `native.js` (browser Translator
  API), `bergamot.js` (WASM engine), `storage.js` (downloads, budget,
  Cache Storage), `index.js` (routing, download button, Settings list)
- `sw.js` — service worker: opens the app from its saved copy (instant
  launch, works offline), picks up new versions, and serves downloaded
  models cache-first
- `scripts/build-site.mjs` — assembles the deployed site: app, vendored
  engine, models and `models/registry.json` (run on GitHub Actions)
- `tests/` + `.github/workflows/pages.yml` — the automated test lab (see
  `HANDOVER.md`)
- `manifest.webmanifest` — PWA install metadata
- `icons/` — app icons (source/regen instructions in `scripts/icon-source.html`)

## Privacy

No data ever leaves your device except the text you choose to translate,
which is sent directly from your browser to whichever translation service
answered last (see Translation server above). There is no analytics, no
accounts, and no server of ours in the loop.
