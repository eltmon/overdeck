---
name: pan-close
description: "pan close <id> — close-out ceremony for a completed and merged issue"
triggers:
  - pan close
  - close issue
  - close out
  - finalize issue
allowed-tools:
  - Bash
---

# pan close

Run the command now:

```bash
pan close <issue-id>
```

Useful options:

```bash
pan close <issue-id> --json
pan close <issue-id> --force
```

`pan close` first prints the Definition-of-Done gate table: row number, gate ID,
expected evidence, observed evidence, and `PASS`, `MISS`, `SKIP`, or
`MISS-ACCEPTED`. An unaccepted `MISS` blocks every archive, teardown, and tracker
mutation. `--force` skips the confirmation prompt; it never bypasses this gate.

Before that it prints one `Warning:` line for each sign that the issue is not
finished or that something would be lost: no merged pull request closes it ("Part
of #n" does not), another pull request or a pushed branch of it is still open, its
workspace has uncommitted or unpushed work, or a handoff conversation is still
busy. Warnings do not stop the command, not even without `--force`: read them, and
close only when each one is expected.

Each overridable row has one explicit acceptance flag:

```text
--accept-review       Row 1: review passed
--accept-tests        Row 2: tests passed
--accept-verification Row 3: branch verification passed
--accept-merged       Row 4: PR merged on the forge
--accept-post-merge   Row 5: post-merge lifecycle completed
--accept-main-verify  Row 6: merge commit verified on main
--accept-ship         Row 7: version strings propagated
--accept-deploy       Row 8: live dashboard build includes the merge
```

An acceptance records the flag, operator identity, and timestamp as a durable,
auditable trail (commit trailer or PR comment) — never a pipeline record. The
autonomous flywheel may run a clean close-out, but it cannot use `--accept-*`;
an operator must apply every override after reviewing the miss.
Row 8 probes the dashboard's `/api/health` three times (5 s timeout, 2 s apart) before it
reports `dashboard not reachable … after 3 attempts`, so a short server stall is not a miss.
Row 3 passes a stale `running` or `skipped` verification artifact when the work landed and
main CI is green.
A row 6 miss names `main_verify_required_checks` as the setting to adjust: with no list set,
every check run on the merge commit must pass (at least one, none failed, none still running).
Rows 1 and 2 retry a failed PR read once. `pull request read failed on the forge after 2 attempts: …`
means the forge could not be read — re-run `pan close`; it is not evidence that the PR is missing.
Use an override only when the missing evidence is understood:

```bash
pan close PAN-1234 --force
# Row 8 deploy: MISS — live server build predates the merge
pan close PAN-1234 --force --accept-deploy
# Row 8 deploy: MISS-ACCEPTED — override is now durable and auditable
```

## Residue Disposition

For tracker-closed issues with stale convention PRs/MRs (PAN-3396), use `--residue`:

```bash
pan close PAN-1234 --residue "pre-record-era stale PR cleanup"
```

`--residue` records a residue disposition: closes stale convention PRs/MRs with an honest "no merge claim"
comment, verifies the tracker issue is closed, skips the Definition-of-Done gate with verified evidence,
and marks the issue terminal without asserting a merge claim. Residue is operator-conversation-only and
cannot be combined with `--abandon` or `--accept-*` flags.

## What It Does

Runs the close-out ceremony after mechanically checking review, tests, branch verification,
forge merge, post-merge lifecycle, main verification, deployment, and teardown — all derived
from the PR, checks, and git, never a stored field. Merge puts the issue in the derived
`merged` state; close-out is the deliberate final step that completes the xBRIEF, archives
planning artifacts, applies final cleanup, and closes the tracker issue.

Close-out also archives the issue's Claude Code Flywheel handoff successors whose last turn ended
(other harnesses are kept; a `pan handoff --fresh` conversation counts when the Flywheel started it)
(`close-out:archive-handoff-successor`) and removes each one's handoff worktree when it is
clean, pushed and holds no ignored files beyond rebuildable folders and the handoff brief
(`close-out:remove-handoff-worktree`). Those lines report what was kept and
why; they never fail the close-out.

Close-out is lighter than `pan wipe`: it preserves history and follows the configured
cleanup policy instead of force-deleting everything.

## When to Use

- After the PR has merged and the issue is in the derived `merged` state
- After post-merge verification on `main` has passed and the live build includes the merge
- Completing the lifecycle for a finished issue

## Close-Out Configuration

The `[close_out]` table in `~/.overdeck/cloister.toml` controls what close-out is allowed to do:

```toml
[close_out]
remove_workspace = true
delete_feature_branch = false
auto = true
auto_delay_minutes = 60
```

- `remove_workspace` — delete the worktree/workspace during close-out when true. Default `true` since PAN-4283. A folder that stays, for example because of pictures in `.tmp/`, goes 3 days after the close when it holds no other work and nobody uses it; its records and pictures are copied to `~/.overdeck/removed-folders/<id>/` first. `pan workspace keep <id>` keeps it.
- `delete_feature_branch` — delete local/remote feature branches during close-out when true. Default `false`. The closed-issue reaper respects it too: with `false` the branches stay.
- `auto` — automatic close-out (PAN-4547), default `true`. The Deacon closes out an open GitHub issue labelled `verifying-on-main` once every Definition-of-Done row passes, with no `--accept-*` override. It skips `parked` and operator-paused issues. A missed row leaves the issue open and posts one activity entry naming the row; that issue still needs `pan close` (with an operator's `--accept-<row>` where the miss is real but acceptable).
- `auto_delay_minutes` — minutes automatic close-out waits after the deploy that contains the merge (the merge time when the deploy check does not apply to the project). Default `60`, whole minutes 0 to 10080.

Edit these from the dashboard at Settings → Close-out, which also shows how much disk space closed issues' workspaces are using and can run cleanup for you.

## See Also

- `gh pr view <issue-branch>` — check approvals and checks before close-out
- `pan wipe <id>` — forceful cleanup including branches (for abandoned work)
