# Plan: context-aware readings for polyphonic characters (多音字)

Written from reading the code and the shipped data. Nothing was downloaded or run in Chrome, so every size and accuracy figure is an estimate that Phase 0 must measure, and the notes on source formats and licenses are from memory.

## 0. Findings that change the brief

- **长 is currently always zhǎng, not cháng.** The shipped data has `"长": "zhǎng"`, so 长城 and 很长 are wrong today, and 长大 and 行长 are right only by accident. The fix is default cháng, with zhǎng by phrase.
- **行 is always xíng.** That is the right default; háng is needed in 银行, 行业, and 一行字.
- **The 40 two-reading entries are not polyphone lists.** Per the Unihan spec as recalled, two `kMandarin` values mean "first preferred in mainland China, second in Taiwan" (誰 `shuí shéi`, 髮 `fà fǎ`). Today's tooltip (`content.js:320,325`) therefore shows a regional variant, not alternative readings.
- **Other current defaults:**
  - 地 = de, so 地上 is wrong.
  - 得 = dé, so 跑得快 is wrong.
  - 都 = dōu, 着 = zhe, 了 = le, 重 = zhòng, 乐 = lè, 觉 = jué, 还 = hái, 为 = wèi.
  - 单 = dān, 曾 = céng, 仇 = chóu, 解 = jiě, 朴 = pǔ, 区 = qū, 蚌 = bàng.
- **Two example corrections:**
  - 单于 is chányú (a Xiongnu title), not the surname reading; the surname is Shàn (姓单).
  - 六安 as Lù'ān is contested: local and government usage says Lù, while recent editions of 现代汉语词典 give only liù. Treat it as an owner decision.
- **Tooling:** the repo has no LICENSE, no tests, and no `package.json`. Node 22 and Python 3.13 are present; `pypinyin` and `jieba` are not installed, and `Unihan_Readings.txt` is gitignored and absent.

## 1. Taxonomy

| Class | Examples | Handled by |
|---|---|---|
| Word-dependent | 银行 háng / 行人 xíng; 长大 zhǎng / 长城 cháng; 重新 chóng / 重要 zhòng; 音乐 yuè / 快乐 lè; 睡觉 jiào / 觉得 jué; 都市 dū / 都是 dōu; 还钱 huán / 还是 hái; 爱好 hào / 好人 hǎo; 认为 wéi / 为了 wèi; 和面 huó / 和平 hé | Phrase dictionary |
| Function words (by part of speech) | 了 le / liǎo (了解, 受不了); 着 zhe / zháo (着急) / zhuó (着手); 得 de / dé (得到) / děi (我得走); 地 de / dì; 的 de / dì (目的) / dí (的确) | Dictionary plus a few rules |
| Part of speech, same word | 教 jiāo (verb) / jiào (教室); 数 shǔ (verb) / shù (noun); 传 chuán / zhuàn (传记); 朝 cháo / zhāo; 一行人 xíng / 一行字 háng | Dictionary; the rest marked ambiguous |
| Surnames | 单 Shàn, 曾 Zēng, 仇 Qiú, 解 Xiè, 朴 Piáo, 区 Ōu, 查 Zhā, 华 Huà | Curated list plus a trigger rule |
| Place names | 蚌埠 Bèngbù, 重庆 Chóngqìng, 厦门 Xiàmén, 大栅栏 Dàshílànr, 六安 (contested) | Curated list |
| Lexical neutral tone | 东西 dōngxi (thing) / dōngxī (east-west), 地方 dìfang, 头发 tóufa | Follow the source; tests accept both |
| Tone sandhi | 一个 yí, 一起 yì, 不是 bú, 你好 ní hǎo | Section 5 |
| Erhua | 哪儿 nǎr, 一点儿 / 儿子 érzi | Keep ér in v1 (open question) |
| Script and region | Simplified merges: 发 = 發 fā / 髮 fà, 干 = 乾 gān / 幹 gàn, 斗 = 鬥 dòu / 斗 dǒu. Traditional 著 has four readings. Taiwan differs (和 hàn, 垃圾 lèsè) | Keys in both scripts; mainland standard only |

## 2. Approaches

**(a) Phrase dictionary with segmentation.** This is the main lever. The options differ in how they pick among overlapping matches:

- **Forward max match** is simplest but fails on overlaps. In 很多人参加, it takes 人参 (shēn) before 参加.
- **Bidirectional match** fixes some overlaps with no principled tie-break.
- **A lattice (DAG) scored by word frequency**, as jieba does, resolves overlaps properly. It needs the default-reading words too, as "guards."
- **The cheap version** builds the lattice only in a window around each polyphonic character. Most text is monophonic, so most text is never segmented.

**(b) Hand rules.** Needed for about 10 function characters where no dictionary helps (我得走, 慢慢地, 吃不了). Small and testable, but brittle beyond a short list.

**(c) Statistical or ML model.** Reject for now. BERT-class models such as g2pW are hundreds of megabytes. Small ones such as g2pM still need an inference runtime in the service worker, add megabytes and cold-start latency, and gain little over (a) + (b) on web text.

**(d) Marker and click-to-choose.** Honest about residual errors and cheap as a marker with a tooltip. Persisted click-to-choose is a later phase.

**Recommendation:** (a) with a windowed frequency lattice, plus (b) as about 15 ordered rules applied only where no phrase matched, plus (d) as a dotted underline and tooltip of alternatives on low-confidence characters. Priority order: curated overrides, then phrases, then rules, then the frequency default.

## 3. Data pipeline

**Sources**

- **Unihan** (already used; Unicode license, needs a notice):
  - Keep `kMandarin`.
  - Add `kHanyuPinlu` (readings with frequency counts for about 3,800 common characters) to pick the default.
  - Add `kXHC1983`, `kTGHZ2013`, and `kHanyuPinyin` for the candidate set. Limit `kHanyuPinyin` to characters the other two lack, because it is full of archaic readings.
- **Phrase readings:** pypinyin's `phrases_dict`, pinned in `requirements-dev.txt`. It is MIT-labeled. Its upstream, phrase-pinyin-data, aggregates several sources, and one file may be CC-CEDICT-derived. Verify the provenance in Phase 0.
- **Word frequencies:** jieba's `dict.txt` (MIT), for lattice scores and pruning.
- **Curated file:** a new `data_src/overrides.tsv` for surnames, place names, and corrections. It always wins.
- **Not shipped:** CC-CEDICT (CC BY-SA 4.0). Share-alike would attach to the generated JSON. Use it at most as a development cross-check.

**Default reading per character**

1. Curated override.
2. Highest `kHanyuPinlu` count.
3. Otherwise the first `kMandarin` value.

This gives 长 cháng, 得 de, and 地 de. 地 de is safe only because words like 地上 get guard entries. Assert a hand-reviewed list of about 150 top polyphones in tests so data refreshes cannot silently flip a default.

**Filtering**

1. Keep only phrases containing at least one polyphonic character (two or more candidates after trimming).
2. Mark a phrase as an **override** if any reading differs from the default. Store only the differing positions, for example `"银行": "1:háng"`.
3. Keep a default-reading phrase as a **guard** only if it is frequent (top N in jieba) and overlaps an override phrase. For example, 参加 guards against 人参. Guards store a frequency bucket and no pinyin.
4. Drop phrases longer than 6 characters unless curated, and drop phrases whose result is already produced by shorter entries.
5. Normalize 一 and 不 to citation tone, so sandhi in the source cannot leak in.

**Estimated size:** 10,000–25,000 overrides plus 10,000–20,000 guards, about 300–600 KB of JSON beside today's 638 KB character file. A guess until Phase 0. If it lands above about 1 MB, raise the frequency cutoff.

**Outputs from `generate_mappings.py`**

- `chrome_extension/data/hanzi_to_pinyin.json` keeps its shape. The first token becomes the frequency default, followed by the alternatives.
- `chrome_extension/data/phrases.json` is new.
- The root `hanzi_to_pinyin.json` stays single-reading for `hanzi_to_pinyin.py`.

Inputs are pinned by version and checksum, and the output is deterministic (sorted keys).

## 4. Integration

**Where it runs:** in the service worker. Loading the phrase data into every frame would undo the reason the data moved to the worker (`PLAN.md` section 2). The page's 8 ms slices are unaffected, because `processQueue` already awaits the worker (`content.js:432`).

**Resolver module:** a new pure module, `chrome_extension/resolver.js`, with no `chrome.*` calls. `background.js` imports it, and Node tests load the same file. It exposes `resolve(text, left, right, opts)`, which returns one reading and a flag per CJK character.

**Protocol:** add `{type:'resolve', items:[{t, l, r}]}` next to `lookup` (`background.js:18-35`).

- `t` is the text node's value; `l` and `r` are up to 4 characters of neighbor context.
- Batch at about 30,000 characters per message.
- The lazy-load-and-retry pattern (`background.js:5-16`) and the deferred-roots backoff (`content.js:434-439`) carry over unchanged.

**Runs across nodes:** in v1, resolve per text node with context. For `银<b>行</b>`, the collector (`beginCollect`, `content.js:144`) takes `l` and `r` from adjacent text nodes when only inline elements separate them. Known limit: when one node changes, its neighbors are not re-resolved.

**Cache:** keep the character cache (`content.js:32`) for candidates and tooltips. Add:

- A bounded `Map` from `l + '\u0001' + t + '\u0001' + r` to readings (LRU, about 2,000 entries).
- A `WeakMap` from wrapper to `{text, readings}`, beside `kept` (`content.js:52`).

**Rendering:** `buildFragment(text)` (`content.js:289`) gains a `readings` argument and uses `readings[k]` instead of `readings[0]` (`content.js:319,327`).

- `renderWrapper` (`content.js:361`) must stay synchronous for mode switches. It renders from the `WeakMap`, and requeues the wrapper if the text no longer matches, generalizing the existing `hasUnknownChar` requeue (`content.js:461`).
- Cloned wrappers without an entry take the same requeue path.

**MutationObserver:** no change in shape. A `characterData` change requeues the wrapper, which now implies a fresh `resolve`.

**Tooltip and marker**

- The `title` lists the chosen reading first, then the alternatives, only for polyphonic characters.
- Low-confidence choices get `data-a` on the `<rt>` and a dotted underline in `content.css`.
- Click-to-choose (Phase 5): a click cycles the readings and stores the choice per phrase in `chrome.storage.local`.

**Pinyin-only mode:** uses the same readings. Word-joined spelling (yínháng) stays out of scope.

## 5. Tone sandhi

Show **citation tones**, always, in v1.

- Dictionaries and the pinyin orthography standard (GB/T 16159) write citation tones.
- Third-tone sandhi depends on prosodic phrasing that cannot be computed reliably, and no textbook writes it.
- A wrong sandhi mark is worse than none.

Offer one optional setting later (Phase 6): "Spoken tones for 一 and 不." Rule-based on the next syllable's tone, with exclusions for ordinals, digit strings, and word-final positions (第一, 一九九八, 统一, 十一). Never apply third-tone sandhi. Lexical neutral tones (东西, 地方) are not sandhi and follow the dictionary.

## 6. Testing

Add `tests/fixtures.tsv` (sentence, expected syllables, with `|` for accepted alternates) and `tests/run.mjs`. The runner loads `resolver.js` and the generated JSON, and runs under `node --test` with no browser and no dependencies.

| Text | Expected |
|---|---|
| 银行行长 | yín háng háng zhǎng |
| 他长大了 / 长城很长 | tā zhǎng dà le / cháng chéng hěn cháng |
| 重新 / 重要 | chóng xīn / zhòng yào |
| 音乐 / 快乐 | yīn yuè / kuài lè |
| 觉得 / 睡觉 | jué de\|dé / shuì jiào |
| 还是 / 还钱 | hái shi\|shì / huán qián |
| 都市 / 都是 | dū shì / dōu shì |
| 好人 / 爱好 | hǎo rén / ài hào |
| 为了 / 因为 / 认为 | wèi le / yīn wèi / rèn wéi |
| 了解 / 走了 | liǎo jiě / zǒu le |
| 看着 / 着急 | kàn zhe / zháo jí |
| 得到 / 我得走 / 跑得快 | dé dào / wǒ děi zǒu / pǎo de kuài |
| 地上 / 慢慢地 | dì shang\|shàng / màn màn de |
| 目的 / 我的 | mù dì / wǒ de |
| 和平 / 和面 | hé píng / huó miàn |
| 单于 / 姓单 / 单位 | chán yú / xìng shàn / dān wèi |
| 蚌埠 | bèng bù |

Guard and edge fixtures:

- 很多人参加: cān jiā, not shēn.
- 我们都会: dōu huì.
- 长发 / 头发 / 发展: cháng fà / tóu fa\|fà / fā zhǎn.
- 行不行: xíng bù xíng.
- 一行人 / 一行字: expect the ambiguity flag.
- 银 + 行 passed as text plus context: háng.
- Traditional 銀行行長 and 長大.

Also test that the generator is deterministic, that the pinned defaults hold, and that the data stays under a size budget. Chrome checks stay manual: re-run `PLAN.md` section 5, plus mode switching and cross-element words.

## 7. Phases

| Phase | Files | Effort |
|---|---|---|
| 0. Data spike: fetch pinned inputs, confirm field formats and licenses, measure phrase counts and sizes | none committed | 0.5–1 day |
| 1. Pipeline: defaults, candidates, phrases, overrides | `generate_mappings.py`, `data_src/overrides.tsv`, `requirements-dev.txt`, `.gitignore`, both data files | 1.5–2 days |
| 2. Resolver, rules, and fixtures | `chrome_extension/resolver.js`, `tests/run.mjs`, `tests/fixtures.tsv`, `package.json` (test script only) | 1.5–2 days |
| 3. Extension wiring | `background.js`, `content.js` (context collection, caches, `buildFragment`, `renderWrapper`), `manifest.json` | 2–3 days |
| 4. Marker, tooltip, and docs | `content.css`, `content.js`, `README.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md` | 1 day |
| 5. Optional: click-to-choose | `content.js`, `options.html`, `options.js` | 1–2 days |
| 6. Optional: 一/不 setting | `resolver.js`, options files | 0.5–1 day |

**Risks**

- **Phrase-data provenance:** the MIT label may sit over CC BY-SA-derived content.
- **`content.js` regressions:** the wrapper logic is intricate. Keep the change to an added argument plus one new cache.
- **Guard coverage:** overlap errors like 人参加 need a growing regression list.
- **Worker cold start:** parsing a second JSON file adds startup time. Measure it; one fallback is a single combined file.
- **Default flips:** changing 长, 得, and others alters what users see everywhere. Intended, but call it out in release notes.
- **Text leaving the page:** whole text nodes, rather than distinct characters, now go to the worker. They stay inside the extension, but the README and any store privacy statement should say so.

## 8. Open questions for the owner

1. Which license for the repo? Is a share-alike data source acceptable, or permissive only?
2. What size budget for added data: about 0.5 MB, or up to 1 MB or more?
3. Mainland standard only, or a Taiwan-readings option later?
4. Lexical neutral tones: show dōngxi or dōngxī?
5. Erhua: 哪儿 as "nǎ ér" (v1), or "nǎr"?
6. Contested readings (六安, 说服 shuō/shuì): follow 现代汉语词典 or local usage?
7. Is the ambiguity underline wanted by default, or tooltip only?
8. Is click-to-choose (Phase 5) worth the storage and UI cost?
9. Should the root `hanzi_to_pinyin.json` change its defaults too? (Assumed yes.)
