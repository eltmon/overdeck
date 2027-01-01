# The agent `gh` wrapper on Bash 3.2 (PAN-8210)

The user guide is [GitHub commands inside an agent](../../cli/agent-commands.mdx). The list of what the wrapper refuses
is in [AGENT-ISOLATION.md](../AGENT-ISOLATION.md), "What the `gh` shim refuses, and what it cannot".

## The fault

On macOS, `/bin/sh` and `/bin/bash` are Bash 3.2. That version ends a command substitution at the first unbalanced `)`.
The alias check had a `case` statement inline in `"$( … )"`, so the `)` of its first pattern ended the substitution.

- Every `gh` command except `gh api` printed `command substitution: … syntax error near unexpected token`.
- The check found no alias, so every alias passed. The refusals of commands written in full still worked.
- `bash -n` does not report it: Bash 3.2 parses the substitution only when the line runs. A test must run the wrapper.

The matching is now the function `_overdeck_gh_alias_hit`, and the substitution holds only its name. Write new checks
the same way: a `case` belongs into a function, never inline in `$( )`.

## Owners

| What | Where |
| --- | --- |
| The alias check, `GH_ALIAS_DENY_SH`, and the destructive refusals | `src/lib/launcher-git-guard-destructive.ts` |
| The whole wrapper, `buildGhShimLines`, and the grant-label refusals | `src/lib/launcher-git-guard.ts` |
| The command words that the checks compare, `GH_SUBCOMMAND_SH` | `src/lib/launcher-gh-shim-limits.ts` |

**State.** The check keeps none. It reads `gh alias list` on each call, with standard input closed, and `gh` owns that
list. The wrapper is a file in the agent's `git-guard` directory. The launcher writes it at each launch, so a fix
reaches an agent when it starts again. Never edit an installed wrapper.

## Authorization

- **Requester:** the agent (or the Flywheel) that runs `gh`. It cannot approve its own request, and the wrapper has no
  override for a refused call.
- **Approver:** the operator, who runs the command outside the agent. The merge role (`ship`) may merge and release, but
  the alias and grant-label refusals hold for it too.
- **Order:** the alias check runs first, then the grant labels, then the destructive commands. A refused call exits 1
  before the usage ledger and the real `gh`.

This fix grants nothing new. The wrapper is a `PATH` shim, not a boundary.

## Test evidence

Both files run the generated wrapper under `/bin/bash` and `/bin/sh` against a stub `gh` that records its arguments
(`fixgh-fixture.ts`). Nothing reaches GitHub.

| Plan item | Test in `src/cli/commands/__tests__/` | What it proves |
| --- | --- | --- |
| `parse` | `fixgh-parse.test.ts` | Allowed commands reach the stub once, with the same arguments, input and exit code, and nothing on stderr. No `case` in the generated `git` and `gh` wrappers is one that Bash 3.2 would cut; this check also works on Linux. |
| `regression` | `fixgh-regression.test.ts` | Aliases, merges, releases, deletes and grant labels are refused and never reach the stub. Empty and malformed alias lists leave a read alone. |

**On macOS:** the `gh-shim-macos` workflow runs both files for a pull request that changes the wrapper. The first
successful run was [52860503251](https://github.com/eltmon/overdeck/actions/runs/52860503251) on 2026-12-30, with
`GNU bash, version 3.2.57(1)-release (arm64-apple-darwin25)`. The test titles in its log name the version of each shell.

**On Linux:** set `OVERDECK_TEST_BASH` to a Bash 3.2 binary to add it to the shells. Without it, `/bin/sh` and a newer
Bash cannot show the fault when they run the wrapper. `bash --posix` is no substitute, because a newer Bash parses the
broken form in that mode too.
