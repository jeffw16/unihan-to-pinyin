# unihan-to-pinyin
This repo is comprised of a simple script that generates a character to pinyin and jyutping mapping
in JSON from the Unihan database, as well as a Chrome extension, located under `chrome_extension`,
which uses the results of the script to show pinyin above Chinese characters, or to replace them
with pinyin. The extension uses Manifest V3.

## Installing the Chrome extension
The extension is installed unpacked:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select the `chrome_extension/` folder of this repo.

Chrome 116 or later is required.

## Modes
Click the extension in Chrome's Extensions (puzzle-piece) menu, or pin it to keep it on the toolbar, to choose a mode. Changes apply right
away, without reloading the page.

- **Above characters** (the default): pinyin is shown above each Chinese character using the
  browser's built-in `<ruby>` annotation.
- **Pinyin only**: each Chinese character is replaced with its pinyin.
- **Off**: pages are restored to their original text.

Pinyin is looked up one character at a time, with no context. Where Unihan lists more than one
reading for a character, the extension shows the first reading and puts all readings in a tooltip
on that character. For example, 行 is always shown as xíng, never háng, and 地 is shown as de, with
"de dì" in the tooltip.

The extension does not touch text in `<title>`, `<code>`, `<pre>`, form fields, editable regions
(including `designMode`), or existing `<ruby>` annotations. Annotated text that a page moves into one
of those places (for example, `editor.innerHTML += post.innerHTML`) is restored to plain text.

The first pass over a page starts after the window `load` event and an idle callback, so that
server-side-rendered pages (React, Vue) can hydrate undisturbed. If `load` is held up (a hung
iframe or a long-running stream), the pass starts anyway 3 seconds after `DOMContentLoaded`. On
slow pages, annotation therefore appears only once loading has finished, or after that delay. The
work is done in slices of about 8 ms.

The characters and pinyin are drawn with CSS, so the page's own text (`textContent`) is unchanged.
A variation selector or combining mark stays attached to the character before it.
Because drawn text cannot be selected by the browser, the extension handles copying itself: copying a
selection that includes annotated text puts the original Chinese characters on the clipboard (in
Pinyin only mode, the whole original text of each annotated piece the selection touches). Copied
text is plain text. Whitespace is collapsed the way the page shows it (preformatted text keeps its
line breaks), table cells are separated by tabs, and hidden (`display: none`) text is left out.
The extension listens for `copy` on `window` in the bubble phase, after the page's own handlers.
Pages that build their own clipboard text from `getSelection().toString()` get the same text, because
the extension patches `Selection.prototype.toString` in the page's own JavaScript world. A copy that
the page has already handled or blocked (`preventDefault()`, `document.oncopy = () => false`) is
left alone. For the same reason, Ctrl+F does
not match annotated characters while annotation is on (turn the extension off to search), and
`innerText` of annotated elements does not include the drawn characters.

## Compatibility with page scripts
Each annotated Text node is kept alive, hidden, inside an `<h2p-s>` wrapper, so scripts that hold a
reference to it can still update it, and the pinyin is re-rendered. To keep such scripts working, the
extension patches a few `Node.prototype` members in the page's own JavaScript world (the extension's
other code runs in a separate world and is not affected):

- `removeChild`, `insertBefore`, and `replaceChild` called with a kept Text node act on its wrapper.
  If the page has just split the node or added siblings next to it, those nodes are moved out next to
  the wrapper first, so nothing is lost or misplaced.
- `parentNode` and `parentElement` of a kept Text node return the element the page put it in, and
  `nextSibling`, `previousSibling`, `firstChild`, and `lastChild` return the page's Text node rather
  than the wrapper.

Limitation: `childNodes`, `children`, `querySelector`, and similar are not patched, so a script that
indexes `parent.childNodes` by position sees the `<h2p-s>` wrapper where its Text node was. If the
extension is reloaded or removed while a page is open, the annotations on that page are removed the next time the page changes or is interacted with.
XHTML documents (`application/xhtml+xml`) are supported.

## Running the generation script
The generation script is `generate_mappings.py` and runs on Python 3.7 or later. It generates both
pinyin and jyutping output files. The output format is JSON. The pinyin output is written to
`chrome_extension/data/hanzi_to_pinyin.json` (used by the extension) and also to
`hanzi_to_pinyin.json` (used by `hanzi_to_pinyin.py`). The jyutping output is written to
`hanzi_to_jyutping.json`.

Data is taken from the Unihan database. It is available for download at https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip

Place the `Unihan_Readings.txt` from the Unihan database file in the base directory of your local
copy of this repo.

## Using the data
It's as simple as loading your JSON file into memory and doing substitutions for each word.

An example that reads input from stdin and outputs into stdout is located at `hanzi_to_pinyin.py`.
