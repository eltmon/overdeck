# OKF Section IDs and Addresses (extension)

Status: a local extension of OKF v0.1. It is not part of the OKF specification ([spec.md](spec.md)). It may be proposed upstream later. Every part is optional: a bundle with no attribute blocks and no `references/inbound.yaml` behaves exactly as before.

Bundles created before this extension run older vendored scripts in .okf/scripts/. Refresh them with `okf.py upgrade-bundle`, which vendors the okf.py package, or the bundle's CI will not run okf.py lint on section IDs or references/inbound.yaml.

The extension lets a document outside a bundle cite one section of a concept, and keeps that citation stable when the heading text changes. All parsing lives in `scripts/okf_common.py`, so the validator, extraction and the publisher agree on every rule below.

## Section IDs

A section ID is an explicit, author-chosen name for one heading:

```markdown
## Two layers {#two-layers}
```

- **Attribute block.** A trailing `{#…}` at the end of the heading text, preceded by a space, a tab or the start of the text. The pattern is `\{#([^\s{}]*)\}` at the end of the text.
- **Grammar.** The content must match `^(?!fn-|fnref-)[a-z][a-z0-9-]*$`: a lowercase letter, then lowercase letters, digits or hyphens. It must not start with `fn-` or `fnref-`, because the publisher uses those prefixes for footnote anchors.
- **Top-level headings only.** Only an ATX heading (`#` to `######`, indented at most 3 spaces) in the concept body can carry a section ID. A heading inside a fenced code block, inside a blockquote, or indented 4 or more spaces is not a top-level heading.
- **Closing hashes.** Closing `#` sequences are stripped before and after the attribute block, so `## T {#x} ##` and `## T ## {#x}` both give text `T` and ID `x`.
- **Invalid blocks.** A block that has the attribute shape but fails the grammar (`{#Bad_ID}`, `{#fn-x}`, `{#}`) is not a section ID. It stays as literal heading text in every output, and `okf.py lint` reports it.
- **Escaped blocks.** `\{#x\}` and a block inside a code span are not attribute blocks, because the `{` is not preceded by whitespace or the start of the text.
- **Duplicates.** A section ID should be unique within its concept. When more than one heading uses it, an address resolves to the first, the publisher gives the later ones derived anchors, and `okf.py lint` reports the duplicate.
- **Stability.** Once something outside the bundle may cite a section ID, never change or remove it. Change the heading text freely.

## Sections

A section is a top-level heading plus every following body line up to, but not including, the next top-level heading of the same or a higher level (fewer or equal `#`), or the end of the body. Trailing blank lines are dropped. A section therefore includes its subsections:

```markdown
## Two layers {#two-layers}     <- section two-layers starts here
Text.
### Detail                      <- still inside two-layers
More text.
## Retention                    <- two-layers ends on the line before this
```

## Derived anchors

This part is informative. The publisher gives every heading an HTML `id`. A heading with a section ID gets that ID. Any other heading gets a derived anchor: its text, lowercased, with each run of characters outside `a-z0-9` replaced by `-` and leading and trailing `-` removed (`section` when nothing is left). On a repeat, the publisher adds `-2`, `-3` and so on, and it skips any value that is a section ID anywhere in the same document or an `id` already on the page.

Derived anchors are a renderer detail. They change when the heading text changes, so they are not section IDs, and an address never resolves against one.

## Addresses

An address is `concept-id` or `concept-id#section-id`, for example `capture/kafka-capture-log#two-layers`.

- The concept ID is the bundle-relative path without `.md`. Each `/`-separated segment must be non-empty, contain no whitespace, `#` or `\`, and not start with `.`. An address ending in `.md` is malformed.
- The section ID, when present, must match the grammar above. `concept-id#` with nothing after the `#` is malformed.

Resolution, with the exact reason strings that `okf.py lint` and `/okf extract` print:

| Case | Status | Reason |
| --- | --- | --- |
| The address does not match the grammar | `malformed` | `the address is malformed; use concept-id or concept-id#section-id` |
| The last segment is `index` or `log`, or `<bundle>/<concept-id>.md` is not a file | `concept-missing` | `concept <cid> does not exist` |
| The file exists but its frontmatter or encoding does not parse | `concept-missing` | `concept <cid> does not parse` |
| No `#` part | `ok` | (none) |
| No top-level heading has that section ID | `section-missing` | `concept <cid> has no section ID <sid>`, plus the hint below |
| Otherwise | `ok` (the first matching section) | (none) |

Hint: when a heading without a section ID would derive exactly the missing ID, the reason adds `; heading "<text>" could take {#<sid>}`. Add the attribute block to that heading to fix the reference.

## Inbound references

The optional file `references/inbound.yaml` lists documents outside the bundle (decks, tickets, web pages) and the addresses each one cites:

```yaml
okf_inbound_version: "0.1"            # required; must be the string "0.1"
documents:                            # required list; may be empty
  - title: Q3 platform roadmap deck   # required, non-empty string
    url: https://example.com/deck/q3  # optional string; default ""
    visibility: private               # optional; public or private; default private
    cites:                            # required, non-empty list of address strings
      - capture/kafka-capture-log#two-layers
      - capture/kafka-capture-log
```

The schema is strict. Unknown keys, at the top level or in a document, are errors. An absent file is not an error. The error strings, where `N` is the 0-based document index, are:

- `does not parse as YAML`
- `top level must be a mapping`
- `unknown key <key>`
- `okf_inbound_version must be the string "0.1"`
- `documents must be a list`
- `documents[N] must be a mapping`
- `documents[N] has unknown key <key>`
- `documents[N].title must be a non-empty string`
- `documents[N].url must be a string`
- `documents[N].visibility must be public or private`
- `documents[N].cites must be a non-empty list of strings`

Private documents (the default) never appear on a published site.

## Checks

All four codes are lint codes, because OKF v0.2 §11 conformance does not cover section IDs or inbound references, so `okf.py validate` never reports them. `okf.py lint --gate` fails on all four by default (`lint.gate` in `.okf/config.yml` can change that), and the bundle CI template runs it on pull requests, so these findings still fail bundle CI. No message contains a line number.

| Code | Path | Message |
| --- | --- | --- |
| `L_SECTION_ID_DUPLICATE` | concept file | `section ID <id> is used by <n> headings` |
| `L_SECTION_ID_INVALID` | concept file | `heading "<text>" has invalid section ID "<content>"; use a lowercase letter, then lowercase letters, digits or hyphens, and do not start with fn- or fnref-` |
| `L_INBOUND_INVALID` | `references/inbound.yaml` | one schema error string from above |
| `L_INBOUND_UNRESOLVED` | `references/inbound.yaml` | `"<title>" cites <address>, which does not resolve: <reason>` |

`publish.py` reports `P_INBOUND_INVALID` at `references/inbound.yaml` for each schema error. It stops both `--check` and `--out` with exit 2 and writes nothing.

## Tools

- `/okf extract "concept-id#section-id"` (`scripts/okf.py extract`) returns only that section's source text and exits 2 with the reason when the address does not resolve. A query with `#` that is not an address, such as `C# generics`, runs the normal search.
- `/okf lint` (`scripts/okf.py lint`) reports the four lint codes above.
- `/okf publish` (`scripts/publish.py`) renders a heading with a section ID with that `id`, keeps the attribute block out of heading text, page titles and the search index, and lists public inbound documents in a "Referenced from" section on each cited concept page.

## For other renderers

A viewer that renders OKF concepts (for example eltmon/overdeck#6566) must do three things to keep citations stable:

1. Honour explicit IDs: render a top-level heading with a valid section ID with `id="<section-id>"`, and drop the attribute block from the visible text. Leave invalid blocks as literal text.
2. Reserve section IDs before derived anchors: collect every section ID in the document first, and never give a derived anchor one of those values or an `id` already emitted on the page.
3. Copy addresses in this format: when a user copies a link to a section, produce `concept-id#section-id`, and offer it only for headings that have a section ID.
