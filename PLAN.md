# Plan: move to Manifest V3 and show pinyin above characters

Written by reading the code; nothing was run in Chrome yet.

## 1. How the extension works today

- **`chrome_extension/manifest.json`** uses `manifest_version: 2`. Current Chrome no longer runs Manifest V2 extensions, so this is the only thing that strictly blocks loading. It has one content script, `chrome_extension.js`, on all http and https pages, top frame only, with the `storage` permission and an `options_page`.
- **`chrome_extension/chrome_extension.js`** (639 KB):
  - Line 1 is the whole pinyin mapping pasted in as a JavaScript object (41,377 characters), parsed on every page.
  - Line 2 walks every element, including `<title>`, `<script>`, `<style>`, and form fields.
  - Modes:
    - 0 (the default) replaces each character with its pinyin, so the characters disappear.
    - 2 writes the pinyin next to each character.
    - 1 is off.
  - It runs once. New content isn't annotated, option changes need a page reload, and the original text can't be restored.
- **`options.html` and `options.js`** are three buttons that save the mode. The page doesn't show the current mode.
- **Data:**
  - 40 pinyin entries have two readings, for example `地: "de dì"`, and the extension prints both.
  - `hanzi_to_jyutping.json` (Cantonese) exists but the extension doesn't use it.
- **`generate_mappings.py`** writes only the root JSON files. Copying the data into the extension was a manual paste.
- **`hanzi_to_pinyin.crx`** is an old Manifest V2 build.
- **README:** says "with hanzi" where it should say "with pinyin," and tells users to install the `.crx`.

## 2. Moving to Manifest V3

| Item | Action |
|---|---|
| `manifest_version: 2` | Change to 3. |
| Mapping pasted into the content script | Ship `data/hanzi_to_pinyin.json`. A background service worker loads it once and answers lookups for only the characters on each page. |
| `options_page` | Switch to `options_ui`, and add an `action` popup that reuses `options.html` as a quick toggle. |
| `chrome.storage.sync` | Unchanged. Add `chrome.storage.onChanged` so mode changes apply without a reload. |
| Content Security Policy, remote code, inline scripts | Nothing needed; none of these are used. |

A simpler alternative is to load the data as a separate content-script file. It needs no service worker, but every page still parses 638 KB.

Draft `manifest.json`:

```json
{
  "manifest_version": 3,
  "name": "Hanzi to Pinyin",
  "version": "2.0.0",
  "description": "Shows pinyin above Chinese characters.",
  "minimum_chrome_version": "116",
  "permissions": ["storage"],
  "background": { "service_worker": "background.js" },
  "action": { "default_title": "Hanzi to Pinyin", "default_popup": "options.html" },
  "options_ui": { "page": "options.html", "open_in_tab": false },
  "content_scripts": [{
    "matches": ["http://*/*", "https://*/*"],
    "js": ["content.js"],
    "css": ["content.css"],
    "run_at": "document_idle",
    "all_frames": true
  }]
}
```

## 3. Showing pinyin above each character

- **Markup:** use the browser's built-in ruby annotation (`<ruby>你<rt>nǐ</rt>好<rt>hǎo</rt></ruby>`). It places the pinyin centered over each character and holds up under line wrapping, zoom, and font changes. Use one `<ruby>` per run of Chinese characters.
- **Annotate one character at a time,** because the data is per character. Annotating whole words would need a word segmenter, which is out of scope.
- **Text replacement:**
  - Find text nodes with a TreeWalker that skips `script`, `style`, `noscript`, `textarea`, `input`, `select`, `option`, `title`, `code`, `pre`, `svg`, `math`, existing `ruby` and `rt`, editable regions, and the extension's own output.
  - Wrap each processed node in a custom `<h2p-s>` element and keep the original string in a `WeakMap`, so turning the extension off restores the exact text.
- **Styling (`content.css`):** `rt` at `0.5em`, normal weight and style, and `user-select: none` so copied text contains only the characters. Lines get taller and characters spread wider; that comes with ruby.
- **Pages that change after loading:** a MutationObserver batches changes for 250 ms and ignores the extension's own `<h2p-s>` output, so it doesn't re-process it. Work runs in 8 ms slices during idle time, so long pages stay scrollable.
- **Characters with more than one reading:** use the first reading and show all readings as a tooltip. There's no context-aware choice, so 行 is always xíng; the README should say so.
- **Modes:** keep the stored values.
  - 2 (above) becomes the default.
  - 0 (pinyin only) becomes reversible.
  - 1 is off.

The analysis included rough code for `content.js`, the observer, and `background.js`. This plan leaves that code out; it gets written during implementation.

## 4. File-by-file changes (in order)

1. `chrome_extension/manifest.json`: replace with the draft above.
2. Delete `chrome_extension/chrome_extension.js`. Add `content.js`, `content.css`, and `background.js`.
3. Add `chrome_extension/data/hanzi_to_pinyin.json`.
4. `options.html` and `options.js`:
   - Use radio buttons labeled "Above characters," "Pinyin only," and "Off."
   - Show the current mode, and show "Saved" when it changes.
   - Move the script tag inside `<body>`.
5. `generate_mappings.py`: write the output into `chrome_extension/data/`, open the input with `encoding='utf-8'`, and close it with `with`.
6. `README.md`:
   - Fix the "with hanzi" typo.
   - Replace the `.crx` instructions with "Load unpacked."
   - Use the https Unihan link.
   - Document the modes and the multiple-readings limitation.
7. Delete `hanzi_to_pinyin.crx`.

**Out of scope:** jyutping mode, context-aware readings, shadow DOM, icons, publishing to the Chrome Web Store, a license or data attribution, refreshing the Unihan data, and automated tests.

## 5. Manual test plan

1. In `chrome://extensions`, choose **Load unpacked** and select `chrome_extension/`. Expect no errors.
2. On `zh.wikipedia.org/wiki/汉语拼音`:
   - Pinyin appears above each character.
   - The tab title, search box, code blocks, and the page's own ruby are untouched.
   - Wrapping works at narrow widths and at 200% zoom.
3. Traditional characters, plus rare characters such as 𰻝, and 地 and 万, each show a single reading.
4. Pages that keep loading content (Weibo, Bilibili, or Zhihu comments):
   - New text is annotated within about half a second.
   - Text boxes and editors still work normally.
   - The Performance panel shows no observer loops.
5. Switch modes from the popup without reloading. Turning it off restores `innerText` exactly, and repeated switching doesn't nest elements.
6. Long article: the page stays scrollable while annotation runs.
7. English-only page: nothing happens.
8. Stop the service worker, and then reload the extension, with a tab open. Lookups still work, and the console stays quiet.
9. Copying gives characters only. Check whether Ctrl+F matches across characters.

## 6. Open questions for the owner

1. **Sites built with React or Vue:** replacing text nodes on these sites can break re-rendering. Add a per-site disable list, or annotate only when the user clicks?
2. **Default mode:** make "above" the default? Keep "pinyin only" at all?
3. **Loading the data:** service-worker lookup (recommended), or the simpler data-file content script?
4. **`all_frames`:** annotate embedded frames, which is new behavior, or keep top frame only?
5. **Pinyin size:** offer a setting?
6. **The 40 characters with two readings:** always use the first, or add a Simplified/Traditional option?
7. **Distribution:** unpacked only, or the Chrome Web Store? The store requires icons, a privacy statement, and a justification for access to all sites.
8. **Jyutping:** include it now, or later?
