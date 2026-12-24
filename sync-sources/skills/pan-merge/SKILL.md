---
name: pan-merge
description: "pan merge — merge an issue through the dashboard merge door, cancel actionable Flywheel auto-merge rows, or void a UAT batch"
triggers:
  - pan merge
  - merge an issue
  - cancel auto-merge
  - flywheel auto-merge cancel
  - void a uat batch
allowed-tools:
  - Bash
  - Read
---

# pan merge

Use this skill to merge an issue through Overdeck's merge door, to cancel a pending, blocked, or failed Flywheel auto-merge row, or to void a UAT batch.

## Commands

```bash
pan merge <id>
pan merge cancel <id>
pan merge void <generation> [--reason <text>]
```

## Merge

```bash
pan merge PAN-123
```

Posts `POST /api/issues/:id/merge` (the dashboard Merge button's route) with this machine's internal token. The route runs the merge gate and the post-merge lifecycle. A refusal prints the gate's reason and exits 1. Use this instead of curling the route: the route requires a credential, so a bare curl gets 401.

The route runs the merge inside the request, so a busy dashboard can take longer to answer than the client waits. Only a refused connection prints `The dashboard is not reachable`; then nothing was merged. Any other lost answer (a timeout or a dropped connection) prints that the merge may still be running. The command then follows the merge on the dashboard (`GET /api/merge-queue`) for up to 20 minutes and prints `Merged <id>` or `Merge failed for <id>: <reason>`. If no merge shows up within 2 minutes, the dashboard stops answering for 2 minutes, or the merge is still running at 20 minutes, it says so and exits 1. Check the issue on the dashboard before you run `pan merge` again.

When the merge has to wait for CI, or for another merge, the command prints `Queued for merge: …` with what it waits for (for example `waits for the checks of #7227`) and exits 0. The merge keeps its place and starts by itself; other ready PRs merge meanwhile. Do not run `pan merge` again for it.

While `main` is red, a merge that you ask for from an agent session waits the same way (`waits because main is red since …`). Do not work around it. If your pull request repairs `main`, write "Repairs main" or the link of the failed run in its text; then it merges.

## Cancel

```bash
pan merge cancel PAN-123
```

Cancels one actionable Flywheel auto-merge row for the issue id. The command calls the dashboard `DELETE /api/merge-train/auto-merge/:id` endpoint, removes that row from the active or problems list, and announces `auto-merge cancelled for <issueId>`.

The cancel holds the pull request it was given for, at every later head, until someone schedules it again (**Schedule again** on the merge train). It does not hold a later pull request of the same issue. The merge train shows who cancelled it, so a cancel you run carries your conversation or agent id.

An issue can hold duplicate rows from separate scheduling attempts. When more actionable rows remain, the success message reports the count and tells you to re-run `pan merge cancel <id>` to clear the next row; repeat until the normal success message contains no remaining-row notice.

If the cooldown has already expired and the selected row transitioned to `merging`, the command exits non-zero and reports that the merge is already in progress. If the issue has no auto-merge row but its merge waits in the queue, the command ends that wait and prints `Cancelled the waiting merge of <id>`. If there is neither, it exits non-zero with `No pending auto-merge or waiting merge for <id>`.

## Void a UAT batch

```bash
pan merge void uat/min-dune-1128-3 --reason "both members merged by hand"
```

Voids a `ready` or superseded UAT batch so it can never merge (`POST /api/merge-train/generations/:name/void`). The batch becomes `invalidated` with your reason, an activity entry records the void, and Overdeck tries to stop its UAT stack. Read the result line: if it says the stack did not stop, cleanup retries the teardown, so do not assume the stack is down yet. The next merge-train tick removes its `uat-*` worktree and `uat/*` branches, with the train on or off; with the train on, that tick may assemble a fresh batch from the features still ready. Voiding an already-voided batch succeeds and changes nothing, so retrying after a lost answer is safe. It refuses a batch that is still assembling, being merged, or already merged or failed. The route is operator only, so an agent token gets 403: run it only when the operator asks.

## Guardrails

- A pending row is cancellable during the five-minute cooldown; blocked and failed rows remain cancellable afterward.
- Do not use raw HTTP when the CLI is available; the CLI supplies the dashboard internal token.
- A `merging` entry cannot be cancelled safely; let the merge pipeline finish or fail visibly.
