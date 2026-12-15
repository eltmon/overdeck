# okf.py command reference

Generated from the argparse definitions in `scripts/okf/`. Do not edit by hand; regenerate with:

```bash
PYTHONPATH=scripts python3 -m okf.clidoc > docs/CLI.md
```

Run a command as `python3 scripts/okf.py <command> [arguments]`. `python3 scripts/okf.py --version` prints the version.

## Bundle resolution

Every command except `init` takes `--bundle`. When it is not given, the bundle root is the first of:

1. the `OKF_BUNDLE` environment variable, when it is set and not empty;
2. the `bundle:` value of the first `.okf.yml` found in the current directory or its parents, up to and including the nearest directory that contains `.git` (only the current directory is checked when there is no `.git` above it); the value is relative to the `.okf.yml` file;
3. the current directory.

Relative `--bundle` and `OKF_BUNDLE` values are relative to the current directory.

## Walk ignore rules

Commands that read the bundle skip:

- any path component that starts with `.` (for example `.github/`, `.okf/`, `.hidden.md`), except the bundle root's own name;
- any `node_modules` directory;
- globs listed under `ignore:` in `.okf/config.yml`.

Each glob is matched with Python's `fnmatch.fnmatchcase` against the file's bundle-relative path and against each parent directory's bundle-relative path; a trailing `/` is ignored. `*` also matches `/`, so `drafts/*` covers every file below `drafts/`.

Symlinked directories are not followed. A file that does not parse is reported and skipped; it never stops a command.

## `commit`

Make one commit of the bundle directory only, with subject 'okf <op>: <summary>' and an 'Okf-Op: <op>' trailer. Every write playbook ends with it, and no other okf command commits. .okf/config.yml write_mode picks where the commit goes: direct (the default) commits on the current branch and never pushes, but refuses first when GitHub reports that branch as the protected default branch; branch commits on a new branch okf/<op>-<date> and switches back; pr does the same, pushes the branch and opens a pull request with gh. It refuses outside a git work tree, on a detached HEAD, and while okf.py validate reports errors. Nothing to commit prints 'ok - nothing to commit'. Exit 0 on success, 2 on any error.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<op>` | yes | - | the write op: ingest, author, study, sync, retro, query, convert, migrate or verify |
| `<summary>` | yes | - | one line, at most 200 characters, for the commit subject |

## `context`

Print the evidence header, how to search with okf.py extract, the concepts that are not Sources, drafts or deprecated (one line each with its trust tier, in ID order) and the 5 newest log.md entries. The whole output stays within --budget estimated tokens when the budget covers the header. Files that do not parse are left out silently.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--budget N` | no | `1500` | estimated-token limit for the whole output (at least 200) |

## `doctor`

Report the resolved bundle, its OKF and vendored versions, its config, files that do not parse, and the tools okf can use (git, gh, pan, ok, mnemos, the embedding provider). Exits 0 when the bundle exists and 2 when it does not; the report prints either way.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--json` | no | - | print the report as JSON |

## `embed`

Embeddings are off until okf-embeddings.yaml exists at the bundle root. --init writes the default manifest (local Ollama, nomic-embed-text) once. Without --init, every concept whose content changed is embedded with the profile's provider and written to embeddings/<profile>.okfe.jsonl. Files that do not parse are reported on stderr and skipped. A manifest or provider problem prints ERROR E_EMBED_FAILED okf-embeddings.yaml: <reason> and exits 2.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--profile NAME` | no | - | embedding profile (default: the manifest's default_profile) |
| `--init` | no | - | write the default okf-embeddings.yaml if it does not exist |

## `eval`

Run each eval question in .okf/config.yml through the same search okf.py extract uses (Sources excluded) and report recall@k: the share of its expected concept IDs found in the top k hits. Exits 0 when the mean recall is at or above eval.threshold (default 1.0) and 1 below it. A missing or invalid eval block prints ERROR E_CONFIG_INVALID .okf/config.yml: <problem> and exits 2.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--json` | no | - | print the result as JSON |

## `extract`

Refresh the search index, rank concepts for the query and print them as evidence: the tier line, the evidence header, then each hit's metadata and its full body or best matching sections. The whole output stays within --budget estimated tokens (characters / 4). A concept-id#section-id query prints that one section. No match prints tier none and the root index for navigation. Source concepts are left out unless --include-sources. Vectors are used only when okf-embeddings.yaml exists and are skipped with a stated reason when they cannot be used; mnemos only when .okf/config.yml sets search.backend: mnemos. Exits 2 for an address that does not resolve.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<query>` | yes | - | question, keywords, or a concept-id#section-id address |
| `--json` | no | - | print the result as JSON |
| `--budget N` | no | `2000` | estimated-token limit for the whole output (at least 200) |
| `--limit N` | no | `10` | most hits to rank |
| `--include-sources` | no | - | also return Source concepts |
| `--profile NAME` | no | - | embedding profile (default: the manifest's default_profile) |

## `init`

Run from the code repository. Scaffold the bundle from the okf template into ../<repo>-knowledge, a --dir path outside the repository, or a --local subdirectory, vendor the okf scripts and .okf/VERSION, add a dated Init entry to log.md, and fill CODEOWNERS from git config when it names a GitHub user. A peer bundle gets git init. Write .okf.yml at the code repository root and exactly one discovery line in AGENTS.md or CLAUDE.md. Existing files are never overwritten, nothing is committed, and a second run changes nothing. --remote creates a private GitHub repo with an authenticated gh.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--dir PATH` | no | - | external bundle directory (default: ../&lt;repo&gt;-knowledge) |
| `--local SUB` | no | - | bundle in this subdirectory of the code repository |
| `--remote` | no | - | create a private GitHub repo for a peer bundle with gh repo create |

One of --dir, --local may be given.

## `lint`

Run the deterministic L_* checks (descriptions, link targets, orphans, stale indexes, oversized concepts, section IDs, inbound references, captured Sources, footnote quotes, unsourced concepts, the reading path, diagrams, staleness, draft age, contested claims, coverage topics, changed code evidence). OKF_NOW (an ISO 8601 instant) replaces the clock; OKF_CODE_REPO names the code checkout. Findings are advisory; --gate exits 2 only for codes in .okf/config.yml lint.gate (default: the section ID and inbound codes). --base reports only findings that are new since the merge base with a git ref.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--json` | no | - | print findings as a JSON list; each has a gated flag |
| `--gate` | no | - | exit 2 only when a reported finding has a gated code |
| `--base REF` | no | - | report only findings that are not in the bundle at the merge base of REF and HEAD |

## `log`

Append `* **Op**: text` under `## YYYY-MM-DD` in the bundle root log.md. The file stays newest first; log.md is created when missing.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<op>` | yes | - | operation name, for example ingest or update |
| `<text>` | yes | - | one-line entry text |
| `--date DATE` | no | - | YYYY-MM-DD day for the entry (default: today) |

## `migrate`

Convert each page's timestamp to generated {by, at} in UTC, and its numbered # Citations list to sources, with [n] markers in the text as footnotes; then write okf_version 0.2 in the root index.md and one log.md line. A cited code path becomes repo:<path>@<sha> when the code repository (.okf/config.yml code_repo or OKF_CODE_REPO) holds that file at the last commit before the page's timestamp; otherwise it stays a plain path and a note names it. Other frontmatter keys keep their exact bytes. With CONCEPT arguments only those pages change, and index.md is left alone. A construct that cannot be converted is left as it is and reported. Running it again changes nothing. It never commits. Exit 0 when nothing is left to convert by hand, 1 when a page needs a hand edit, 2 on any error.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<concepts>` | no | - | concept IDs or directories to convert (default: every page) |
| `--to TO` | no | `0.2` | the OKF version to convert to Choices: 0.2. |
| `--by ACTOR` | no | `unknown/unknown` | generated.by for pages that record no author: human:&lt;id&gt;, process:&lt;id&gt; or &lt;producer&gt;/&lt;version&gt; |
| `--status STATUS` | no | - | status for converted pages that have none (default: leave it out, which means stable) Choices: draft, stable. |
| `--dry-run` | no | - | print the diff and write nothing |

## `open`

Launch a local viewer in the foreground until Ctrl-C. --viewer auto (the default) tries pan knowledge open --native (only when the bundle came from .okf.yml), then overdeck-okf on PATH, then npx @overdeck/okf (Node.js 22 or newer; skipped with --no-install). --viewer ok runs the separately licensed OpenKnowledge editor on a temporary copy of the bundle that is deleted when it stops; okf never installs it. The first line printed names the viewer and its command; --dry-run prints only that line. Exit 0 when the viewer stops normally, 2 when no viewer is available (E_NO_VIEWER) or the viewer fails (E_VIEWER_FAILED).

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--viewer VIEWER` | no | `auto` | which viewer to launch Choices: auto, ok. |
| `--no-install` | no | - | skip the npx tier, which may download a package |
| `--no-browser` | no | - | print the URL instead of opening a browser |
| `--dry-run` | no | - | print the launch line and run nothing |
| `--port N` | no | - | port for the viewer, 0-65535 |

## `publish`

Render the bundle's public concepts as a static HTML site with --out, or scan public text for redaction-rule matches with --check. Concepts are private unless x_visibility or schema.md x_visibility_default makes them public.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--out OUT` | no | - | output directory for the static site |
| `--check` | no | - | scan public text for redaction matches; write nothing |
| `--profile PROFILE` | no | - | redaction profile (default: &lt;bundle&gt;/okf-publish.yaml when present) |

One of --out, --check is required.

## `reindex`

Regenerate the marker-delimited listing in the root index.md and in every directory that holds a concept. Files that do not parse are reported on stderr and skipped. When .okf/reading-path.yml exists, it also writes the reading path (wiki/toc.md or toc.md) between the OKF:PATH markers.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |

## `review`

List, each sorted by concept ID: every draft with who generated it, when and its trust tier; concepts with contested claims (any status); stale concepts (past stale_after, or past trust.stale_after_days after their latest generated or verified time); Sources whose capture did not succeed; and concepts whose repo:<path>@<sha> evidence changed in the code repo. It writes nothing. A person reviews each page and only a person runs okf.py verify with a human: actor. OKF_NOW (an ISO 8601 instant) replaces the clock; OKF_CODE_REPO names the code checkout. Exit 0 when every group is empty, 1 otherwise, 2 on a config or OKF_NOW error.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--json` | no | - | print the five groups as one JSON object |

## `source`

`source add` stores each input verbatim as a Source concept references/<slug>.md, with a captured block that records the body's SHA-256 and the outcome (ok, silent, unreadable or skipped:<reason>); HTML, PDF and unsupported originals are also kept under references/assets/. Only http and https URLs are fetched, with a 30 s timeout, and an original over 50 MiB is recorded as skipped:too-large. Re-adding a source with the same resource writes nothing when its text is unchanged, keeps an earlier ok capture when the new one fails, and otherwise rewrites the Source; every input adds one log.md line. Exit 0 when every input was captured ok, 1 when any was recorded non-ok or kept, 2 on a bad argument or a write error (nothing is written for a bad argument). It never commits and never reindexes.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<action>` | yes | - | the action; add captures the inputs. Choices: add. |
| `<inputs>` | yes | - | URL (http or https), file path, or - for stdin |
| `--id ID` | no | - | slug for the Source file (required for -; one input only) |
| `--title TITLE` | no | - | Source title (one input only) |
| `--description DESCRIPTION` | no | - | Source description (one input only) |
| `--resource RESOURCE` | no | - | resource string that identifies the source (one input only) |
| `--json` | no | - | print one JSON list of capture results |

## `sync`

With --plan, list the concepts to rewrite: each concept whose repo:<path>@<sha> evidence changed in the code repo since that commit (the L_EVIDENCE_CHANGED messages), and each concept that cites a Source re-captured after the concept was generated. Sources and deprecated concepts are never candidates. It never writes or commits; the /okf sync playbook (references/ops/sync.md) does the rewrite. Exit 0 with no candidates, 1 with candidates, 2 without --plan, on a config or OKF_NOW error, or when a concept cites repo: evidence and the code repo cannot be reached (the plan is then incomplete, but the Source-based candidates are still listed).

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--plan` | no | - | list the sync candidates and change nothing |
| `--json` | no | - | print the candidates and the code repo state as JSON |

## `upgrade-bundle`

Copy okf.py, the okf package and the v0.1 shims validate.py, reindex.py, okf_common.py and diff_lint.py into .okf/scripts, remove package files this okf no longer has, and write .okf/README and .okf/VERSION. Other files are left alone, and index files are not regenerated. It refuses a .okf/VERSION newer than this okf, and changes nothing when run from the bundle's own vendored copy.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |

## `validate`

Check the bundle against OKF v0.2 §11: parseable frontmatter with a non-empty type in every concept, and index.md and log.md structure. Broken links and other house checks are okf.py lint. Exits 0 when the bundle conforms and 2 when it does not. It warns on stderr when .okf/VERSION is missing, unparseable or older than this okf.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `--json` | no | - | print findings as a JSON list |

## `verify`

Append {by: ACTOR, at: now} to the verified list of each named concept and add one log.md line. A human: actor also sets an existing status to stable, except on a deprecated concept; an absent status stays absent, and any other actor leaves status unchanged. Only the verified and status keys change; every other frontmatter byte and the body are kept. Only a person runs it with a human: actor; agents never run it unprompted. Concept IDs may carry a leading / and a trailing .md. Nothing is written when any concept is unknown, reserved, a Source, outside the bundle or unparseable. It never commits; commit with okf.py commit verify. OKF_NOW (an ISO 8601 instant) replaces the clock. Exit 0 on success, 2 on any error.

| Argument | Required | Default | Help |
| --- | --- | --- | --- |
| `--bundle BUNDLE` | no | - | bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory) |
| `<concepts>` | yes | - | concept IDs, such as llm/lifecycle |
| `--by ACTOR` | yes | - | who checked the concepts: human:&lt;id&gt;, process:&lt;id&gt; or &lt;producer&gt;/&lt;version&gt; |
| `--json` | no | - | print one JSON list of verified concepts |
