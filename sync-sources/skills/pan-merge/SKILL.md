---
name: pan-merge
description: "pan merge — merge an issue through the dashboard merge door, or cancel actionable Flywheel auto-merge rows"
triggers:
  - pan merge
  - merge an issue
  - cancel auto-merge
  - flywheel auto-merge cancel
allowed-tools:
  - Bash
  - Read
---

# pan merge

Use this skill to merge an issue through Overdeck's merge door, or to cancel a pending, blocked, or failed Flywheel auto-merge row.

## Commands

```bash
pan merge <id>
pan merge cancel <id>
```

## Merge

```bash
pan merge PAN-123
```

Posts `POST /api/issues/:id/merge` (the dashboard Merge button's route) with this machine's internal token. The route runs the merge gate and the post-merge lifecycle. A refusal prints the gate's reason and exits 1. Use this instead of curling the route: the route requires a credential, so a bare curl gets 401.

The route runs the merge inside the request, so a busy dashboard can take longer to answer than the client waits. Only a refused connection prints `The dashboard is not reachable`; then nothing was merged. Any other lost answer (a timeout or a dropped connection) prints that the merge may still be running. The command then follows the merge on the dashboard (`GET /api/merge-queue`) for up to 20 minutes and prints `Merged <id>` or `Merge failed for <id>: <reason>`. If no merge shows up within 2 minutes, the dashboard stops answering for 2 minutes, or the merge is still running at 20 minutes, it says so and exits 1. Check the issue on the dashboard before you run `pan merge` again.

## Cancel

```bash
pan merge cancel PAN-123
```

Cancels one actionable Flywheel auto-merge row for the issue id. The command calls the dashboard `DELETE /api/merge-train/auto-merge/:id` endpoint, removes that row from the active or problems list, and announces `auto-merge cancelled for <issueId>`.

An issue can hold duplicate rows from separate scheduling attempts. When more actionable rows remain, the success message reports the count and tells you to re-run `pan merge cancel <id>` to clear the next row; repeat until the normal success message contains no remaining-row notice.

If the cooldown has already expired and the selected row transitioned to `merging`, the command exits non-zero and reports that the merge is already in progress. If there is no actionable auto-merge row for the issue, it exits non-zero with `No pending auto-merge for <id>`.

## Guardrails

- A pending row is cancellable during the five-minute cooldown; blocked and failed rows remain cancellable afterward.
- Do not use raw HTTP when the CLI is available; the CLI supplies the dashboard internal token.
- A `merging` entry cannot be cancelled safely; let the merge pipeline finish or fail visibly.
