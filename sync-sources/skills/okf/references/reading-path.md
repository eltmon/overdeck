# OKF Reading Path (extension)

Status: a local extension of OKF v0.1/v0.2. It is not part of the OKF specification ([spec.md](spec.md)). Every part is optional: a bundle with no `wiki/toc.md`, no root `toc.md` and no `.okf/reading-path.yml` behaves exactly as before.

## What a reading path is

A reading path is a page that lists every page once, in reading order, grouped into parts. It matches the convention Overdeck's `/wiki` skill uses for a Karpathy wiki, so a converted wiki's `wiki/toc.md` already has the shape okf checks.

This differs from `index.md`: `index.md` is an alphabetical catalog (one entry per concept, grouped by directory); a reading path is a curated order, grouped by topic, with an optional prose intro per group.

## Where the file lives

Overdeck's `pan wiki` looks for the reading path at `wiki/toc.md` when that file exists, else `toc.md` at the bundle root. There is no setting to rename it: any other name is invisible to `pan wiki`. When neither exists and `.okf/reading-path.yml` is present, `okf.py reindex` creates `wiki/toc.md` when the bundle root has a `wiki/` directory, else `toc.md`.

## Grammar and entry format

A line matching `^##\s+(.*)$` starts a part. An entry is a line matching `^\s*(\d+)\.\s+\[(.+?)\]\(([^)\s#]+)\)(.*)$`: a number, a Markdown link whose href is relative to the reading path file's folder, then an optional description. Lines inside a fence (a line of optional whitespace then three backticks; `~~~` does not toggle) are skipped, so a reading path can show example entries inside a code block without okf reading them as real ones.

Entry format, numbers running 1, 2, 3 … across every part:

```markdown
## Why this exists

The problem this project solves, and for whom.

1. [Overview](../wiki/overview.md) — What this project is and why it exists.
2. [Motivation](../wiki/motivation.md)
```

The separator before a description is ` — ` (space, em dash, space); an entry with no description has no suffix.

## The order file: `.okf/reading-path.yml`

`okf.py reindex` writes the reading path only when this file exists. Its schema:

```yaml
parts:                       # required, a non-empty list
  - title: Why this exists   # required, a non-empty string
    intro: >-                # optional string; folded to one paragraph when written
      The problem this project solves, and for whom.
    concepts:                # required, a non-empty list of concept IDs
      - wiki/overview        # a leading "/" and a trailing ".md" are removed
      - wiki/motivation
```

Any other key at either level, a wrong type, an empty `parts` or `concepts` list, or a file that does not parse as a YAML mapping is invalid; `okf.py lint` reports every problem it finds as `L_PATH_ORDER_INVALID`.

## What `okf.py reindex` writes, and when

With a valid order file:

- **The reading path file does not exist:** `okf.py reindex` creates it, with `type: Guide`, `title: Reading path` frontmatter and the generated section between `<!-- OKF:PATH:BEGIN -->` and `<!-- OKF:PATH:END -->`.
- **It exists and holds both markers:** only the text between the markers is replaced. Everything else — a "Start here" line, prose above or below the markers — survives byte-for-byte.
- **It exists without both markers:** `okf.py reindex` writes nothing and warns on stderr. **An unmarked reading path is never touched** by `okf.py reindex`, so a hand-written `wiki/toc.md` from a converted Karpathy wiki stays exactly as written until the markers are added.
- **The order file is invalid:** `okf.py reindex` writes no reading path, prints each problem as a warning on stderr, and still regenerates every `index.md` (exit 0).

Hrefs in the generated entries are always relative to the reading path file's folder (`posixpath.relpath`), never `/`-rooted, so `pan wiki nav` and every other relative-link reader resolve them the same way okf does.

## Coverage: which concepts must be listed

When the bundle has a reading path concept (the file exists and parses as a walked concept), it must list every walked concept that:

- is in the reading path file's folder or below (`wiki/toc.md` requires IDs starting `wiki/`; a root `toc.md` requires every ID);
- is not the reading path concept itself;
- is not a Source (`type: Source`);
- is not a bundle-root `README`, `CONTRIBUTING`, `CLAUDE`, `AGENTS` or `schema` concept.

This coverage check runs against the reading path text itself, generated or hand-written, so a converted wiki with no order file is checked too.

## Lint codes

| Code | Path | Fix |
| --- | --- | --- |
| `L_PATH_MISSING` | the concept's own file | Add the concept to `.okf/reading-path.yml` and run `okf.py reindex`, or add an entry to the reading path by hand. |
| `L_PATH_DUPLICATE` | the reading path file | Remove the second (and later) entry; list each concept once. |
| `L_PATH_STALE` | the reading path file | Run `okf.py reindex`. |
| `L_PATH_ORDER_INVALID` | `.okf/reading-path.yml` | Fix the named key: `references/reading-path.md`'s schema above gives its type and whether it may be empty. |

None of these four codes is gated by default. To make them fail CI, list them in `lint.gate` in `.okf/config.yml` together with the default codes, because that key replaces the default gate entirely:

```yaml
lint:
  gate: [L_INBOUND_INVALID, L_INBOUND_UNRESOLVED, L_SECTION_ID_DUPLICATE, L_SECTION_ID_INVALID, L_PATH_MISSING, L_PATH_DUPLICATE, L_PATH_STALE, L_PATH_ORDER_INVALID]
```

## Rules that never change

- **Never list a Source.** A Source holds verbatim captured text; `pan wiki nav` would write a footer into its body, and `L_SOURCE_MUTATED` would then fire.
- **Never edit between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->`.** That footer belongs to `pan wiki nav`; okf never writes or checks it.
