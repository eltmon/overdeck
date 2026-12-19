# Overdeck Skills ↔ CLI Convention

How Overdeck's Claude Code skills relate to the `pan` CLI binary, and the rules
for keeping the two in sync.

## TL;DR

- **`pan <verb>`** = a subcommand of the `pan` binary. Discoverable via `pan --help`.
- **`/pan-<verb>`** = a Claude Code skill at `skills/pan-<verb>/SKILL.md` that *wraps* `pan <verb>`. Discoverable when an agent types `/pan-<verb>` or when a skill's triggers match user intent.
- The `pan-` prefix is also a **namespace** — workflow, reference, and topical skills use the same prefix without being a 1:1 wrapper of a CLI verb.
- Not every CLI verb gets a skill. Trivial verbs whose `--help` is enough are deliberately excluded.

## The four shapes a `pan-*` skill takes

| Shape | What it is | Example |
|---|---|---|
| **CLI-wrapper** | Wraps a single `pan <verb>` command. Body explains when to invoke it and how to interpret common outputs. | `/pan-start` → `pan start <id>` |
| **CLI-sub-wrapper** | Wraps a sub-namespaced command. | `/pan-admin-hooks` → `pan admin hooks` |
| **Workflow** | Orchestrates multiple CLI verbs in a specific order to accomplish a higher-level goal. | `/pan-code-review`, `/pan-oversee` |
| **Reference** | Documentation-only. Does not directly invoke commands; tells the agent how to think about a concept or where to look. | `/pan-workflow`, `/pan-quickstart`, `/pan-help` |
| **Topical** | Covers a topic that doesn't map to a single CLI verb but lives in Overdeck's namespace. | `/pan-network`, `/pan-docker`, `/pan-tts` |

## Rules

### For CLI-wrapper skills

1. **Directory name matches the verb.** `pan-<verb>/` ↔ `pan <verb>`. No abbreviation, no synonym. If the CLI command is `pan doctor`, the skill is `pan-doctor`, not `pan-health`.
2. **Frontmatter description starts with the wrapped command.** Format: `"pan <verb> [args] — one-line purpose"`.
3. **Every flag, subcommand, and argument the SKILL.md mentions must exist on the current CLI.** The skills linter (`scripts/lint-skills.sh`) enforces this — see "Linting" below.
4. **When the CLI changes, the skill changes in the same commit.** A CLI change that breaks a wrapper skill is incomplete.

### For workflow / reference / topical skills

1. Still use the `pan-` prefix — the prefix is what tells discovery tooling and agents the skill belongs to Overdeck's namespace.

   Exception: `okf` and `wiki` keep the command name their users type (`/okf`, `/wiki`); a skill is invoked by its directory name.
2. Frontmatter description should make the shape obvious: `"Workflow:"`, `"Reference:"`, `"Topical:"` is allowed as a lead-in but not required.
3. These skills are exempt from the strict CLI-flag matching the wrappers are subject to — they're allowed to discuss CLI verbs descriptively without being required to enumerate every flag.

## What does NOT get a wrapper skill

Wrapping every CLI verb in a skill is a tax, not a feature. A skill exists to add **non-trivial guidance** beyond what `--help` already prints. Verbs that get wrapped:

- Have a non-obvious workflow (when to use, what to read first, how to interpret output).
- Compose with other commands the agent should know about.
- Have failure modes that need specific recovery advice.

`pan pause`, `pan unpause` and `pan untroubled` are intentionally wrapped because their persistent gate semantics and interaction with `pan start` / `pan kill` need more guidance than `--help` can provide.

Verbs that **don't** get wrapped (current exclusion list, with rationale):

| Verb | Why no skill |
|---|---|
| `pan answer` | `--help` is sufficient; the command lists the live menu before accepting a numbered choice. |
| `pan backup`, `pan restore` | `--help` is sufficient; no judgment calls. |
| `pan caveman-compress` | Internal-only utility. |
| `pan fork`, `pan unarchive-conversation`, `pan resume` | Single-purpose, output is self-explanatory. |
| `pan map` | `pan map` manages architecture maps and its `--help` plus `features/architecture-maps.mdx` cover it; `/pan-map` is the unrelated topical skill for `.overdeck/context/codebase/` orientation files. |
| `pan open` | `--help` covers targets and flags; see `features/open-in-overdeck.mdx`. |
| `pan integrate` | `--help` covers targets and flags; see `features/open-in-overdeck.mdx`. |
| `pan review-branch` | `--help` covers it; see `features/branch-review.mdx`. |
| `pan recover`, `pan restore` | Recovery flows are documented in workflow skills (`pan-diagnose`). |
| `pan scope`, `pan staffing`, `pan test` | Power-user commands documented in topical/workflow skills as needed. |
| `pan cost`, `pan update`, `pan serve` | Operations whose `--help` is self-contained. |
| `pan health` | Distinct from `pan doctor`; runtime-health output is meant to be read directly. |
| `pan admin conversations` | Internal backfill utility; `--help` covers the single subcommand. |
| `pan admin seed-uat-fixtures` | Guidance lives in `roles/test.md` (when to seed) and `docs/WORKSPACE-CONTAINERS.md` (what it does); `--help` covers the mechanics. |
| `pan pair`, `pan devices`, `pan token`, `pan triggers`, `pan machines` | `--help` plus `configuration/remote-access.mdx`, `configuration/triggers.mdx` and `configuration/linked-machines.mdx` cover it. |

This list is **deliberate, not aspirational.** Adding a wrapper for any of these should be justified case-by-case.

**`pan workspace` was removed from this list (PAN-1990).** `pan workspace` is overloaded: its older subcommands (`create`, `migrate`, `ssh`, `sync-auth`, `start`, `stop`, `destroy`, `render-devcontainer`, …) are the PAN-428 issue/git-worktree lifecycle, still power-user commands with no wrapper skill. Its newer subcommands (`new`, `main`, `get`, `activate`, `archive`, and `list --kind/--archived`) are the PAN-1990 projects/workspaces domain (kinds, doors, memory homes) — genuinely non-obvious workflow, so `sync-sources/skills/pan-workspace/SKILL.md` wraps *only* that subset. It does not document the PAN-428 subcommands; those remain unwrapped per the rationale above.

## Linting

`scripts/lint-skills.sh` runs as part of `npm run lint`. For every CLI-wrapper skill, it:

1. Extracts every `pan <verb> ...` invocation from the SKILL.md.
2. Cross-checks each flag, subcommand, and positional argument against `pan <verb> --help`.
3. Fails CI if any reference doesn't exist on the current CLI.

Workflow / reference / topical skills are not subject to the strict invocation-parse check, but the linter still flags obviously stale references (e.g., a command that no longer exists at all).

`scripts/guard-no-state-layer.sh` (`npm run lint:no-state-layer`) also scans every `.md` under `sync-sources/`, `src/lib/cloister/prompts/`, and `roles/` with the same pattern set it applies to `src/`: the deleted record plane (`records/`, `statusOverrides`, `IssueRecord`), the deleted status fields (`readyForMerge`, `recoveryTrips`, `reviewStatus`, `testStatus`, `verificationStatus`, `inspectStatus`, `mergeStatus`, `releaseStatus`), `overdeck-state`, `task-door`, `auto-commit`, and the deleted `/api/review/:id/status` endpoint. Describe the derived model instead (`state`, `attention`, `pr.reviewState`, `pr.checks`, `pr.mergeable`, as `pan show <id> --json` prints them). Two files are exempt by name: `sync-sources/rules/protect-overdeck-state-branch.md` and `sync-sources/skills/pan-admin-migrate-plan-home/SKILL.md`.

### When the linter trips you up

- If you're **adding a CLI flag**, update the wrapper skill in the same commit.
- If you're **removing a CLI flag**, search the `skills/` tree for references and clean them up in the same commit.
- If you're **renaming a verb**, rename the wrapper directory in the same commit.
- If you're keeping a one-release compatibility redirect for a renamed skill, add it to the linter's legacy redirect table. The old skill must be a minimal redirect stub, not a copy of the old workflow.

## How skills are distributed

Source of truth lives in `skills/` in the overdeck repo. The flow:

```
skills/pan-<verb>/SKILL.md            (canonical, committed)
        │
        │ pan sync
        ▼
~/.overdeck/skills/pan-<verb>/      (installed copy)
        │
        │ pan sync (devroot symlink)
        ▼
~/.claude/skills/pan-<verb>/          (Claude Code discovers from here)
```

Run `pan sync` after editing any skill source to push it through to your active Claude sessions.

A handful of skills live in `sync-sources/dev-skills/` instead: same shape and
same `pan-<verb>` convention, but they document Overdeck-repo-development
workflows (e.g. `pan-swarm`, `pan-commit`, `pan-dashboard-restart`) rather than
end-user CLI usage, so they are not installed by default and are exempt from
`lint-skills.sh`'s CLI cross-check.

## Creating a new wrapper skill

1. Confirm the verb meets the "non-trivial guidance" bar above.
2. Add a CLI verb if one doesn't exist yet (or document why the skill wraps an existing command differently).
3. Create `skills/pan-<verb>/SKILL.md` with frontmatter that starts with `"pan <verb> [args] — purpose"`.
4. Write the body. Keep it tight — only add what isn't already obvious from `--help`.
5. Run `npm run lint` to confirm the linter accepts the new skill.
6. Run `pan sync` to install it locally.

For the full skill-authoring guide (frontmatter shape, trigger phrasing, progressive disclosure), see `/pan-skill-creator`.

## Related

- `/pan-skill-creator` — skill authoring guide
- `scripts/lint-skills.sh` — the consistency linter
- `scripts/lint-permissions.sh` — a sibling linter for permission-flag emission (different concern, same shape)
