#! /usr/bin/env python3

import json
import os
import sys

# Resolve paths relative to the repo root so the script works from any directory.
base_dir = os.path.dirname(os.path.abspath(__file__))

input_file = os.path.join(base_dir, 'Unihan_Readings.txt')

if not os.path.isfile(input_file):
    print(
        'Error: Unihan_Readings.txt was not found at ' + input_file + '.\n'
        'Download Unihan.zip from https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip '
        'and place Unihan_Readings.txt in the repo root (see "Running the generation script" '
        'in the README).',
        file=sys.stderr,
    )
    sys.exit(1)

# The pinyin data is written into the Chrome extension, which loads it at runtime.
extension_data_dir = os.path.join(base_dir, 'chrome_extension', 'data')
os.makedirs(extension_data_dir, exist_ok=True)
output_file_mandarin = os.path.join(extension_data_dir, 'hanzi_to_pinyin.json')

# The root-level copies are kept because hanzi_to_pinyin.py and the README
# refer to them, and the extension does not use jyutping.
output_file_mandarin_root = os.path.join(base_dir, 'hanzi_to_pinyin.json')
output_file_cantonese = os.path.join(base_dir, 'hanzi_to_jyutping.json')

mapping_mandarin = {}
mapping_cantonese = {}

with open(input_file, 'r', encoding='utf-8') as file_handler:
    for line in file_handler:
        # skip comments
        if line[0] == "#":
            continue

        # get rid of \n character at end of line
        line = line[:-1]
        try:
            unicode_value_raw, field, definition = line.split('\t')
        except ValueError as val_err:
            continue

        # only get the Mandarin and Cantonese fields
        if field != 'kMandarin' and field != 'kCantonese':
            continue

        unicode_value = int(unicode_value_raw[2:], 16)
        han_character = chr(unicode_value)
        # .encode('utf-8')

        if field == 'kMandarin':
            mapping_mandarin[han_character] = definition
        elif field == 'kCantonese':
            mapping_cantonese[han_character] = definition

# For debugging purposes only:
# json_str = json.dumps(mapping_mandarin, ensure_ascii=False)
# print(json_str)

for path in (output_file_mandarin, output_file_mandarin_root):
    with open(path, 'w', encoding='utf-8') as json_file:
        json.dump(mapping_mandarin, json_file, ensure_ascii=False)

with open(output_file_cantonese, 'w', encoding='utf-8') as json_file:
    json.dump(mapping_cantonese, json_file, ensure_ascii=False)
