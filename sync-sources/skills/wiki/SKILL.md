---
name: wiki
description: Build and maintain a Karpathy-style LLM wiki with a required reading path — /wiki init, ingest, compile, lint, query, refresh; brings claude.ai artifacts and their diagrams in with provenance.
triggers:
  - /wiki
  - karpathy wiki
  - llm wiki
  - build a wiki
  - reading path
  - wiki diagrams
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
- `raw/artifacts/<slug>@<version>/` — an immutable snapshot of one claude.ai artifact version (`content.html` and `meta.yaml`), written by `pan wiki artifact snapshot`; `raw/artifacts/live.yaml` holds the live versions last looked up.
- `wiki/assets/` (or `assets/` when there is no `wiki/` folder) — diagram files under `diagrams/<slug>/` and the manifest `diagrams.yaml`, the one record of which artifact version each diagram came from and which pages use it. `wiki/diagrams.md` is the generated gallery page.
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
| `/wiki ingest --artifacts [--query <text> \| --slugs <a,b>]` | Snapshot claude.ai artifacts, extract their diagrams with scripts, and place them on pages with captions that cite the artifact version. |
| `/wiki refresh` | Look up the live version of every artifact the wiki's diagrams came from, and update only the diagrams whose artifact changed. |

## Guardrails

- **Never write a secret.** Not a key, token, password or private URL, anywhere under `raw/` or `wiki/`. Write `[redacted]` instead.
- **Never edit a transcript.** `~/.claude/projects/**/*.jsonl` files are read-only, always.
- **Never hand-edit between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->`.** Run `pan wiki nav`.
- **Never edit a file under `raw/`** except to add a new one, or to redact a value a `secret-suspected` finding named (below). `raw/` is otherwise immutable source material.
- **Append to `log.md`, never rewrite it.** Every ingest, compile or query that changes the wiki gets one dated entry.
- **`pan wiki lint` must pass (exit 0) before you say you are done** with `/wiki compile` or `/wiki ingest`.
- **Never edit a file under raw/artifacts/. Never fix a drawing: note a disagreement in its caption.**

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

## `/wiki ingest --artifacts`

Snapshot claude.ai artifacts, extract their diagrams and place them. Every deterministic step is a `pan wiki artifact` verb that costs no model tokens; run them for all artifacts before any step that needs a model.

1. **Choose.** List artifacts with the session's artifact listing tool (in Claude Code, the `claude-artifacts` server's `list_artifacts`; it returns no content). With `--query`, keep the user's own artifacts (`rel: mine`) whose title or description contains the text. With `--slugs`, take exactly those, shared ones included. With no artifact tool in the session, ask the user for slugs, URLs or files. Show the list with titles and dates and let the user trim it.
2. **Fetch, cheapest route first (no cost yet).** Skip any artifact whose `raw/artifacts/<slug>@<version>/` folder already exists: snapshots are immutable, and the version comes from the listing, which costs no content. For each other artifact, in order:
   - (a) A local file the user gives, or the file this machine published it from: `pan wiki artifact snapshot <slug> --version <version> --title "<title>" --url <url> --updated-at <updated_at> --file <path>`.
   - (b) The user's own artifact (`rel: mine`, not made from a type): call the artifact tool `read_file` with the slug and `paths: ["index.html"]`. When the result names a saved file, snapshot that path with `--file <path> --fetched-by tool` and the `version` from the result's summary. When the tool refuses, or returns the content inline instead of a saved path, do not use that content: go on to (c).
   - (c) An artifact published to the web: `--from-url <url>`. Use `--from-url` only for an artifact published to the web; a private claude.ai artifact URL answers with the sign-in page, not the artifact.
3. **Extract everything fetched so far:** `pan wiki artifact extract <slug>@<version>` for each. Report the diagram counts and the `unsupported` list (each line names the element and the reason).
4. **Cost checkpoint for the rest.** For artifacts that still have no snapshot, the only route is through a model. Run `pan usage --json`, state the estimate as a range (0.5 to 1 point of the 5-hour window per artifact) and ask before continuing. Then, per artifact, one subagent on the smallest available model reads the artifact with `read_artifact` (a Claude Docs artifact: the Docs `export` tool, `format: html`, else `markdown` with `--kind markdown`), writes only the document inside the `<untrusted-document-…>` tag, unchanged, to a scratch file, and returns only the path. Snapshot it with `--file <path> --fetched-by tool` (snapshot refuses a file that still holds the wrapper), then extract it.
5. **Unsupported elements (optional).** For an element worth keeping, open the snapshot's `content.html` in the Overdeck browser (`pan browser open <file URL>`), bring the element into view and run `pan browser screenshot --out <assets>/diagrams/<slug>/<id>.png`. Add its manifest entry by hand with `method: screenshot`, id `<first 8 chars of slug>-s<nn>` (the next free `s` number for that slug, such as `-s01`), `content_hash` from `sha256sum` (`sha256:<hex>`), `pages: []`, `status: current`, `alt: ""` and `needs_review: true`. Extraction never touches a screenshot entry. Link videos; never copy them.
6. **Cost checkpoint for placement.** State a range (1 to 3 points per 10 diagrams) and the order (artifacts by the user's priority). Run placement per artifact with `general-purpose` subagents on a mid-size model, each given `references/placement-brief.md`, the artifact's manifest entries and the reading path. Stop when the user says the diagrams are no longer worth it; unplaced diagrams stay in the gallery.
7. **Finish:** `pan wiki artifact pages` (it also brings caption versions in step with the manifest), `pan wiki artifact gallery`, add the gallery page to the reading path if it is not there, `pan wiki nav`, then `pan wiki lint` until it exits 0. Append a `log.md` entry and report the measured usage next to the estimates.

## `/wiki refresh`

1. For each `source_slug` in `diagrams.yaml`, look up the live version with the artifact metadata tool (`get_artifact`; no content) and record it: `pan wiki artifact observe <slug> --version <version> --updated-at <updated_at>`.
2. Run `pan wiki lint`. Each `asset-stale` finding names an artifact whose live version differs from its diagrams'.
3. For each stale artifact, fetch and snapshot the new version (the routes of step 2 of `/wiki ingest --artifacts`, then its step 4 with the checkpoint), and run `pan wiki artifact extract <slug>@<new version>`. Unchanged diagrams keep their files and ids; changed ones are flagged for review; ones that are gone become `superseded`.
4. Retake each `screenshot` entry of a stale artifact (extraction never moves it): screenshot the element again from the new snapshot, then set the entry's `source_version`, `source_date`, `content_hash` (`sha256:` of the new file) and `needs_review: true`; when the element is gone, set `status: superseded`. A new screenshot gets the next free `-s<nn>` id.
5. Run placement (step 6 of `/wiki ingest --artifacts`) only for the entries lint reports as `asset-needs-review`, and for pages reported as `asset-superseded-embedded`.
6. Finish with step 7 of `/wiki ingest --artifacts`.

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
| `asset-missing-file` | Re-run `pan wiki artifact extract` for its snapshot, or remove the entry. |
| `asset-untracked` | Add a manifest entry or remove the embedding. |
| `asset-unused` | Place it with `references/placement-brief.md`, or leave it in the gallery. |
| `asset-pages-mismatch`, `asset-caption-version` | Run `pan wiki artifact pages`. |
| `asset-no-alt`, `asset-no-caption` | Write them per `references/placement-brief.md`. |
| `asset-needs-review` | Run placement for that id. |
| `asset-stale` | Run `/wiki refresh`. |
| `asset-superseded-embedded` | Replace or remove the embedding; run placement for the artifact. |
| `asset-observation-old` | Run `/wiki refresh` to look the versions up again. |
| `gallery-missing` | Run `pan wiki artifact gallery`, then add it to `wiki/toc.md`. |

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

For artifacts: fetch route (b), `read_file` with `paths`, costs only the tool call; the subagent fallback (step 4 of `/wiki ingest --artifacts`) costs about 0.5 to 1 point per artifact; placement costs about 1 to 3 points per 10 diagrams.

When the dashboard is not running, `pan usage` prints `Dashboard is not running. Start it with pan up.` — say usage cannot be read and continue only after the user agrees.

## OKF bridge

After `/wiki compile`, offer `/okf convert wiki/`. Before converting:

1. Add front matter to `wiki/toc.md`: `type: Guide`, `title: Reading path`, `description: The order to read this wiki in.` — this turns the reading path into an OKF concept page.
2. Keep the "Start here" line of `index.md` above the `<!-- OKF:INDEX:BEGIN -->` marker; `reindex.py` preserves prose outside its markers.

After `/okf convert` runs, run `pan wiki nav` and `pan wiki lint` in the bundle. If `/okf convert` drops `wiki/toc.md` or rewrites the "Start here" line, tell the user to re-add it above the OKF marker, and keep offering the bridge as a manual step rather than automating around it — generating a reading path inside `reindex.py` is a future `eltmon/okf` change, not something this skill works around.

## Path note

Resolve this skill's directory from the loaded `SKILL.md`; the three briefs (extraction, compile, placement) are in `references/` beside it.
