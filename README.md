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
Each wrapper records the mode it was drawn in (a `data-m` attribute). A wrapper that arrives later,
such as a cloned node or a body snapshot that Turbo or PJAX puts back, is redrawn if that mode is no
longer the current one, and unwrapped in Off mode. After the extension has stopped (it was reloaded
or removed), wrappers that arrive are unwrapped too.

The extension also runs in `about:blank`, `srcdoc`, `data:`, and `blob:` frames of pages it runs on
(for example, the preview frame of an editor), because the page can move or copy annotated nodes into
them. A page that rewrites a document with `document.open()`, `document.write()`, or
`document.writeln()` (which discard the document's event listeners) is handled too: the extension
re-registers its listeners and annotates the new content. Wrappers that are already in the page when
the first pass starts (a restored snapshot, for example) are checked like wrappers that arrive later.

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
Line breaks follow the browser's own `getSelection().toString()`: every block-level box (by its
computed `display`: `block`, `flex`, `grid`, `list-item`, `table`, and so on, not by tag name) starts
a new line, and a `<p>` is followed by a blank line. Line breaks at the very start and end of the
text are dropped.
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
extension patches a few `Node.prototype` and `CharacterData.prototype` members in the page's own JavaScript world (the extension's
other code runs in a separate world and is not affected):

- `removeChild`, `insertBefore`, and `replaceChild` called with a kept Text node act on its wrapper.
  If the page has just split the node or added siblings next to it, those nodes are moved out next to
  the wrapper first, so nothing is lost or misplaced.
- `before`, `after`, `replaceWith`, and `remove` called on a kept Text node (Svelte, for one, uses
  `anchor.before(node)`) act on its wrapper too, so the new nodes appear next to the annotated text
  at once instead of inside the hidden holder. For `replaceWith` and `remove` the page's Text node
  ends up detached, as it would natively. If the page has already detached the wrapper (for
  example, by clearing the parent's `textContent`), the kept node has no parent as far as the page
  can tell, so `before`, `after`, and `replaceWith` do nothing, as they do natively.
- `parentNode` and `parentElement` of a kept Text node return the element the page put it in, and
  `nextSibling`, `previousSibling`, `firstChild`, and `lastChild` return the page's Text node rather
  than the wrapper. A wrapper whose holder is empty (the page moved its Text node elsewhere and the
  extension has not tidied up yet) is skipped.
- `Selection.prototype.toString` returns the original characters of annotated text (see above).

The getters and `Selection.prototype.toString` stay inert, plain pass-throughs to the native
members, in a document until the extension has annotated something in it (the content script then
signals the page's world with an `h2p-armed` event), so pages with nothing to annotate pay almost
nothing. The methods (`removeChild` and the others) are always active, because their check is only
a null test and a few native reads. Once armed, a patched getter costs a couple of native reads more
than the native one; no hot path relies on a caught exception, and a `Selection.toString()` over a
wide range that contains no annotated text costs about the same as the native call.
`document.open()`, `document.write()`, and `document.writeln()` are wrapped as well, because they
erase the window's event listeners, including the one that arms the getters; the wrappers put it
back. Patched functions and getters look native: they keep the property attributes of the members
they replace, and `Function.prototype.toString` (also patched) reports
`function name() { [native code] }` for them. The patches are installed in `about:blank` and
`srcdoc` frames too. The disguise works per frame: each frame's own `Function.prototype.toString`
covers that frame's patched functions only, so a page can still detect the patches from another
frame (for example, with the `toString` of an `about:blank` iframe). This is camouflage for naive
checks, not a security boundary: a page can also tell by timing, by stack traces, or by looking at
`h2p-s` elements in the DOM.

`<h2p-s>` and `<h2p-o>` are the extension's own tags. A page that has markup with these tag names
of its own (or an `h2p-o` that contains a Text node and sits in an `h2p-s`) will be treated as if
the extension had put it there: its Text node is handled as a kept node once the extension has
armed the patches, and the extension may restore it to plain text. Do not use these tag names.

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
