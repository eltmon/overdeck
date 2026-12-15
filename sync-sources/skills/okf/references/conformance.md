# OKF Conformance and Lint

Two commands check a bundle. Both are deterministic and scriptable, and neither judges prose quality.

- `okf.py validate` checks OKF v0.2 conformance (spec §11) and nothing else: parseable frontmatter with a non-empty `type` in every concept, and the structure of `index.md` and `log.md`. The spec forbids rejecting a bundle for missing optional fields, unknown types or keys, broken links or a missing `index.md`, so validate never reports them.
- `okf.py lint` runs house checks: descriptions, link targets, orphans, stale indexes, oversized concepts, section IDs, inbound references, captured Sources, footnote quotes and unsourced concepts. Its findings are advisory unless a code is gated.

Every finding prints as one line, `<TIER> <CODE> <path>: <message>`, sorted by path, code and message. Messages carry no line numbers or timestamps. `--json` prints the same findings as a JSON list.

## okf.py validate

| Exit | Meaning |
| --- | --- |
| 0 | The bundle conforms. |
| 2 | At least one conformance error. |

| Code | Meaning |
| --- | --- |
| `E_FRONTMATTER_PARSE` | a concept has no parseable YAML frontmatter mapping |
| `E_ENCODING` | a markdown file is not valid UTF-8 |
| `E_READ` | a markdown file cannot be read |
| `E_TYPE_MISSING` | a concept's frontmatter has no type |
| `E_TYPE_EMPTY` | a concept's type is empty |
| `E_INDEX_FRONTMATTER` | an index.md has frontmatter other than okf_version at the bundle root |
| `E_INDEX_STRUCTURE` | an index.md does not group its entries under headings |
| `E_LOG_STRUCTURE` | a log.md has frontmatter, a non-YYYY-MM-DD date heading, or dates out of newest-first order |

Rules:

- **Type.** `type` is empty when it is null, a string that is blank after trimming, or an empty list or mapping. Any other value, a number such as `3` included, is a type: the spec forbids rejecting unknown types.
- **Index frontmatter.** An `index.md` may have frontmatter only at the bundle root, and then only the key `okf_version`. The value is not checked. A first line `---` with no closing `---` is not frontmatter.
- **Index structure.** Fenced code blocks and HTML comment lines are skipped. An entry line is a line that starts with `* [` or `- [` at column 0. An `index.md` must have at least one ATX heading (`#` to `######`), no entry line may come before the first heading, and every entry line must start with a complete link `[title](target)`. Prose lines, indented sub-items, the text after the link and empty listings are not checked.
- **Log structure.** `log.md` has no frontmatter. Every level-2 heading outside fenced code is exactly `## YYYY-MM-DD` (trailing spaces ignored) and a real calendar date. Dates run newest first; equal dates are allowed. Entry lines are prose and are not checked.

Problems in `.okf/config.yml` do not stop validate: it prints `warning - <problem>` on stderr for each and continues.

When the bundle has `.okf/scripts/`, validate also prints `warning - …` on stderr if `.okf/VERSION` is missing, is not a version, or is older than the running okf. The warning never changes the exit code. Run `okf.py upgrade-bundle` from the okf skill to fix it.

## okf.py lint

| Exit | Meaning |
| --- | --- |
| 0 | Without `--gate`: no finding was reported. With `--gate`: no reported finding has a gated code. |
| 1 | Without `--gate`: at least one finding was reported. |
| 2 | With `--gate`: at least one reported finding has a gated code. Also every command error. |

| Code | Meaning | Gated by default |
| --- | --- | --- |
| `L_DESCRIPTION_MISSING` | a concept has no description | no |
| `L_LINK_TARGET_MISSING` | a concept links to a concept that does not exist yet | no |
| `L_ORPHAN` | no other concept links to a concept | no |
| `L_INDEX_STALE` | an index.md marker section differs from what okf.py reindex would write | no |
| `L_OVERSIZED` | a concept body is over lint.oversized_tokens estimated tokens | no |
| `L_SECTION_ID_DUPLICATE` | two headings in a concept use the same section ID | yes |
| `L_SECTION_ID_INVALID` | a heading's {#…} block does not match the section ID grammar | yes |
| `L_INBOUND_INVALID` | references/inbound.yaml does not match its schema | yes |
| `L_INBOUND_UNRESOLVED` | an address in references/inbound.yaml does not resolve | yes |
| `L_SOURCE_MUTATED` | a Source body no longer matches its captured.sha256 | no |
| `L_SOURCE_OUTCOME` | a Source has a non-ok or missing capture outcome | no |
| `L_QUOTE_NOT_IN_SOURCE` | a footnote quote is not in the Source it cites | no |
| `L_UNSOURCED` | an LLM-generated concept has no sources | no |
| `L_PATH_MISSING` | the reading path does not list a concept | no |
| `L_PATH_DUPLICATE` | the reading path lists a concept more than once | no |
| `L_PATH_STALE` | the reading path marker section differs from what okf.py reindex would write | no |
| `L_PATH_ORDER_INVALID` | .okf/reading-path.yml does not match its schema | no |
| `L_DIAGRAM_MANIFEST_INVALID` | the diagram manifest or raw/artifacts/live.yaml does not match its schema | no |
| `L_DIAGRAM_FILE_MISSING` | a current diagram's file is missing | no |
| `L_DIAGRAM_UNUSED` | no page embeds a current diagram | no |
| `L_DIAGRAM_NO_ALT` | a diagram embedding has no alt text | no |
| `L_DIAGRAM_NO_CAPTION` | a diagram embedding has no cited caption | no |
| `L_DIAGRAM_STALE` | a diagram's source version differs from the artifact's live version | no |
| `L_STALE` | a concept is past its stale_after instant | no |
| `L_DRAFT_AGE` | a draft is older than trust.draft_age_days | no |
| `L_CONTESTED` | a concept has a contested claim | no |
| `L_COVERAGE_QUIET` | a coverage topic has no concept or no recent update | no |
| `L_EVIDENCE_CHANGED` | a cited `repo:<path>@<sha>` changed in the code repo since that commit | no |

Rules:

- **Link targets.** A link target is present when `<bundle>/<target>.md` is a file, even inside an ignored directory. A concept gets one finding per distinct missing target, however often it links there. A missing target is knowledge not written yet, so `L_LINK_TARGET_MISSING` is not gated by default.
- **Orphans.** A concept is an orphan when no other walked concept links to it, through a body link or a string `sources[].resource` value. Links from `index.md` and `log.md` and links to itself do not count. A concept with `type: Answer` is never an orphan: readers reach it through `answers/index.md`.
- **Stale indexes.** Only an existing `index.md` that holds both `<!-- OKF:INDEX:BEGIN -->` and `<!-- OKF:INDEX:END -->` is checked. It is stale when the text between the markers differs from what `okf.py reindex` would write. A missing `index.md` or one without markers is never flagged.
- **Oversized concepts.** The estimate is the body length in characters divided by four, rounded up; frontmatter does not count. A concept is oversized when the estimate is greater than `lint.oversized_tokens` (default 4000).
- **Section IDs and inbound references.** See [sections.md](sections.md).
- **Sources.** Every Source needs a `captured` mapping; without one, `L_SOURCE_OUTCOME` asks for a re-capture with `okf.py source add`. `captured.outcome` must be `ok`, `silent`, `unreadable` or `skipped:<reason>`; a missing or other value, or any outcome other than `ok`, is `L_SOURCE_OUTCOME`, and the message names the reason and the `okf.py source add <resource>` command to retry. `captured.sha256` must be a 64-character lowercase hex digest equal to the SHA-256 of the body's UTF-8 bytes (the body as it follows the frontmatter and one blank line); otherwise `L_SOURCE_MUTATED`. Captured text is never edited by hand: restore it from git or re-capture it.
- **Quotes.** A footnote definition `[^label]: "<text>"` (outside fenced code; straight or curly double quotes; only the definition line, never continuation lines) is a quote. The text between the opening quote and the last closing quote is checked, and text after the closing quote, such as `(p. 3)`, is ignored. When `label` equals the `id` of an entry in the concept's `sources` and that entry's `resource` resolves to a walked Source, the quote must appear in the Source body after whitespace normalisation (every whitespace run becomes one space); case, punctuation and Unicode forms are compared exactly. Not checked: a label with no matching `sources[].id`, an external resource such as a URL, a resource that resolves to a missing file or a non-Source concept, and footnotes inside Source bodies. To make fabricated quotes fail CI, list `L_QUOTE_NOT_IN_SOURCE` in `lint.gate` in `.okf/config.yml` together with the default codes, because that list replaces the default gate.
- **Unsourced concepts.** A concept that is not a Source and whose `generated.by` is a non-empty actor that starts with neither `human:` nor `process:` was written by an LLM, so it must list its sources: frontmatter `sources`, or for a v0.1 concept a `# Citations` list. Without any, it gets `L_UNSOURCED`. Concepts with no `generated.by` (v0.1 `timestamp`-only concepts included) and human or process actors are never flagged.
- **Source bodies.** A Source (type `Source`) holds verbatim captured text, so its body is not checked for link targets, section IDs or size, and its body links do not count against orphans. Its description and its own orphan status are still checked.
- **Reading path.** When the bundle has wiki/toc.md or toc.md as a concept, it must list each concept in its folder once, except Sources and root README, CONTRIBUTING, CLAUDE, AGENTS and schema pages. See [reading-path.md](reading-path.md).
- **Diagrams.** When wiki/assets/diagrams.yaml (or assets/diagrams.yaml) exists, every current diagram's file exists and is embedded with alt text and a cited caption, and its version matches raw/artifacts/live.yaml. See [diagrams.md](diagrams.md).

Files that do not parse are skipped, with `note - <n> file(s) do not parse and were skipped; run okf.py validate` on stderr.

## Gates and config

Lint settings live under `lint` in the bundle's optional `.okf/config.yml`:

- `lint.gate` is a list of lint codes. With `--gate`, lint exits 2 only when a reported finding has one of these codes. When the key is present, even as an empty list, it replaces the default gate entirely.
- `lint.oversized_tokens` is a positive integer, the `L_OVERSIZED` limit.

Without a `lint.gate` key the default gate is L_INBOUND_INVALID, L_INBOUND_UNRESOLVED, L_SECTION_ID_DUPLICATE, L_SECTION_ID_INVALID. L_LINK_TARGET_MISSING is not gated by default.

```yaml
# .okf/config.yml
ignore:
  - drafts/
lint:
  gate: [L_INBOUND_INVALID, L_INBOUND_UNRESOLVED, L_SECTION_ID_DUPLICATE, L_SECTION_ID_INVALID, L_INDEX_STALE]
  oversized_tokens: 6000
```

Lint refuses to run with an invalid config: a config that does not parse, `lint` that is not a mapping, `lint.gate` that is not a list of strings or names an unknown code, `lint.oversized_tokens` that is not a positive integer, or a `trust`, `coverage` or `code_repo` value of the wrong shape. Each problem prints as `ERROR E_CONFIG_INVALID .okf/config.yml: <problem>` on stderr, and lint exits 2.

`okf.py eval` refuses to run the same way when the config does not parse, has no `eval` key or no questions, `eval` is neither a list nor a mapping, a question is not a mapping, `q` is not a non-empty string, `expect` is not a non-empty list of concept IDs, `k` or `eval.k` is not a positive integer, or `eval.threshold` is not a number from 0 to 1.

## New findings only: --base

`okf.py lint --base <ref>` reports only the findings that are not already in the bundle at the merge base of `<ref>` and `HEAD`. When the two have no merge base, lint compares with `<ref>` itself and prints a note on stderr. The base tree is read from git, so a bundle in a subdirectory of the repository works, and a bundle that does not exist at the base has every finding reported as new. Both trees are linted with the head's settings and ignore globs. A finding is identified by its tier, code, path and message. `--gate` applies to the new findings only, and with none the summary line is `ok - no new lint findings since <ref>`.

The bundle CI template runs `okf.py validate --bundle .` on every push and pull request, and `okf.py lint --bundle . --gate --base "origin/<base branch>"` on pull requests, with full git history.

## Command errors

A command error stops a command before it produces findings. It prints as `ERROR <CODE> <path>: <message>` on stderr, and the command exits 2.

| Code | Meaning |
| --- | --- |
| `E_BUNDLE_MISSING` | the bundle directory does not exist |
| `E_CONFIG_INVALID` | .okf/config.yml cannot be used by okf.py lint or okf.py eval |
| `E_BASE_REF` | okf.py lint --base cannot read the base tree |
| `E_EMBED_FAILED` | okf.py embed cannot read the manifest or reach the provider |
| `E_INIT_FAILED` | okf.py init cannot scaffold the bundle or write the pointer |
| `E_UPGRADE_FAILED` | okf.py upgrade-bundle cannot vendor the scripts into the bundle |
| `E_SOURCE_FAILED` | okf.py source add cannot read an input or write the Source |
| `E_NOW_INVALID` | OKF_NOW is not an ISO 8601 instant |
| `E_SYNC_FAILED` | okf.py sync was run without --plan |
| `E_MIGRATE_FAILED` | okf.py migrate was given a bad actor or concept, or cannot write a page |
| `E_VERIFY_FAILED` | okf.py verify cannot resolve a concept or write its frontmatter |
| `E_COMMIT_FAILED` | okf.py commit cannot make the commit, branch or pull request |
| `E_NO_VIEWER` | okf.py open finds no viewer it may launch |
| `E_VIEWER_FAILED` | okf.py open cannot start the viewer, or the viewer exits with an error |

## Deprecated scripts

`scripts/validate.py` and `scripts/diff_lint.py` still work for one release and are removed in v0.3. Each prints a deprecation note on stderr.

- `validate.py` keeps `--bundle`, `--strict`, `--json` and its exit codes (0 clean, 1 lint findings only, 2 errors, or lint findings with `--strict`). It reports the validate findings plus the lint codes the old script had: descriptions, link targets, stale indexes, section IDs and inbound references. It never reports orphans or oversized concepts.
- `diff_lint.py --base DIR --head DIR` compares two directories' `validate.py` findings. Use `okf.py lint --base <ref>` instead.

Two old codes were renamed: L_BROKEN_LINK is now L_LINK_TARGET_MISSING, and E_RESERVED_FRONTMATTER is now E_INDEX_FRONTMATTER or E_LOG_STRUCTURE.
