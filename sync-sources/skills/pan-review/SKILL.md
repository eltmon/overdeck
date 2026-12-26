---
name: pan-review
description: "pan review <subcommand> — manage the code review lifecycle: re-request review, abort/restart review cycles"
triggers:
  - pan review
  - request review
  - review mode
  - restart review
  - abort review
  - code review lifecycle
allowed-tools:
  - Bash
  - Read
---

# pan review

Manage the review pipeline for completed agent work. Use this when an issue
has been signaled done by the work agent but you need to inspect, retry, or
abandon the review pass. Review verdicts are PR reviews (approve or request
changes) — there is no separate pipeline status to list, reset, or resync;
`gh pr list` and `gh pr view` answer "what's waiting" directly from the forge.

## Usage

```
pan review request <id>                            # Request review, or re-review after fixing feedback
pan review request <id> --workspace <abs-path> [--branch <name>]  # Review a git worktree pan start did not create
pan review abort <id>                               # Kill all running reviewers, leave worker idle
pan review restart <id> [--model <m>] [--role <r>]  # Resume review and re-dispatch reviewers missing a report
pan review waive-test-removal <id> --reason "<text>"  # Operator-only: waive a net test removal at the current head
pan review discussion <number> [--repo <owner/name>]  # Text of a GitHub issue or PR, only from accounts Overdeck trusts
```

Review mode (`quick` vs `full`) has no per-issue override (PAN-3917: the
per-issue record it lived on is gone). It is project/global configuration —
`roles.review.mode` in `config.yaml` — resolved once per run by
`resolveReviewMode()` so manual requests, automatic dispatch, and recovery
all agree. `quick` runs one combined-pass review agent; `full` runs the
parent plus the four-lane convoy (security, correctness, performance,
requirements) in parallel. Edit the project's `config.yaml` and re-run
`pan review request <id>` (or let the next automatic dispatch pick it up) to
change it. See `docs/REVIEW-AGENT-ARCHITECTURE.md` "Review modes".

## What each subcommand does

- **`request <id>`** — After fixing the issues a reviewer flagged, this
  re-triggers the review pipeline against the current branch state. Use this
  when the worker has committed fixes and you want the existing review pass
  to re-evaluate. After the issue's first PR merged, put follow-up commits on
  `feature/<id>` and open a new PR from it; this reviews that PR without
  reopening the issue. A follow-up PR on another branch is refused, and the
  refusal names the PR, its branch and the steps to move it.
  - `--workspace <abs-path>` reviews an existing git worktree of the issue's
    project that `pan start` did not create, on whatever branch it has
    (`--branch` only asserts the name). Overdeck records the worktree, so later
    requests need no flags. It verifies the folder as it stands, pushes the
    branch, finds or opens the PR and posts the verdict there. It never commits
    in, updates, switches or deletes the folder, and it never merges the PR:
    merge it on the forge. A push does not start a re-review; request one.
    Operator or a conversation of the issue's project only; an agent gets 403.
- **`abort <id>`** — Kills any currently running reviewer sessions but
  leaves the work agent alone. Use when reviewers are stuck or running
  against the wrong commit and you want to halt without waiting them out.
- **`restart <id>`** — Restarts the review parent, preserves completed reports,
  and re-dispatches reviewer lanes that have no report. Use when a reviewer
  crashed and the synthesis parent is waiting on that missing lane. Optional flags:
  - `--model <model>` — override the model for every reviewer in this run
    (e.g. `gpt-5.4`, `claude-sonnet-4-6`). Useful when the default model has
    misbehaved and you want to retry with a different one.
  - `--role <role>` — restart only one reviewer role (`correctness`,
    `security`, `performance`, `requirements`) instead of the whole convoy.
- **`waive-test-removal <id>`** — Operator-only. Grants a test-skip gate
  waiver pinned to the workspace's current head, for a diff whose net test
  removal you've reviewed and approved. Refuses any agent caller, including
  the Flywheel. Stored untracked at
  `<workspace>/.overdeck/test-removal-waiver.json`; it expires the moment the
  head moves, and never waives an added `.skip`/`.only`. Follow with
  `pan review request <id>` to re-run verification.

## When to use each

| Situation | Command |
|---|---|
| "What's waiting on me?" | `gh pr list --search "review-requested:@me"` |
| "What's ready to merge?" | `gh pr list --search "review:approved status:success"` |
| Worker pushed a fix, want re-review | `pan review request <id>` |
| Work was built in an ordinary worktree on a team-named branch | `pan review request <id> --workspace <abs-path>` |
| Follow-up work after the issue's PR merged | push to `feature/<id>`, open a PR from it, then `pan review request <id>` |
| Project should always run the full convoy | set `roles.review.mode: full` in `config.yaml` |
| Reviewer is hung, just kill it | `pan review abort <id>` |
| Reviewer crashed, resume the convoy with a different model | `pan review restart <id> --model gpt-5.4` |
| Only the security reviewer is broken | `pan review restart <id> --role security` |
| Operator approved deleting tests; test-skip gate fails | `pan review waive-test-removal <id> --reason "…"`, then `pan review request <id>` |

## Merging is NOT here

To merge an approved branch, use the **MERGE** button on the dashboard, or
`gh pr merge`. The merge agent runs autonomously once approvals and checks
are green and the PR is mergeable; humans only click the button.

## See also

- `pan show <id>` — inspect work agent state, xBRIEF status, recent activity
- `pan done <id>` — signal initial work completion (from the worker side)
- `pan-code-review` skill — orchestrated parallel code review with synthesis
- `roles/review.md` — the review role's frontmatter and prompt
- `docs/REVIEW-AGENT-ARCHITECTURE.md` — full design of the review convoy
