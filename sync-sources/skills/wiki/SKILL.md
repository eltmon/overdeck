---
name: wiki
description: Build and maintain a Karpathy-style LLM wiki with a required reading path — /wiki init, ingest, compile, lint, query.
triggers:
  - /wiki
  - karpathy wiki
  - llm wiki
  - build a wiki
  - reading path
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Agent
---

# wiki — build and maintain a Karpathy-style LLM wiki

## What this builds

A Karpathy wiki is a folder with:

- `raw/` — immutable source material (files, URL copies, condensed conversations).
- `raw/notes/` — claims extracted from `raw/`, one note file per source.
- `raw/conversations/` — condensed Claude Code sessions, written by `pan wiki ingest-conversations`.
- `wiki/` — the pages a reader reads.
- `index.md` — the catalog: one line per page, listed for lookup, with the reading path linked first.
- `log.md` — an append-only log; never edit a past entry.
- `wiki/toc.md` — **the reading path**: every page listed exactly once, in the order meant to be read, grouped into parts.

**The reading path is required, not optional.** The first hand-built wiki had none: the reader opened `index.md`, a catalog, and could not tell what to read next. Every page this skill writes gets a generated navigation footer — Previous, Contents, Next — between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->`, built from `wiki/toc.md`'s order. Never hand-edit that block; run `pan wiki nav` instead.

A page may open with YAML front matter: `title`, `type`, `area`, `tags`, `updated`, `sources`, `description`.

## Command table

| Command | What it does |
| --- | --- |
| `/wiki init [dir]` | Scaffold a new wiki. |
| `/wiki ingest <source>` | Copy a file or URL into `raw/` and extract its claims into `raw/notes/`. |
| `/wiki ingest --conversations "<topic>"` | Rank, condense and redact Claude Code sessions about a topic into `raw/conversations/`, then extract their claims. |
| `/wiki compile` | Write or update `wiki/` pages, `index.md` and `wiki/toc.md` from the notes. |
| `/wiki lint` | Run `pan wiki lint`, explain each finding, and check for contradictions. |
| `/wiki query "<question>"` | Answer a question from the wiki, citing pages, and offer to file the answer as a new page. |

## Guardrails

- **Never write a secret.** Not a key, token, password or private URL, anywhere under `raw/` or `wiki/`. Write `[redacted]` instead.
- **Never edit a transcript.** `~/.claude/projects/**/*.jsonl` files are read-only, always.
- **Never hand-edit between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->`.** Run `pan wiki nav`.
- **Never edit a file under `raw/`** except to add a new one, or to redact a value a `secret-suspected` finding named (below). `raw/` is otherwise immutable source material.
- **Append to `log.md`, never rewrite it.** Every ingest, compile or query that changes the wiki gets one dated entry.
- **`pan wiki lint` must pass (exit 0) before you say you are done** with `/wiki compile` or `/wiki ingest`.

## `/wiki init`

1. Run `pan wiki init [dir]` (add `--schema AGENTS.md` when the project's agents read `AGENTS.md` instead of `CLAUDE.md`).
2. Read the schema file it wrote (`CLAUDE.md` or `AGENTS.md`) — it is this wiki's own rulebook; follow it alongside this skill.
3. Tell the user what was created and what was skipped (an existing file is never overwritten).

## `/wiki ingest`

**For a file or URL the user names:** copy it under `raw/` unchanged. A URL becomes a saved Markdown copy whose first line states its address and the date it was fetched.

**For conversation history** (`/wiki ingest --conversations "<topic>"`):

1. Cost checkpoint (below).
2. Run `pan wiki ingest-conversations "<topic>" --dry-run` and show the user the ranked list (score, operator messages, date, session id). Let them cap it with `--limit <n>` or narrow it with `--since <date>`.
3. Run it again without `--dry-run`. If it exits 1, some sessions are in `refused` (still matched a secret pattern after redaction) — report their session ids and pattern names, and continue with the sessions that were written.
4. Fan out extraction: one `general-purpose` subagent per source file (under `raw/`, including the newly written `raw/conversations/*.md`) larger than 30 KB, and one subagent for all the smaller files together. Give each subagent `references/extraction-brief.md` and the path(s) of its source file(s); each writes one note file `raw/notes/<source file name>.md`.
5. Append one `log.md` entry describing what was ingested.
6. Report the measured usage change (cost checkpoint, below).

## `/wiki compile`

1. Cost checkpoint (below).
2. One agent — this one, not a fan-out — reads every file under `raw/notes/` and `references/compile-brief.md`.
3. Write or update pages under `wiki/`, then `index.md` (one line per page, "Start here" link to the reading path first), then `wiki/toc.md` (the reading path — see `references/compile-brief.md` for the arc and entry format).
4. Run `pan wiki nav`.
5. Run `pan wiki lint`. Fix every `error` finding and rerun until it exits 0. (`warning` findings are advisory; use judgment.)
6. Append one `log.md` entry.
7. Report the measured usage change (cost checkpoint, below).
8. Offer the OKF bridge (below).

## `/wiki lint`

Run `pan wiki lint [dir] [--json] [--stale-days <n>]`. List the findings grouped by code, with the fix for each:

| Code | Fix |
| --- | --- |
| `nav-stale` | Run `pan wiki nav`. |
| `missing-from-toc` | Add the page to `wiki/toc.md` in the part where a first-time reader needs it, then run `pan wiki nav`. |
| `toc-missing-file`, `toc-duplicate`, `toc-numbering` | Fix the reading path entry directly. |
| `broken-link` | Fix or remove the link. |
| `orphan-page` | Link it from `index.md`, the reading path, or another page — or remove it. |
| `index-toc-link` | Make `index.md`'s first link point to `wiki/toc.md`. |
| `page-without-source`, `note-claim-without-source` | Add a `sources` entry or a `(src: <file>, <date>)` citation. A claim genuinely marked `(unsourced)` (see `references/extraction-brief.md`) is expected to trigger this warning — it is advisory, not an error, and does not block `lint` from exiting 0. |
| `stale-page` | Review the page; update it or its `updated` front matter date. |
| `secret-suspected` | Replace the matched value with `[redacted]` in that file and tell the user which file and pattern. |

Then run an advisory pass: read the pages that share a `tags` or `area` value and report any claims that contradict each other, with their dates — this never fails the lint, it is a judgment call for the user.

## `/wiki query`

1. Read `index.md` and `wiki/toc.md` first, then only the pages they point to that bear on the question.
2. Answer with links to the pages used.
3. Offer to file the answer as a new page: if accepted, add it under `wiki/`, link it from `index.md`, add it to `wiki/toc.md` in the right part, then run `pan wiki nav` and `pan wiki lint`.

## Cost checkpoints

Before a fan-out (`/wiki ingest --conversations`) and before `/wiki compile`:

1. Run `pan usage --json` and read `usedPercent` of the `5-hour` and `Weekly` windows of the active account.
2. State an estimate as a range in percentage points of the 5-hour window:
   - Fan-out: 1–3 points per large source file.
   - Compile: a lower bound from the total size of the note files at roughly 1 point per 200 KB, and an upper bound at least three times the lower bound (the first hand-built compile overran its estimate threefold).
3. Ask the user before continuing when the upper bound would pass 80% of either window.
4. After the step, run `pan usage --json` again and report the measured change next to the estimate.

When the dashboard is not running, `pan usage` prints `Dashboard is not running. Start it with pan up.` — say usage cannot be read and continue only after the user agrees.

## OKF bridge

After `/wiki compile`, offer `/okf convert wiki/`. Before converting:

1. Add front matter to `wiki/toc.md`: `type: Guide`, `title: Reading path`, `description: The order to read this wiki in.` — this turns the reading path into an OKF concept page.
2. Keep the "Start here" line of `index.md` above the `<!-- OKF:INDEX:BEGIN -->` marker; `reindex.py` preserves prose outside its markers.

After `/okf convert` runs, run `pan wiki nav` and `pan wiki lint` in the bundle. If `/okf convert` drops `wiki/toc.md` or rewrites the "Start here" line, tell the user to re-add it above the OKF marker, and keep offering the bridge as a manual step rather than automating around it — generating a reading path inside `reindex.py` is a future `eltmon/okf` change, not something this skill works around.

## Path note

Resolve this skill's directory from the loaded `SKILL.md`; the two briefs are in `references/` beside it.
