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

The extension does not touch text in `<title>`, `<code>`, `<pre>`, form fields, editable regions,
or existing `<ruby>` annotations.

The characters and pinyin are drawn with CSS, so the page's own text (`textContent`) is unchanged.
Because drawn text cannot be selected by the browser, the extension handles copying itself: copying a
selection that includes annotated text puts the original Chinese characters on the clipboard (in
Pinyin only mode, the whole original text of each annotated piece the selection touches). Copied
text is plain text. For the same reason, Ctrl+F does not match annotated characters while annotation
is on (turn the extension off to search), and `innerText` of annotated elements does not include the
drawn characters.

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
