---
name: pan-done
description: "pan done <id> — mark work complete and signal the review pipeline"
triggers:
  - pan done
  - mark done
  - work complete
  - signal done
  - complete issue
allowed-tools:
  - Bash
---

# pan done

Run the command now:

```bash
pan done <issue-id>
```

## What It Does

First it prints your questions to the operator (`pan ask --title`) that are still open. They
cause no error and stop nothing. Close a settled one with `pan ask resolve <id>` and leave the others open:
the answer still reaches the issue after you end.

Then it signals that work on an issue is complete, in this order:

1. Looks for a merge conflict with the target branch. If there is one, it names the
   files and stops; no check has run. Run `git merge origin/<target>` in the directory it
   names, resolve the files, commit, and run `pan done` again.
2. Checks for open plan items, uncommitted changes and missing tests.
3. Merges the target branch into the branch in the workspace.
4. Runs the contract checks the branch's changes can break, on the merged tree. If one
   fails, nothing was pushed: commit the fix and run `pan done` again.
5. Pushes the commit it checked, opens or updates the pull request and requests review.
   Do not commit while `pan done` runs: it refuses to push a commit it did not check.

`pan done`
writes nothing else — no pipeline record, no status field; the PR and its review state
are the whole answer to "is this in review." The agent's tmux session remains alive for
follow-up.

### Test-requirement gate

Before handing off, `pan done` scans the issue body for test-shaped keywords
(`test`, `regression test`, `unit test`, `Test:`, `## Test plan`, `vitest`,
`playwright`) and counts new lines added to `*.test.ts`, `*.spec.ts`,
`*.test.tsx`, and `*.spec.tsx` files in the branch's diff. If the issue asks for
tests but zero new test-file lines were added, the command refuses to close and
lists the matched keywords with their line numbers.

Use `--test-waived "<reason + sha of existing test that covers this>"` to skip
the gate when an existing test already covers the requirement. For example:

```bash
pan done PAN-1501 --test-waived "Regression coverage exists in src/lib/work/__tests__/test-requirement-gate.test.ts at abc1234"
```

`--test-waived` skips only the test-requirement gate; `--force` skips all
pre-flight checks.

### When the operator does the pushing

In a project with `push_policy: operator` (PAN-7128), `pan done` runs the same
checks on the branch as committed and then stops. It does not update the branch, push, open a pull request,
change the tracker or start review. It records "ready, waiting for your push"
with each repository's branch and commits and prints what to push. The operator
pushes (often one squashed commit) and opens the pull request; Overdeck then
aligns the workspace with the pushed commit and starts verification and review.
After review feedback, commit locally and run `pan done` again. If every item is
a `research` or `decision` item and nothing changed, it records that there is
nothing to push.

In a project with `push_policy: never` nobody pushes: `pan done` runs the same
checks and then starts verification and review on this computer, against the
local target branch and without a pull request.

## When to Use

- An agent has finished implementing a feature and all work is committed
- Manually signaling completion after direct edits to a workspace
- Re-signaling after fixing verification gate failures

## See Also

- `gh pr view <issue-branch>` — see what's queued for review
- Dashboard MERGE button — merge after approvals and checks are green
- `pan show <id>` — inspect the current state before signaling done
