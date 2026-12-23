# PAN-6979 W8 — live three-repo check

Run on 2026-12-23 against the deployed dashboard (build `6ed0a3a1ab0`, then
`8f18a5a3` after the Flywheel's 16:11 UTC restart). Both builds contain
PAN-6983 (adopt door, #7009) and PAN-6984 (ticket search, #7011). The
operator approved the throwaway repositories and the three merges.

## Setup

- Three private repositories under `eltmon`, each a README plus one test
  file (`check.test.sh`) on its PR branch. No secrets, no personal data.
- Registered with `pan project clone`: `overdeck-ticket-check-a` (prefix
  `OTC`, GitHub issues as the tracker), `-b` (`OTCB`) and `-c` (`OTCC`).
- Ticket `OTC-1` = issue #1 in repo a, created before any PR.
- One PR per repo, each naming the key in exactly one field, with commit
  messages that never name it:

  | Repo | PR | Key is in | Branch | Title | Body |
  | --- | --- | --- | --- | --- | --- |
  | a | #2 | branch name | `otc-1-check-a` | Add check test | Adds one test file. |
  | b | #1 | PR title | `check-b` | OTC-1: add check test | Adds one test file. |
  | c | #1 | PR body | `check-c` | Add check test | Part of OTC-1. |

- Near-miss: branch `otc-12-near-miss` in repo b, no PR. `OTC-12` must not
  match `OTC-1` (no digit may follow the key).

## Results

1. **Search** (`GET /api/tickets/OTC-1/work`, 34 sources, 0 errors): home
   `overdeck-ticket-check-a`; a#2 `matchedBy: [branch]`, b#1 `[title]`,
   c#1 `[body]`. Each was found by exactly one field. No other project
   returned a PR or a branch, and the near-miss branch appeared nowhere
   (`branchesWithoutPr` empty). **Pass.**
2. **Dry run** (`POST /api/issues/OTC-1/members`, `intent: adopt`,
   `dryRun: true`): returned the plan for all three, home first, every
   member `planned`. No membership record or worktree existed afterwards.
   **Pass.**
3. **Adopt** (same request without `dryRun`): all three `adopted` on their
   own branches, worktrees at the home path and under `.members/`, the
   home workspace registered, each PR linked into the merge set, and one
   `members.adopted` journal entry. **Pass.**
4. **Merge a#2** (the home PR first, as the riskiest order):
   `landedCount` 1 of 3 after 60 s. After a further 400 s (more than one
   5-minute out-of-band sweep), the issue was still open, with no close
   event and no `merge.completed`. **Pass.**
5. **Merge b#1**: 2 of 3 after 45 s. After a further 400 s it was still
   open, with no close event and no `merge.completed`. **Pass.**
6. **Merge c#1** (16:00:34 UTC): the merge oracle confirmed "Every member
   PR is merged (3 of 3)". The journal got exactly one `merge.completed`
   (`post-merge-lifecycle`, 16:03:13), and the issue got the `merged` and
   `verifying-on-main` labels (16:03:17 and 16:03:24) and stayed open,
   waiting for close-out. **Pass.**
7. **Close-out**: **Blocked: the check found a bug.** By 17:20 UTC, an hour after the
   last merge, the automatic close-out had not closed OTC-1, and the
   deacon log named it nowhere. Two causes:
   - The patrol's `readMerge` (`auto-close-out-deps.ts`) reads the issue
     PR through `resolveIssuePullRequestRef`, which tries only
     `feature/otc-1`, `strike/otc-1` and the review branch. The adopted home
     PR is on `otc-1-check-a`, so it finds no merged PR, backs off for 30
     minutes and retries without a log line.
   - `pan close OTC-1 --force --json` (no `--accept-*`, so a miss changes
     nothing) returned the gate's verdict. Rows 4 to 8 pass or skip; row 4
     saw "Every member PR is merged (3 of 3)". Rows 1 to 3 miss: review and
     tests say "no pull request found on the forge for this issue" (the
     same feature-branch lookup), and verification says "no verification
     artifact in the workspace" (adoption runs none, per PAN-6983). The
     issue stayed open and untouched.

   So the PAN-6983 promise that "the last merge closes the issue once" does
   not hold. A gathered GitHub ticket stops at verifying-on-main. Which
   evidence close-out should accept for PRs Overdeck did not write or
   review is a product decision, and the operator has been asked.

## Findings

- **The merge train blocks gathering by default here.** This machine has
  the merge train on globally, so every new project joins it unless it sets
  `merge_train: disabled`. The adopt dry run first returned 409, "project
  overdeck-ticket-check-a merges through the merge train, which issues with
  member projects cannot use". That is the documented rule (PAN-6983).
  Setting `merge_train: disabled` on the three test projects let it pass. An
  operator with the merge train on must do the same for every project a
  gathered ticket spans.
- **New members' PR facts can lag by up to 15 minutes.** Right after the
  adopt, members b and c showed PR state `unknown`. Their PR listing had
  been read at registration, before the PRs existed, and an empty listing
  is cached for the idle TTL (`PR_LISTING_IDLE_TTL_HEALTHY_MS`, 15 min). No
  webhook cleared it, because the GitHub App is not installed on the new
  repos. The listing refreshed by itself after about 10 minutes. This is not
  a PAN-6979 bug; the existing cache rule applies to any repo without
  webhooks.
- **Adoption needs the operator's credential.** Only the operator or a
  conversation bound to the home project may adopt. This check sent the
  session's own CLI credential (the internal token, which every
  non-isolated `pan` call sends), under the operator's approval for this
  run.

## UI evidence

The deployed dashboard does not have this branch's UI yet. So the captured
live payloads (search, members at 2 of 3 and 3 of 3, the registry row and
the workspace detail) were replayed with `page.route` into the branch's
build on an isolated dashboard. The screenshots were reviewed by eye, in
light and dark, at 1440 and 390 px. They were not committed.

- 2 of 3: the meter shows two of three segments; the left column row reads
  "3 repos · 2 of 3 merged"; the repository table shows a and b Merged
  and c Not merged; each row reads "Gathered from an existing PR · branch
  kept as is".
- The gather panel lists the three PRs with "Matched on branch name", "PR
  title" and "PR body", each checked, disabled and marked "already in this
  workspace". The near-miss branch is absent.
- 3 of 3: "All 3 PRs merged.", the add actions hide, and the row moves
  under Finished with "All workspaces · 0 active".
- The deployed server predates this branch, so its responses lack the
  members' `review`, `mergeable` and `adopted` fields and the registry
  row's `memberProjects` and counts. The replay added `adopted: true`
  (true for all three, from the adopt response), `memberProjects` and the
  counts. Review therefore reads "Review unknown". In the isolated build
  the issue store is empty, so the title falls back to the key.
- The existing spec `tests/ticket-workspace.spec.ts` passed again (6
  tests) on the same build, after the merge-panel change.

## Cleanup

CLEANUP_RESULT

The three GitHub repositories were kept for the operator:

- https://github.com/eltmon/overdeck-ticket-check-a (issue #1, PR #2 merged)
- https://github.com/eltmon/overdeck-ticket-check-b (PR #1 merged; branch
  `otc-12-near-miss`)
- https://github.com/eltmon/overdeck-ticket-check-c (PR #1 merged)

Follow-up: a ticket can hold only one PR per project
([#7118](https://github.com/eltmon/overdeck/issues/7118)).
