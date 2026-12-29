---
name: pan-memory
description: "pan memory <subcommand> — search and inspect Overdeck memory observations, status, reset markers, summaries, and health"
triggers:
  - pan memory
  - memory search
  - memory status
  - memory --target
allowed-tools:
  - Bash
  - Read
---

# Pan Memory

Use `pan memory` to inspect the durable memory substrate for a project or issue.

## Commands

```bash
pan memory search <query> [--project <id>] [--workspace <id|name>] [--issue <id>] [--tag <tag>] [--sibling] [--global] [--target [path]] [--include-archived] [--limit <n>] [--facts] [--json]
pan memory status [issue] [--project <id>] [--workspace <id|name>] [--history <n>] [--json]
pan memory timeline [--workspace <id|name>] [--days <n>] [--limit <n>] [--json]
pan memory read <path> [--workspace <id|name>] [--from <n>] [--lines <n>]
pan memory reset <scope> <scopeId> --reason <text> [--project <id>] [--from <iso>] [--json]
pan memory summary [issue] [--project <id>] [--workspace <id|name>] [--date <yyyy-mm-dd>] [--json]
pan memory doctor [--project <id>] [--json]
pan memory backfill [--workspace <id>] [--project <id>] [--dry-run] [--json]
pan memory pin <doc-path> [--project <id> | --workspace <id>] [--json]
pan memory unpin <doc-path> [--project <id> | --workspace <id>] [--json]
pan memory pins [--project <id> | --workspace <id>] [--json]
pan memory config [--json]
pan memory show <id> [--project <key> | --user | --machine | --here]
pan memory list [--type <t>] [--query <q>] [--review | --all] [--project <key> | --user | --machine | --here] [--json]
pan memory add <id> --type <feedback|project|reference|user> --description <text> [--title <text>] [--body <text> | --body-file <path>] [--tags <a,b>] [--always] [--source <text>] [--supersedes <ids>] [--cite <reference>]... [--project <key> | --user | --machine] [--json]
pan memory edit <id> [--type <t>] [--title <text>] [--description <text>] [--body <text> | --body-file <path>] [--tags <a,b>] [--source <text>] [--supersedes <ids>] [--cite <reference>]... [--clear-review] [--always | --no-always] [--project <key> | --user | --machine] [--json]
pan memory retire <id> [--project <key> | --user | --machine] [--json]
pan memory lint [--threshold <n>] [--no-llm] [--project <key> | --user | --machine | --here] [--json]
pan memory sync [--setup <git-url>] [--status] [--json]
pan memory reindex [--project <key>] [--json]
```

## Notes

- `search --sibling --issue <id>` searches same-project sibling issues instead of the selected issue.
- `search --global` merges results across every registered project instead of just the selected/default one.
- `search --workspace` accepts either a workspace id or a workspace name; a name matching more than one workspace across projects errors instead of guessing.
- `search --target [path]` (Subspace `target-search` parity) finds every non-archived workspace whose `path` targets a directory — bare `--target` defaults to the current working directory. Mutually exclusive with `--workspace`/`--issue`/`--global`. Fans out per matched workspace (which may span several projects) and merges by rank score, same as `--global`'s per-project merge. When no workspace targets the directory, prints a friendly "No workspaces target `<dir>`." note and exits 0.
- `search` (human output only) prints matching curated facts first, under `Project memory:`/`Operator memory:`/`Machine memory:` (PAN-3957, PAN-4578, at most 5 each), before the observation hits below them. `--json` is unchanged — still the observation array only.
- `--facts --json` prints one line `{ facts, observations }`: up to 5 matching facts per store, each with `scope`, `type`, `id`, `title`, `description`, `tags` and `file` (no body), read from this checkout's store (the one `add` writes; `--project <key>` reads that project's primary checkout instead), the operator store and the machine store; observations in a short form without `narrative`; and without a scope flag, observations come from the project that owns the current directory (`--global` when none does). `--facts` without `--json` exits 1.
- `status` and `summary` address a workspace three ways, in precedence order: `--workspace <id|name>`, an issue positional, then the workspace that owns the current directory. With none of the three resolvable the command exits non-zero and names all three modes. A workspace with no issue (main/scratch) is titled by its workspace name in `summary` output.
- `status --history <n>` prints the current status first, then up to N archived statuses newest-first with their archive timestamp, phase, and headline. N is capped at 50; the rollup writer prunes the on-disk archive to its three most recent entries, so N above 3 returns whatever is still retained. `--history` with `--json` emits `{current, history}` where each history entry is `{archivedAt, path, status}`.
- `timeline` prints one row per observation — timestamp, the action status or summary, and the files touched — oldest first, for the workspace named by `--workspace` or the one owning the current directory. `--days` counts today as day 1 and defaults to 7; `--limit` caps the row count at the 50 most recent by default; `--json` emits the observation rows.
- `read` prints a file from the workspace's memory home; `<path>` is relative to that home and `--from`/`--lines` slice it by 1-based line number. It refuses, with a non-zero exit, any absolute path, any `../` traversal, and any symlink whose real target is outside the home — so Claude Code JSONL session files under `~/.claude` are unreachable by construction.
- `reset` creates a reset marker; it does not delete historical memory records.
- `doctor` exits non-zero when an active agent has no successful extraction in the last hour.
- `backfill` reads historical Claude Code JSONL transcripts under `~/.claude/projects/` and extracts observations for sessions whose first-message cwd maps to a registered workspace; unmatched sessions are skipped. Read-only on the JSONL files — `--dry-run` reports matches without extracting or writing anything.
- `pin`/`unpin`/`pins` manage docs injected under the knowledge budget at prompt time. `--workspace` overrides `--project`; paths are stored project-relative regardless of scope.
- `show`/`list` read curated memory facts (PAN-3957) — short, human-reviewable markdown files with frontmatter, committed in the repo and distinct from the observation substrate above. `--project <key>` always reads that project's primary checkout; with neither `--project` nor `--user`, `show`/`list` default to the primary checkout too (the store the launch-time index was rendered from) — pass `--here` to read the cwd checkout's own store instead (useful inside a workspace before its branch merges). `list` defaults to active facts only; `--review` shows only facts carrying a review marker (whatever their status), `--all` shows every fact including superseded and retired ones (a non-active line ends with `[superseded by <id>]`, `[superseded]`, `[retired]` or `[review: <markers>]`), the two are mutually exclusive, and `list` exits non-zero when any fact file fails to parse, printing a `Problems:` block.
- `add`/`edit`/`retire` write curated facts into the checkout that owns the cwd (or `--project <key>`'s primary checkout, or `--user` for the operator store, or `--machine` for the machine store); they never accept `--here` and never commit — each prints the `git add`/`git rm` + commit hint to run yourself. `add --type user` without `--user` or `--machine` is refused (user facts belong in the operator store). In a repo that git-ignores `.overdeck/memory/`, `add` writes nothing, prints `Not saved:` and exits 1: append the printed lines to `.gitignore` if the operator owns the repo, otherwise use `--user` or `--machine`. The operator store (`--user`) travels with you across machines and refuses home-directory paths; the machine store (`--machine`, `~/.overdeck/context/machine-memory/`) is this machine only and accepts them. A fact whose text contains an absolute home-directory path is refused in the project and operator stores, and secret-like text is refused everywhere. `edit` requires at least one field flag and always bumps `updated`; `--clear-review` removes a review marker, reactivating the fact in the launch index.
- `add --always` (and `edit --always`/`--no-always`, either alone counts as a change) marks a fact `always: true`: it leads every launch index ahead of the usual type/updated/id order, and is never a prompt-time retrieval candidate (PAN-5358). `add`/`edit` also refresh that store's entry in the fact vector cache best-effort after a successful write; a failed or timed-out refresh prints a warning to stderr without changing the exit code or the written fact.
- `reindex` refreshes the fact vector cache for the project store (same target as `add`/`list`, or `--project <key>`'s), the operator store, and the machine store, printing `<scope>: <embedded> embedded, <reused> reused` per store (or `--json`'s `{ stores: [...] }`); unlike the best-effort refresh after a write, it exits 1 when embedding fails. Outside a registered project with no `--project`, it skips the project store with a note instead of failing.
- `add --source <text>` records who or what made the rule, and when (one line, at most 200 characters); `add` always writes `created: <today>`. `--supersedes <a,b>` names facts in the same store that this one replaces: each is rewritten with `status: superseded` and `superseded_by: <id>` and kept on disk, and drops out of the launch index and `search`. Every file is checked before any is written; a missing, unparseable or already-superseded id is refused and nothing is written. The commit hint names every file written. `edit --source` replaces the attribution; `edit --supersedes` appends to the fact's existing `supersedes` list (the way to link an old rule after the fact) and is refused when the edited fact is itself superseded. `edit` keeps `created`, the supersession links, `status` and any unknown frontmatter keys. To undo a supersession, edit both files by hand.
- `--cite <reference>` (repeatable, at most 10) names what backs a fact, so that others can check it: `src/x.ts:183` or `src/x.ts:183-186` (stored with the current commit and a fingerprint of the lines; commit the lines first), `issue:PAN-123`, `pr:7940`, `commit:<sha>`, `https://…` or `conversation:<name>`. A reference that does not exist is refused with `Not saved: <reason>`, exit 1, and nothing is written; when the tracker or GitHub does not answer, the fact is saved and stderr says `Not checked:`. Never cite a local address, an address with a token, or a path outside of the project. `--user` and `--machine` facts cannot cite a file; cite its https address. `edit --cite` replaces the whole list. Give a citation with every `project` and `reference` fact; `add` prints a tip when it is missing.
- `[recheck]` in the launch index means that the code a fact cites has changed. Open the fact and check it against the code. If it still holds, cite the lines again with `edit --cite` (repeat the citations to keep); if not, correct or supersede the fact.
- `show <id>` prints `Source: <file>`, then `Attribution:`, `Created:`, `Status:` (only for a superseded or retired fact) and `Supersedes:` lines and a `Citations:` list (each reference with its address, and `(may be out of date)` when its lines changed), each only when the fact has that value, then the raw file.
- `lint` reports, for one store (chosen like `list`), supersession link problems, citations whose lines changed or whose file is gone (`may be out of date, check this fact`), duplicate pairs and contradicting pairs; it never edits a fact and exits 0 after any report (1 only for a bad flag or an unresolvable store). Similarity uses the configured conversation-search embedder when it is available and falls back to local word overlap, naming the reason; `--threshold <n>` (0-1) overrides the duplicate threshold. The contradiction pass asks the memory extraction provider about at most 20 of the most similar active pairs; `--no-llm` skips it. Superseded facts are left out of the duplicate and contradiction checks.
- `sync` (PAN-4578) syncs the operator store with a private git repository you own. `--setup <git-url>` turns it on once per machine (it moves home-path facts to the machine store first); after that `pan sync`, the dashboard, and every `--user` write sync it too, and `--status` reports its state without the network. When two machines edit the same fact, the remote version keeps the id and yours is kept as a review-marked `<id>-conflict-<machine>` fact to resolve with `edit --user` and `retire --user`. A changed fact that contains secret-like text or a home-directory path is held back: it stays on this machine, uncommitted, and every sync reports it. After a `synced` outcome, `sync` also refreshes the operator store's vectors, best-effort.
