# Merge Workflow

Overdeck's merge workflow is a two-actor pipeline: the **dashboard server**
and **GitHub** (or the configured forge). Agents participate in
implementation, review, and test. The dashboard owns the merge decision and
deterministic rebase; a work agent joins only when a rebase needs conflict
resolution. Nothing here is a stored pipeline status — merge readiness is
computed live from the PR, its checks, and the forge's own mergeability
verdict, every time it's asked.

> **Scope.** This describes the **per-issue** merge — one feature, one click.
> With the merge train on, normal-priority work merges in **batches** instead
> (see "Merge train on or off" below), and a project that holds for UAT
> merges by **promoting a UAT batch** (several tested features at once). The
> per-issue flow below remains the escape hatch (the "Merge one feature to
> main…" control) and the path for high-priority work and for every PR while
> the train is off. Outside the batch window (a hold project, GitLab,
> polyrepo), a batch assembles only when **two or more** features are ready
> (PAN-3965): a one-member batch is
> byte-identical to the PR branch and its CI run a duplicate, so a single
> ready feature merges directly through this flow (Merge button /
> `gh pr merge`). The Merge train page says so: "1 feature ready — merges
> directly; batches assemble when 2+ are ready". A ready feature held for
> UAT (its issue's `hold-for-uat` label; else the project's
> `auto_merge_default: hold`; else, with no project default, the global
> `flywheel.require_uat_before_merge` on — the default) still gets a batch
> when it is the only one: that batch is the UAT stack the operator tests on.
> An `auto-merge` label releases the feature in a held project.
>
> **Each ready feature has one merge path (PAN-4970).** When the per-PR
> auto-merge train is active for the project (a GitHub single-repo project,
> or a polyrepo project with `auto_merge_polyrepo: true`,
> `OVERDECK_DISABLE_AUTO_MERGE` unset) and the feature's merge route is
> per-PR (see below), or it already has a `pending`/`merging` auto-merge row
> (and is not held), the per-PR path merges it and no batch includes it. Held
> features, normal-priority features while the merge train is on, Deft
> human-merge features, a cancelled auto-merge of the open PR (PAN-7352: a
> cancel holds its own PR, never a later one), an auto-merge that failed at
> the current PR head, single-repo GitLab projects (PAN-6075), polyrepo
> projects without `auto_merge_polyrepo: true`, and every feature while the
> kill switch is set stay on the batch path.

### Merge train on or off (PAN-4753)

The **Merge train** switch on the Flywheel page header (next to Auto-pickup
and Require UAT) writes `merge_train.enabled` through
`POST /api/merge-train/config`. It is the master switch: a project's
`merge_train: disabled` in `projects.yaml` turns the train off for that
project only, and `enabled` cannot turn it on while the switch is off.

A new installation starts with the switch on (PAN-8474): the first start of
the dashboard stores `true` (`src/lib/overdeck/merge-train-default.ts`). An
installation from before that keeps its value, and "never set" stays off. A
project without CI on `uat/**` still merges one pull request at a time, after
at most 10 minutes of waiting (see "Batching needs batch CI" below).

- **Off:** every approved feature merges on its own as soon as it is green,
  through the per-PR auto-merge path and its 5-minute window to cancel, which
  starts at the approval (see "The window to cancel" below). No project
  batches, and the merge-train roll does not run. Off no longer stops
  automatic merging; `OVERDECK_DISABLE_AUTO_MERGE=1` is the switch that stops
  every automatic merge, per-PR and batch.
- **On:** normal-priority ready features wait for a batch. The merge route
  rule is `mergeRouteFor` (`src/lib/cloister/merge-route.ts`); first match
  wins:
  1. **Held for UAT** (its `hold-for-uat` label, else the project's
     `auto_merge_default: hold`, else global Require UAT): batch, and the
     operator tests and promotes it. Priority never bypasses a hold. In an
     auto project a held feature gets its own UAT batch and never delays the
     unheld ones (see "Two lanes" below).
  2. **High priority:** merges at once, on its own, through the per-PR path,
     keeping the 5-minute cancel window. High priority is a strike branch
     (`strike/<id>`), or an issue labeled `critical`, `blocks-main`, `P0` or
     `urgent`, or labeled both `substrate-improvement` and `bug`. A
     `substrate-improvement` issue that is not a `bug` batches. Strike PRs
     never batch; see "Strike PRs" below.
  3. **Dropped from a batch** (below): per-PR.
  4. **Everything else:** batch.

**The batch window.** In an auto GitHub monorepo project with the train on,
the UAT reconciler waits until `merge_train.batch_size` (default 3) features
are ready, or the oldest has waited `merge_train.batch_wait_minutes` (default
30), and then assembles a batch of at most `batch_size` features. A lone
feature at the timeout makes a one-member batch, so nothing waits forever.
Assembly merges each member with `git merge --no-ff`, so the batch head is
always a new commit and its `uat/**` push always triggers CI, even when a
feature already contains the base (PAN-5269).
"Ready since" is the newest check-run completion on the PR head (a new push
resets it). A batch, once assembled, keeps its members; features that become
ready later wait for the next batch. Both keys are in **Settings → Merge
Train**.

**Two lanes.** In a project where the window applies, the reconciler splits
the ready set. Features the train may merge with no click go to the
**window lane**: its batches are named `uat/<prefix>-train-<codename>-<MMDD>`
and merge on the window. Features only a human may merge go to the **UAT
lane**: held for UAT by their own `hold-for-uat` label, a Deft
`requireHumanMerge` hold, a cancelled auto-merge of the open PR, or an
auto-merge that failed at the PR's current head (`needsHumanMerge` in
`src/dashboard/server/services/merge-train-batching.ts`). UAT-lane batches
keep the plain `uat/<prefix>-<codename>-<MMDD>` names and today's semantics,
so the operator tests and promotes them. Each lane sees only its own
generations, so assembling, superseding or trimming one never touches the
other, and one held feature never delays the others. A hold project (every
feature held) has only the UAT lane.

**Combined CI and the merge.** The `CI` workflow runs on every push to a
`uat/**` branch, so each batch gets its own run. Each 60-second tick, the
auto-promote tick (`src/dashboard/server/services/batch-auto-promote.ts`)
reads the `CI` workflow run for the newest `ready` window-lane batch's head
commit. It
needs positive evidence: the newest run is completed with conclusion
`success` (CodeRabbit is not part of that run, and the non-blocking flake lane
cannot fail it). A run in progress means wait. Then it promotes the batch
through the same door as the operator's **Merge batch** click, which re-checks every member's PR and refuses
the merge when `main` moved under a member's files (if `main` moved without
touching them, it merges, so the merged tree can differ slightly from the one
CI tested). One tick runs at a time. A UAT-lane batch is never
promoted automatically, and neither is a window batch with a member that only
a human may merge (it became held, its auto-merge was cancelled, or Deft
requires a human merge since it was assembled).

**Batching needs batch CI, and never waits forever.** The window needs a
GitHub Actions workflow named `CI` that runs on pushes to `uat/**` branches.
If no `CI` run appears for a ready window batch within 10 minutes (or its run
was cancelled and nothing replaced it), the tick dissolves the batch: each
member moves to the held-out list with a `no combined CI run …` (or
`combined CI run cancelled …`) reason and merges one at a time through the
per-PR path. A missing run also marks the project as having no batch CI for
24 hours: its PRs merge one at a time, as with the train off, and the
activity feed shows one notice saying batching needs a `uat/**` CI trigger.
After 24 hours the next window batch tries again. The exception is a batch
head that is a member's own commit (an assembly that fast-forwarded): its
members get a `batch head is a member commit …` reason and merge one at a
time, but the project keeps batching and no notice is sent.

**The roll leaves waiting features alone.** With the train on, the
merge-train roll after a merge skips features that wait for the batch window
(`issueWaitsForBatch` in `src/lib/cloister/auto-merge-eligibility.ts`): the
batch is assembled on current `main` anyway, and a rebase would re-run their
CI, restart their wait clock and void a live batch that holds them.
High-priority, dropped and held features are still rebased.

**A failing member never blocks the rest.** When the batch CI fails, the tick
drops the member merged last onto the branch (highest merge order), marks the
batch `invalidated`, and moves the dropped member to the batch's held-out list
with the reason `combined CI failed on <batch> (<checks>); <ID> merges on its
own`. That member then takes the per-PR path. The others return to the batch
window with their wait clocks unchanged, so they re-assemble without it as
soon as the window allows (at once, when the oldest has already waited
`batch_wait_minutes`).

### Strike PRs: expedited review and auto-merge (PAN-4753)

A strike PR (branch `strike/<id>`, workspace `workspaces/feature-<id>-strike`,
PAN-3973) skips planning and is authored as the operator, who cannot approve
it on GitHub. Three pieces let it merge without a hand-written approval:

1. **Expedited review.** On each 60-second UAT-train tick,
   `runStrikeReviewTick` (`src/dashboard/server/services/strike-review.ts`)
   lists the open strike PRs of every single-repo GitHub project (a polyrepo
   project is skipped: strikes are single-repo, PAN-5791) and starts one
   quick-mode review (a single reviewer, no convoy) for each PR that is not a
   draft, has green checks, does not conflict with its base and has no review
   at its current head. It starts at most two reviews per tick, oldest PR
   first. "Once per head" is the strike workspace's pipeline journal: a
   `review.requested` entry with `data.headSha`, written once the dispatch
   succeeds. A request with no verdict after 30 minutes is asked again when
   no reviewer for that head is alive, and a failed dispatch
   (`review.dispatch-failed`) waits 10 minutes before the next try. A live
   reviewer left from an older head never holds a new head's review. The
   reviewer reads the strike workspace, so the workspace HEAD must equal the
   PR head before a review starts. An issue that also has a feature workspace
   is reviewed as a feature, so its strike PR is not auto-reviewed and stays
   operator-merged. The merge-train flag does not
   gate it (it decides batching only); `OVERDECK_DISABLE_AUTO_MERGE=1` stops
   it. GitLab projects are skipped. `pan review request <id>` and
   `POST /api/review/:issueId/request` start the same review for a
   strike-only issue (`?force=true` reviews the same head again).
2. **The verdict.** The reviewer records it with
   `pan admin specialists done review <id>` as usual. For an issue with only
   a strike workspace, the command reads `strike/<id>`
   (`resolveReviewTarget`, `src/lib/cloister/review-target.ts`) and journals
   the reviewed head (`headSha`) and the reviewer's notes (`summary`). The
   verdict is pinned to the reviewed commit; when the PR moved past it, the
   verdict is refused and the new head gets its own review. An
   APPROVED verdict is a GitHub APPROVE by the App bot, or a trusted
   `sha=` verdict marker when the forge refuses the review, so the merge gate
   sees a head approval. A CHANGES_REQUESTED verdict stops the strike: no
   rework is delivered, and the next push gets a new review.
3. **Auto-merge.** The scheduler lists `strike/<id>` PRs as candidates next
   to `feature/<id>` PRs, walks strikes first, and gates each strike on its
   own branch. A strike branch is high priority, so it is scheduled per-PR
   even with the train on, as `pending_auto_merges.kind = 'strike'`. It keeps
   the 5-minute cancel window (D4). The executor takes due strike rows before
   due feature rows and merges them through `buildStrikeMergeRequest` with
   `expectedHeadSha`, so the merge is pinned to the approved head and still
   needs that head approval. When the branch is behind `main`, only the
   server rebases it; if that fails, the row fails and the operator updates
   the branch (`pan sync-main <id>`) or merges it by hand.

**The closing check wants that review, or a person's Merge click (PAN-8472).**
Row 1 of the Definition of Done misses a strike without an approval, also when
the ticket is closed already, because the strike's own pull request closes it.
It skips instead, with `was merged by a person without a review`, when a person
merged it with the strike Merge button: their click was the decision. That is
also how a strike held for UAT is released without a review. The server records
the click in `overdeck.db` (`strike_person_merges`,
`cloister/strike-person-merges.ts`), which the striking agent cannot write. A
person is a caller with the dashboard's browser session or a paired device or
phone; an agent calls with the internal token or a token of its own. A merge on
GitHub's own page, and one by an agent or an automatic step, is not recorded. Row 2 judges the
checks of a strike's pull request like those of any other. A strike that landed
without a pull request misses row 1 and skips row 2, which has no checks to
read; row 6 reads the checks of main. The operator can still close it with
`pan close <id> --accept-review`.

A strike held for UAT (its label, the project default, or global Require UAT)
is never scheduled: it waits for the operator's strike Merge button,
`POST /api/merge-train/strikes/:issueId/merge` (PAN-4750). That
operator-started strike merge is the only merge that skips the head-approval
rule; every automatic merge, strike or feature, still needs it.

### Merging from the merge train card (PAN-4598, PAN-4753)

The merge train card (`MergeTrain`, `src/dashboard/frontend/src/components/merge-train/train/`)
is the merge control. It renders on the Flywheel rail and in Work, Merge
(all projects) and on each project's Home (one project), from
`GET /api/merge-train/board`. The model behind it is in
[MERGE-TRAIN.md](MERGE-TRAIN.md).

1. **A batch exists.** The card shows it at the top. Click **Start & open**
   (or **Open UAT** when its stack runs) to test the batch, work through its
   "What to UAT" checklist, then click **Merge batch (N) to main** and confirm
   inline. That lands exactly the tree you tested. After the merge, the card
   shows the merged batch at the top with its merge SHA, and the rebuilds that
   merge voided fold into one line under it. Older voided batches are grouped
   into one row per identical run, or sit behind **show** when all their
   features merged later.

   When the batch needs UAT (a hold project, or any member set to Hold) and
   its UAT stack is not running, the merge is refused with `stack-unhealthy`
   (409). **Merge anyway…** re-posts with a required reason, which each
   member's pipeline journal records (#3176; "Promote stack-health gate" in
   [MERGE-TRAIN.md](MERGE-TRAIN.md)).

   The checklist is each member's xBRIEF acceptance criteria. Because a
   member's spec is committed on its feature branch and reaches `main` only
   when its PR merges, the lookup tries the batch worktree first (every
   member merged in), then the member's own feature workspace, then the
   project root, so an already-merged member still resolves there (PAN-4799).
   A member with no spec anywhere shows "Plan not found: no acceptance
   criteria."
2. **Merge one feature.** A **Ready** or **Waiting for batch** row has its own
   **Merge** button. A member of a live batch has **Merge alone…** on its chip,
   whose confirmation names the batch it voids. Both post
   `/api/merge-train/merge-next` with `{ n: 1, project, issueId }`, so the
   merge gate re-checks that one feature and the issue closes out through the
   normal post-merge flow. An `issueId` outside the project's ready set gets
   a 409.
3. **Rebuild and Retry batch assembly.** **Rebuild** on a ready batch, and
   **Retry batch assembly** on the card when the newest batch failed and no
   testable batch exists, are a forced `/api/merge-train/assemble` for that
   project. Both confirm first.

The Merge and Merge alone buttons show only while the train is on for the
project: `/api/merge-train/merge-next` refuses with 409 while it is off. The
issue page's Merge button (`POST /api/issues/:issueId/merge`) still works then.

A promote of a batch that is not `ready` (PAN-4970; since PAN-5966 a
`superseded` batch is refused too) returns 409 `wrong-status` before any forge
read; the card shows the refusal reason and disappears.

**Failed assemblies stop blocking after six hours.** After three consecutive
failed assemblies, the reconciler stops and logs `BLOCKED` instead of burning
a worktree on every retry (PAN-3963). Only failures from the last
`FAILED_STREAK_WINDOW_MS` (6 hours) count toward that streak. Before
PAN-4598 the streak had no age bound: three failures on 2026-09-20 (caused by
the `issues` foreign key that the same PAN-3963 fix dropped) blocked every
batch for every later tick, because no newer row could ever form to break the
streak. A fixed cause now heals itself within the window, and **Retry batch
assembly** bypasses the cutoff at once.

**Grant labels are operator-only.** `released`, `auto-merge`, `hold-for-uat`
and `vetoed` carry operator decisions. The agent `gh` shim refuses to add or
remove them (`gh issue|pr edit|create` label flags, label renames and `gh api`
REST or GraphQL label writes) for every agent pane and the Flywheel conversation
(PAN-4343, PAN-5325, PAN-6861); operator conversations and the dashboard pass. It
is a PATH shim, so an absolute `/usr/bin/gh` bypasses it; the routes it cannot
close are in [AGENT-ISOLATION.md](AGENT-ISOLATION.md#what-the-gh-shim-refuses-and-what-it-cannot-pan-6861).

## Flow

1. **Work agent calls `pan done`** on a clean tree. The work-agent role
   prompt refuses `pan done` from a dirty worktree. `pan done` runs quality
   gates (typecheck and lint on the host; the test suite runs once, on CI, for
   a `verification.tests: ci` project — see
   [PIPELINE-GATES.md](PIPELINE-GATES.md#one-full-suite-run-per-push-on-ci-pan-3965)),
   merges the target branch in and pushes, opens or updates the PR
   and marks it ready, moves the tracker to In Review, and finally POSTs
   `/api/review/<id>/request` — the same request `pan review request` makes,
   through the same helper
   ([`src/cli/commands/request-review.ts`](../src/cli/commands/request-review.ts)).
   That request is what starts verification and, when it passes, the review
   convoy. A dashboard that cannot be reached prints
   `Review not started (dashboard unreachable): run pan review request <id>`
   and `pan done` still exits 0 — the PR and the tracker are already updated,
   so re-running `pan done` is never the fix.
   The merge runs in a private tree (PAN-6855), and the workspace then moves to
   the result; on a conflict the workspace stays as it was. It is a merge and not
   a rebase, so a plain push (`pan task push`) of the branch still works when
   `pan done` stops before its own push (PAN-7390). Only the commit the update
   returned is pushed; a commit made in the workspace meanwhile is refused.
   When the merge conflicts only in `.pan/` files, `pan done` resolves them
   itself: the feature branch's edit or deletion wins, except under
   `.pan/orders/`, `.pan/notes/`, `.pan/backlog/`, `.pan/flywheel/`,
   `.pan/skill-overrides/` and `.pan/parked.md`, which are committed on the
   target branch and keep its copy (PAN-6007). `pan sync-main` differs: it
   takes the target's copy of `.pan/specs/` and `.pan/continues/`.
2. **A PR opened or readied by hand gets the same pipeline.** The GitHub
   webhook handler starts it on `opened` and `ready_for_review` when the PR is
   not a draft, the repository is tracked and the head branch maps to an issue
   ([`src/lib/webhook-handlers.ts`](../src/lib/webhook-handlers.ts)). It reaches
   the dashboard's starter through the registry in
   [`src/lib/cloister/request-review-pipeline.ts`](../src/lib/cloister/request-review-pipeline.ts),
   never by importing a route, and `requestReviewPipeline.isInFlight` coalesces
   it with the request `pan done` just made. An event brings no new commit, so
   it starts nothing for a commit that is being reviewed, or whose verdict the
   PR carries ([`covered-commit.ts`](../src/lib/cloister/covered-commit.ts),
   PAN-7593): a PR that becomes a draft and ready again is not reviewed twice. A
   review that ended without a recorded verdict does not count, and whoever asks
   for a review gets one. The webhook path logs and returns
   on every failure — it never throws. When the issue has no pipeline
   workspace (the PR was pushed from a handoff worktree), the webhook adopts
   the PR branch into one through
   [`src/lib/cloister/pr-adoption-review.ts`](../src/lib/cloister/pr-adoption-review.ts)
   and then starts the pipeline. Verification skips the plan checklist for an
   adopted PR with no xBRIEF (PAN-4786); every other check still runs. All
   pipeline feedback for an adopted PR goes to the live handoff conversation
   linked to the issue when the issue has no work-agent state
   (`resolveIssueFeedbackTarget`, PAN-5271). When
   adoption is refused (the branch is
   checked out in another worktree, the head moved, or the local branch
   diverged), the issue shows "Review never started" under Needs you with the
   exact fix. See
   [A PR opened outside a pipeline workspace](PIPELINE-GATES.md#a-pr-opened-outside-a-pipeline-workspace-pan-4605).
3. **Review and test.** The four reviewer roles (correctness, security,
   performance, requirements) post PR reviews — approve or request changes.
   Verification (typecheck, lint, tests) runs as check runs on the PR.
   "Ready" is derived, not stored: approved on the head, checks green, forge
   reports `mergeable: true`. Approval for a merge is bound to the exact head
   commit (#3983): a trusted reviewer's standing GitHub review approving that
   commit, or a trusted verdict marker whose `sha=` names it; a marker without
   `sha=`, one for an older head, or a review from an account the marker rule
   does not trust, never approves a merge. A GitLab MR needs a named approver
   in `approved_by`. Two more conditions come from the forge too
   (`cloister/merge-gate.ts`, see
   [PIPELINE-GATES.md](PIPELINE-GATES.md#the-merge-gate-4016-4021-4036)): in a
   `verification.tests: ci` project the CI `test` job must have concluded
   `SUCCESS` on the PR head (a missing or skipped test job blocks), and a
   failed browser UAT at the PR head blocks when UAT is required for the
   issue (its `hold-for-uat` / `auto-merge` label, else the project's
   `auto_merge_default`, else the global `require_uat_before_merge`). A
   passing UAT, at that head or a newer one, restores readiness. Verdict
   markers in PR comments (review approval, UAT pass or fail) count only
   from the repository's owners, members and collaborators, or from
   Overdeck's own posting identity; anyone else's are ignored. When a read
   of that identity fails (the comment author's account type, the `gh`
   user, or the GitHub App's bot login) and a marker the open PR's verdict
   depends on hinges on it, the PR facts carry an `error` instead of reading
   the marker as untrusted, so the merge gate and the ready set hold on an
   unknown verdict rather than read it as "not approved" (PAN-6710).

   **A cancelled check of an optional workflow does not block** (PAN-8242).
   "Checks green" leaves out a `CANCELLED` or `STALE` check whose workflow run
   holds no CI test job, such as a cancelled Windows trial: GitHub keeps that
   check on the head, and what Overdeck requires is the run with the test job.
   `pan pr wait`, the scheduler's listing and the merge gate share this rule
   (`withoutAbandonedRuns` in `src/lib/ci/checks-rule.ts`). These still block:
   a cancelled job of the run that holds the test job, a check that failed or
   still runs in any workflow, and a cancelled check when the head has no test
   job or the row does not name its run.
4. **Human clicks the dashboard Merge button** (or `gh pr merge`), or the
   auto-merge executor merges a scheduled entry. Both go through
   `triggerMerge`, which re-reads readiness from the merge gate alone and
   refuses with the first failing condition (`Cannot merge: …`); the derived
   issue state refuses only an issue already merged. The board shows the
   button on the derived state, whose `ready` applies the gate's own approval
   rule from the gate's cached answer for the PR head (#4066 review), so the
   CI test job and UAT conditions show up as that refusal. The gate is bound
   to the `feature/<issue>` PR the merge lands, and a merge of any other PR is
   refused. An automatic merge merges only its approved head: directly when
   the PR is clean and still at it, otherwise through a server rebase of
   exactly that commit in a server-owned detached worktree, pinned to the
   result, never through the work agent
   (see [auto-merge](../configuration/auto-merge.mdx)). A git read that fails
   while checking where it may start is retried, never counted against that
   head for good. An automatic polyrepo merge (PAN-6070; only in a project
   that sets `auto_merge_polyrepo: true`) is gated by
   `mergeSetDoorGate` (`src/dashboard/server/services/merge-set-gate.ts`)
   instead of the one-PR gate: every active member must be ready by its forge
   (approval always required) and at its server-recorded reviewed head, and
   the merge-set head `sha1(anchor)` must be the one the row was scheduled at.
   Its outcomes: the merge-set gate refuses, the reviewed heads are gone, or
   the merge-set head changed → `refused` (the row blocks and re-arms when the
   gate passes); members still pending after the readiness check → `deferred`
   (an attempt that pushed nothing checks once; one that pushed a target merge
   waits up to 15 minutes to land it in the same run); a
   required verification gate whose infrastructure is down (a stopped
   container) → `retryable`; anything else (a member blocked by its forge, a
   target-merge conflict, a failed verification, a partial landing) →
   `failed`. A GitHub member the door advanced with a target merge in an
   attempt that then stopped needs a new review: its verdict marker is older
   than the new head. Automatic merges are still refused for branches that
   track `.planning/` files (stripping them pushes a head nobody approved);
   merge those by hand. A manual merge is pinned as well: to the head the gate
   passed, refused if the PR moved off it before a merge that lands the PR as
   it is, or to the commit its own rebase or `.planning/` strip produced
   (see [PIPELINE-GATES](PIPELINE-GATES.md)). Otherwise it:
   - Starts a manual merge only from the reviewed PR head (PAN-5776,
     `manualMergeStart` in
     [`merge-target.ts`](../src/dashboard/server/routes/workspaces/merge-target.ts)).
     The server rebase, the `.planning/` strip and local verification all push
     from or check the workspace, so before any of them the merge fetches the
     PR branch and requires the workspace HEAD, the pushed branch and the head
     the merge gate passed to be the same commit. A workspace ahead of the PR
     head (after `pan sync-main`, which never pushes, or a commit made after
     the review) refuses with 409 and the remedy below, ends the run `failed`,
     and pushes nothing; the work agent is asked about it afterwards (see
     [below](#when-github-refuses-a-merge-pan-7580)). A pushed branch that
     moved after the gate passed, or that cannot be fetched, refuses too.
   - Sets planning notes aside before that check (PAN-8279, `setNotesAside` in
     [`workspace-notes.ts`](../src/dashboard/server/routes/workspaces/workspace-notes.ts)),
     for a manual and an automatic merge. Planning notes are the files under
     `.pan/` that need no review, such as a continue file or a draft:
     everything there except `.pan/skills/`, `.pan/skill-overrides/`,
     `.pan/context/`, symbolic links and submodules (`pathsNeedingReview`).
     When every commit that the workspace has on top of the PR head changes
     only such files, the door moves the workspace branch back to the PR head,
     leaves the files on disk as uncommitted planning files, and merges the
     head of the PR. It pushes none of those commits. Before it returns, and
     before the post-merge clean-up, it commits the notes again: the same
     commits, or one new commit when the door moved the branch. If that fails,
     it logs why and keeps the commits at
     `refs/overdeck/planning-notes/<issue>/<sha>`. Each commit is judged by
     itself, so a code edit and its revert refuse as before, and so do a merge
     of the target, a merge or rebase in progress, and a workspace behind the
     PR. `.overdeck/memory/` files are not notes either: an unpushed fact
     exists only in the workspace.
   - Merges a mergeable GitHub PR directly when its checks are complete, also
     when GitHub calls it `unstable` or `blocked` (PAN-7238). It is not brought
     up to date for that: its checks ran on an older `main`, and `main`'s own
     run is the check of the two together.
   - Otherwise runs `rebaseFeatureBranch(workspacePath, featureBranch, baseBranch,
     issueId, { expectedHead })`
     ([`src/lib/cloister/merge-rebase.ts`](../src/lib/cloister/merge-rebase.ts))
     with the reviewed PR head (a manual merge) or the approved head (an
     automatic one). The server rebases exactly that commit in a private tree
     under `<OVERDECK_HOME>/host-git/private` that no isolated agent can write
     (PAN-6855, [docs/AGENT-ISOLATION.md](AGENT-ISOLATION.md)), moves the
     workspace to the result, and pushes only the result by SHA with a lease on
     that head, so a commit the work agent makes meanwhile is never pushed.
     Without `expectedHead` (the approve route's pre-review rebase) the
     workspace HEAD is rebased the same way and pushed with
     `--force-with-lease`.
   - Escalates real conflicts to the work agent for resolution — the server
     never invents a conflict resolution. A manual merge still hands a failed
     server rebase to the work agent, and then merges what the agent pushes;
     an automatic merge never does. The agent is told to run `pan sync-main
     <issue>`, merge `origin/<target>` and resolve any conflict in the merge
     commit, and push with a plain `git push`; it is never asked to rebase or
     force-push, which the agent git guard refuses (PAN-6383,
     `syncBranchSteps` in
     [`merge-agent-sync-steps.ts`](../src/dashboard/server/routes/workspaces/merge-agent-sync-steps.ts)).
     A merge that `POST /api/specialists/done` reports as failed on a conflict
     sends the work agent a conflict repair, and resumes a stopped one
     ([Conflict repair](PIPELINE-GATES.md#conflict-repair-pan-4384), PAN-8472). Because the merge lands the agent's push,
     a manual merge hands it over only while the workspace is still at
     the reviewed PR head; a workspace that moved off it during the merge
     refuses with the remedy below and engages no agent. The agent's push
     must then be the reviewed head rebased and nothing more (PAN-5780,
     `agentPushRefusal` in
     [`merge-agent-push.ts`](../src/dashboard/server/routes/workspaces/merge-agent-push.ts)).
     Its non-merge commits that are not on the target branch must match the
     reviewed head's one for one, in topological order (the order a rebase
     replays them, so a foreman branch that merged its workers' branches
     still matches) and with the same subjects; a
     commit whose `git patch-id --stable` changed may touch only the files
     its reviewed commit touched. Every file the push changes must be one the
     reviewed change touched, which also covers a merge commit (`pan
     sync-main` merges instead of rebasing). A file may differ from the
     reviewed head only if the target branch changed it. Paths are compared
     exactly as git stores them. An extra, missing, squashed, reworded or
     emptied commit, a file the review never saw, or an edit to a file the
     target branch left alone refuses: the run ends `failed`, nothing is
     stamped or merged, and the push needs a new review. A different edit
     inside a file both the review and the target branch changed still
     passes, because that is where a conflict resolution lives. Two
     refusals are accepted although the push may be a faithful rebase: the
     target branch renamed a file the review changed (the rebased commit
     then changes the new path, which the review never saw), and a reviewed
     commit that the rebase drops because the target branch already has it
     (one commit fewer). Both need a new review of the rebased branch.
   - Reads the working tree before a manual merge's rebase pushes anything,
     and before the `.planning/` strip commits (PAN-5780). A dirty tree
     refuses with 409 by the rule below, before any head is pushed that
     would need a new review. The strip commit takes the whole index, so it
     also refuses when anything is staged, Overdeck's own files included.
     `git rm --cached` leaves the stripped files in the tree, untracked, so
     the dirty-tree check at the start of local verification ignores
     `.planning/`, which never merges.
   - Runs post-rebase verification (`merge-verify`) on the commit it will
     merge, unless CI is already green on that exact commit. The merge goes
     on only when the outcome is `passed` (PAN-5771). `failed` blocks the
     merge and comments on the PR. Any other outcome, such as a worker that
     died or timed out (`error`), the verification circuit breaker
     (`skipped`), or a value the server does not know, verified nothing. In
     that case the merge stops with `Merge verification could not run:
     <reason>` (HTTP 503). It writes no `overdeck/review` or `overdeck/test`
     success status and runs no squash-merge. For an automatic merge, an
     `error` is retryable: the merge run shows `queued` with the reason, and
     the auto-merge executor retries it `FAILED_MERGE_MAX_RETRIES` (3) times.
     At that limit it blocks the row and announces it once. However the row
     ends before a merge (the retry limit, a moved head, a gate or
     eligibility block, a Deft hold, a closed issue, a refusal, or an
     operator cancel), the executor's end-of-tick sweep
     (`settleEndedRuns` calling `endQueuedMergeRun`) ends the `queued` run.
     A blocked or failed row ends it `failed`, with one `merge.failed`
     journal entry and its push. A cancel, which is the operator's choice
     and not a failure, clears it.
     Nothing retries a manual merge (the Merge button, merge-train
     merge-next, queue advance), so its `error` ends `failed` at once. A
     `skipped` or unknown outcome would repeat on retry, so it always fails
     at once. The executor's retry count belongs to one PR head: a new head
     starts from zero, and a merge clears it. One `skipped` is not a stop:
     when the PR merged while verification ran, `skipMergedVerification`
     sets `merged: true` on the result, and the merge finishes as merged and
     runs the post-merge handoff.
   - Checks CI on, verifies, stamps and merges one commit, the merge's target
     SHA (PAN-5773, [`merge-target.ts`](../src/dashboard/server/routes/workspaces/merge-target.ts)).
     For a manual merge the target is the workspace HEAD, because local
     verification runs in the workspace. A workspace HEAD that is not the PR
     head (on the clean-direct path), or not the commit the rebase or
     `.planning/` strip left on the PR, refuses with 409 before anything is
     verified. The workspace is then ahead of the PR head by more than planning
     notes, which the door sets aside (PAN-8279), or behind it (after
     `pan sync-main`, which never pushes, it is ahead): push the workspace,
     which needs a new review, or reset it to the PR head, then retry. For an
     automatic merge the target is the approved head, or the server's rebase
     of it. When local verification runs (CI is not already green on the
     target), the workspace HEAD must be the target before it starts and
     still be it when it passes, for both kinds of merge; a workspace that
     is not at the target at the start refuses with the same remedy. The
     working tree must also be clean when local verification starts
     (PAN-5776, `dirtyTreeRefusal`): a tracked change or an untracked file git
     does not ignore could make the gates pass on code the merge never lands,
     so the merge refuses with 409, names the files, and ends the run
     `failed`. Overdeck's own files (`.pan/`, `.overdeck/` and the other
     paths `isOverdeckOwnedOnlyStatus` accepts), which server writers leave
     uncommitted, do not count. When CI is already green on the target no
     local verification runs and the tree is not read. Before it writes
     the `overdeck/review` and `overdeck/test` success statuses, the merge
     re-reads the live PR head. If the head is not the target, it refuses
     with 409 `PR head moved since verification; retry the merge`. It writes
     no status, runs no squash-merge, and ends the run `failed`. For an
     automatic merge this is not retried; the executor re-arms at the new
     head under its approval rules. When the live head cannot be read, the
     merge writes no status and still merges, pinned to the target. A
     polyrepo merge first reads the head of each repo that the newest
     review approval recorded. The record is the dashboard server's
     (PAN-5786, `review_run_records` in `overdeck.db`, read through
     `reviewedHeadsForMerge` in
     [`reviewed-heads-record.ts`](../src/lib/cloister/reviewed-heads-record.ts)),
     never the workspace journal, which the work agent can write. The merge
     gate judges one PR head, so for every other repo this record is the only
     tie between what was reviewed and what merges. The newest review run the
     server dispatched decides: its newest verdict must be an approval whose
     heads the server proved. No run on record, no verdict since the run was
     dispatched, a rejection, or an unproven approval refuses with 409 and
     asks for a new review (`pan review request <id>`); nothing falls back to
     the pushed branch. An approval made before PAN-5786 counts only if the
     one-time boot import carried it (see "Polyrepo reviewed heads" in
     [REVIEW-AGENT-ARCHITECTURE.md](REVIEW-AGENT-ARCHITECTURE.md)). UAT batch
     promote reads the same record ([MERGE-TRAIN.md](MERGE-TRAIN.md)). Then every repo's freshly
     fetched pushed branch must be its recorded reviewed head, or that head
     followed only by clean merges of the target branch (PAN-5815) and
     review-free bookkeeping commits (PAN-5814) (`polyrepoMergeStart` per repo). The
     workspace HEAD must be the pushed branch, the reviewed head, or an
     accepted commit between them; or it may be ahead of the pushed branch by
     accepted commits. When one of these is a clean merge of the target, such
     as `pan sync-main`'s, which it never pushes, the door starts from the
     workspace HEAD and pushes it as a plain fast-forward. When they are
     planning notes only (PAN-8279), the door pushes none of them, because a
     push starts the repo's pipeline again: it sets them aside as for a single
     repository, merges the pushed head, and commits them again before the
     clean-up. The automatic gate judges such a repo by its pushed head. The
     clean-up of an issue that spans registered projects does not count these
     commits as lost work (`member-teardown.ts`). A workspace and
     pushed branch that each hold commits the other lacks refuse. Any other
     local commit, or a code commit pushed after the approval, was never
     reviewed. A mismatch refuses with the polyrepo remedy (pushed commits
     need a new review: push them and re-request review, or reset the repo
     to its reviewed head), ends the run `failed` and pushes nothing. When it
     is the workspace that is not at the reviewed head, the agent is asked
     about it afterwards (see [below](#when-github-refuses-a-merge-pan-7580)).

     The door then brings every repo that is behind its target up to date
     itself, and never asks the work agent to rebase
     ([`polyrepo-member-update.ts`](../src/dashboard/server/routes/workspaces/polyrepo-member-update.ts)).
     The agent's git guard, each repo's pre-rebase hook and the agent's role
     rules all refuse a rebase, so the old request (rebase, force-push, a
     30-minute wait) could only end in a timeout (MIN-1147, MIN-1163,
     MIN-1145, MIN-1199). For each repo the door checks the working tree is
     clean, then builds a merge of `origin/<target>` into the pushed head with
     `git merge-tree --write-tree` and `git commit-tree`. That changes no ref
     and no file, and runs no commit hook. Every repo is planned before any is
     pushed. If merging the target conflicts in any repo, no repo is changed:
     the run fails with 409 and the work agent is told to merge the target
     with `pan sync-main`, resolve, push (sync-main does not push) and
     re-request review, because a conflict resolution needs a review.
     Otherwise each merge commit is pushed by SHA as a plain push, which git
     refuses unless it fast-forwards the branch, and only then is the
     workspace moved to it with `git reset --keep`. There is no rebase and no
     force push. The push runs the repo's own pre-push hook, so it may take up
     to `DOOR_PUSH_TIMEOUT_MS` (6 minutes; MYN's beads hook allows itself
     300 s). The gates run after the push, because they run in the workspace,
     which must equal the pushed branch. A gate failure leaves the branch at
     the door's merge, which the next merge's start check accepts.

     What the door may merge is one rule, `doorMergeChainRefusal`: the
     reviewed head, followed only by, in any order, two-parent merges whose
     first parent is the commit below, whose second parent is on the freshly
     fetched `origin/<target>`, and whose tree is exactly the clean merge of
     the two (`git merge-tree`), and (PAN-5814) one-parent commits whose own
     change touches only review-free bookkeeping paths
     (`pathsNeedingReview` in `bookkeeping-paths.ts`): `.pan/**` except
     `.pan/skills/**`, `.pan/skill-overrides/**` and `.pan/context/**`, such as
     a continue-file commit. Those three and `.overdeck/memory/**` need a
     review, because they shape what agents load or are told; they match
     case-insensitively and by the bare folder name too. Any symbolic link
     needs a review, whatever its path. Each commit is judged on its own change, read with file
     modes, without rename detection and with every submodule shown
     (`--ignore-submodules=none`), never on the net diff. So a code edit and
     its revert, a commit that mixes bookkeeping and code, a code file moved
     under `.pan/`, any submodule pointer change, and a commit that shows no
     change all refuse. The door's git runs with `GIT_NO_REPLACE_OBJECTS=1`
     and `GIT_GRAFT_FILE=/dev/null`, so replace refs and grafts in the
     workspace cannot change what it reads. A rebase, a merge that
     changes anything beyond the clean merge (a hand conflict resolution
     included), or a merge of another branch refuses too. Each retry after
     the target moved again adds one merge, up to eight; bookkeeping commits
     are capped at 32. A check that git could not run says
     so and asks for a retry, not a review. The start check runs this rule,
     so a retry after a dashboard restart starts from the door's earlier push
     instead of needing a new review. The door runs it again on the head each
     repo merges, read after the last push. The UAT batch path still pins
     members to their exact reviewed heads, so it leaves out a repo the door
     updated, or one with a bookkeeping commit on top, until a new review
     records its new head.

     So that sync-main cannot silently turn a reviewed repo into one that
     needs a new review, its pre-sync commit (`autoCommitWorkspaceChangesBeforeSync`)
     in a reviewed polyrepo repo takes only review-free bookkeeping
     (PAN-5814, `pre-sync-bookkeeping.ts`). In every repo it stages
     everything except nested repositories (PAN-6747), so a moved submodule
     pointer is no longer picked up; the agent commits it. It then judges
     what is staged by the door's rule, every submodule shown; if anything
     needs a review it unstages everything and refuses. The agent commits
     those changes itself (they need a new review) or discards them. A
     polyrepo workspace counts as reviewed unless the server's review record
     shows no review run, or a newest run whose verdict asked for changes; a
     record that cannot be read, or an unfinished legacy approval import,
     counts as reviewed. HEAD is read without replacement refs, and a
     failure after staging unstages everything. Single-repo issues record
     no reviewed heads, so their pre-sync commit is unchanged. The merge
     checks every repo's workspace HEAD against its freshly
     fetched pushed branch before any gate runs (a failed fetch refuses with
     its own `could not read <repo>'s pushed branch` error), requires each
     repo's working tree to be clean by the same rule, checks again after the
     gates that no workspace HEAD moved, and pins each repo's merge to that
     head; one mismatch merges no repo. `/forge-merge` pins its merge
     to the head the repository merge guards checked when it lands that PR.
   - Calls `gh pr merge --squash` once the branch is clean and verified,
     pinned to the target SHA (`--match-head-commit`, or `--sha` on
     GitLab), then runs the post-merge handoff (below).
   - A GitLab merge lands now or fails now; it never arms a deferred merge
     (PAN-5826). `glab mr merge` defaults to `--auto-merge=true`, which on
     an MR with a running pipeline asks GitLab to merge when the pipeline
     succeeds and exits 0 unmerged. So the GitLab adapter
     ([`forge-gitlab-merge.ts`](../src/lib/forge-gitlab-merge.ts)) first
     waits, up to 15 minutes, until the MR shows the pinned head, a green
     pipeline for that head (or none, for a repo without CI) and a
     `detailed_merge_status` of `mergeable` (read through
     `cloister/gitlab-merge-status.ts`). A failed pipeline, a conflict or
     another GitLab blocker fails at once. It then runs `glab mr merge
     --auto-merge=false --yes` and reads the MR back: only `merged` counts.
     An armed auto-merge found on the way is cancelled
     (`cancel_merge_when_pipeline_succeeds`) before the error is reported.
     When GitLab refuses a call for its rate limit, the merge waits for the
     limit to end and reads the MR again before it goes on (PAN-5824, "GitLab
     rate limit" in [PIPELINE-GATES.md](PIPELINE-GATES.md)).
     A manual polyrepo merge waits, with the same bound, until every member can
     merge now before it merges any member; an automatic one that pushed no
     target merge checks once and defers when a member is still pending, so it
     does not hold the auto-merge executor's tick, while one that pushed a
     target merge waits the same bound so it lands that merge in the same run
     (PAN-6070)
     ([`polyrepo-merge-readiness.ts`](../src/dashboard/server/routes/workspaces/polyrepo-merge-readiness.ts)),
     so a pipeline that fails or still runs refuses the run with no repo
     merged. A GitHub member is read through the GitHub App (merged,
     closed, draft, failing checks, head moved, still computing); one the
     App does not cover merges through `gh`, which fails rather than arms,
     and is not read ahead. When a member still fails after an earlier one merged, the
     merge cancels any auto-merge armed on every member that did not merge
     and names the members that merged and those that did not.
     `/forge-merge` does the same per repo: it stops at the first repo that
     does not merge, leaves the rest unattempted, cancels any auto-merge on
     every repo that did not merge, and answers 500 with that report.

## Merge-executor escalation

1. **GitHub-clean PR:** `mergeable: true`, `mergeableState: clean`, no
   pending/failed checks, non-draft open PR → squash-merge through the forge
   adapter directly. Work-agent liveness does not affect this path.
2. **Server-side rebase:** branch needs its target branch → `rebaseFeatureBranch()`
   of the reviewed (manual) or approved (automatic) head in a private
   tree, pushed by SHA with a lease on that head. A manual merge reaches
   this step only when the workspace is at the reviewed PR head (PAN-5776).
3. **Agent conflict resolution:** deterministic rebase reports conflicts →
   engage the work agent, wait for the resolved branch to be pushed, and
   merge it only if it is the reviewed head rebased (PAN-5780). A
   non-conflict workspace failure uses the same path since the agent may be
   able to repair the workspace. The merge gate refuses a CONFLICTING PR
   before any rebase, so a conflict that appears after approval never reaches
   this step; the conflict-repair patrol handles it (PAN-4384).

   The wait for the agent's push lasts up to 30 minutes, polling every
   5 seconds. It ends early only when the liveness oracle
   (`src/lib/agents/liveness.ts`, `isConfirmedDead(await isAlive(agentId))`)
   confirms the work agent is gone; a probe that cannot answer keeps the wait
   going. tmux `has-session` is never the test, because it is false for every
   Herdr agent (PAN-5652). A polyrepo merge never waits for the agent: the
   door merges the target into each repo itself, and a conflict fails the run
   and routes the agent to `pan sync-main` (PAN-5815).

Content failures — red CI, a closed or draft PR, unresolved conflicts — are
visible directly on the PR; there is no separate failure status to set.

### Merges outside the train

A PR merged on the forge directly (the GitHub or GitLab UI, `gh pr merge`) is
merged outside the train. Overdeck never refuses or reverts it. The card's
recent merges strip notes it as "outside the train", and when an auto-merge
was still scheduled for that PR, it says how many minutes before the cooldown
ended it merged. The auto-merge row itself ends `blocked: PR is already merged`.

## Auto-merge rows: `failed` vs `blocked` (PAN-4540)

Each scheduled auto-merge is a `pending_auto_merges` row. Two of its end
states mean different things, and the scheduler treats them differently at
the same PR head (`latestAutoMergeAllowsSchedule`):

- **`failed`** means a merge command actually ran and failed, or the retry
  budget ran out. It also covers a refusal that only the operator can clear:
  a closed PR, a PR other than the one the gate judged, or `.planning/`
  files. For a polyrepo merge set the "head" is the merge-set head, which
  changes only when an approval records different member commits (re-approving
  the same commits keeps it). A failed row is never re-armed at the same head; a
  new head re-arms it.
- **`blocked`** means nothing was merged because something refused first, and
  the merge gate checks the same thing again before it re-arms the row. That
  covers the executor's own gate read, eligibility, and a closed tracker issue.
  It also covers refusals inside `triggerMerge` before any merge command runs:
  the merge gate it re-reads, failing required checks, and a CONFLICTING PR.
  Those results carry `refused: true` and are recorded by `markMergeRefused`.
  The scheduler re-arms a blocked row as soon as the gate passes again.
- A merge call made while a merge of the same issue is already running is
  `deferred`: the row goes back to `pending` and is retried, because this call
  ran nothing.
  `triggerMerge` claims the issue before its first await (PAN-5917), so this
  also holds for calls that overlap before either one takes the project's
  merge slot: the queue, the Merge button and the executor run one merge.

### Ending a merge run (PAN-5774)

The merge run is the in-memory progress record of a merge
(`services/merge-queue-service.ts`). The train board shows a car as merging
while its run is `queued`, `merging` or `verifying`. So when `triggerMerge`
returns, the run stays in one of those phases only if something will carry
the merge on:

- **The project merge queue, for a manual merge.** The run is `queued` with
  step `queued`. This applies to a merge queued behind another merge, and to
  a manual feature merge whose post-rebase verification is deferred because
  the head moved while it ran. That merge keeps its queue entry, so the queue
  replays it. A manual strike merge deferred the same way ends `failed`
  instead: the queue would replay it as a feature merge (PAN-4750), so the
  operator merges the strike again.
  When the queue drops an entry as unstartable (`advanceMergeQueue`), or an
  auto-merge cancel removes it, the waiting run is cleared too.
  A queue drop also journals `merge.failed` with the reason, unless the
  issue is already merged (PAN-5876). This also closes a `merge.attempted`
  left open by a run that a dashboard restart killed. An entry that waits
  for CI is not dropped; see "Waiting for CI" below.
- **The auto-merge executor, for an automatic merge.** The run is `queued`
  with the step it reached, never step `queued`. This applies to a retryable
  stop (a missing workspace, an unreadable start check, a verification
  `error`) and to a verification deferral. A deferred automatic merge also
  leaves the project merge queue. The queue would replay it as a plain,
  unpinned merge, and its row retries it with every check (#4066 review).
  A merge that waits for the checks of a head the server pushed is such a
  deferral; its row moves to that head (PAN-7238).
  The executor records each deferral as well as each retry. Its end-of-tick
  sweep (`settleEndedRuns`) ends the run once the row is no longer `pending`
  or `merging`. A blocked or failed row ends it `failed`. A cancel clears it,
  with no failure announced.

Every other exit ends the run `failed`. This covers a manual merge's
retryable stop, which nothing retries, and a missing workspace on a polyrepo
or remote merge. It covers a transient forge error on the squash-merge, which
the forge confirms did not merge and the executor marks failed. A refused
strike request ran nothing, so, like a gate refusal, it writes no run when no
merge is in flight. A new run would default to `merging`.

The two gate reads can disagree seconds apart: GitHub recomputes `mergeable`
after the base branch moves and answers UNKNOWN meanwhile, so the first read
after another PR merges often lands in that window. The merge gate
(`cloister/merge-gate.ts`) therefore re-reads an open, green PR whose
mergeability is unknown once, `MERGEABILITY_REREAD_MS` (3 s) later, bypassing
both the PR-facts cache and the PR tab cache under `fetchIssuePullRequest`. A still-unknown answer is reported as "the forge has not
computed mergeability yet", never as a missing approval: the reviews that
prove approval at the head are read only for a green, mergeable PR.

## When GitHub refuses a merge (PAN-7580)

A merge that passed the gate can still fail. What happens next depends on the
reason (`src/lib/cloister/merge-refusal.ts`). "Needs you" shows only what a
person can act on, as one entry per stuck merge that says what to do and where.

**A workflow file.** GitHub lets an App without the permission `workflows` merge
a pull request that changes a file in `.github/workflows`, as long as the merged
file is the one of the branch. When `main` changed the same file meanwhile, the
merge writes a new version of it, and GitHub refuses that. The door foresees it
with local git (`workflow-merge-check.ts`): only when the merge writes a new
version does it ask GitHub, once, for the App's permissions of today. A pull
request that changes no workflow file costs no request and no fetch.

The issue's agent is then asked once per head to merge `main`, push and request
a review; the new head passes review and checks as usual, and it is asked again
when that head is refused too. If GitHub refuses the agent's push as well, it
asks the operator with `pan ask`. A person is told when no agent can be reached,
while agents may not be messaged (Deacon frozen), and when nothing moved for 45
minutes. The person can press Merge on GitHub's page. The App permission
`workflows` (write) prevents it.

**A workspace with commits nobody reviewed (PAN-8279).** The door refuses a
workspace that is ahead of the reviewed head by more than planning notes, or
behind it. The issue's agent is asked once per head, with the reason in the
door's own words. Ahead, it pushes its commits and requests a review, after it
reverted what does not belong to the issue; where only the operator pushes, it
runs `pan done`. Behind, it fast-forwards the workspace and asks the operator
with `pan ask` to press Merge, because no agent does that. An automatic merge
stays `failed` at that head and is not armed again. A person is told in the same
cases as for a workflow file, and gets no phone message before that.

**A reason that passes by itself.** The merge is tried again and nobody is told.
After 45 minutes of the same reason a person hears of it, and the tries go on.

| Reason | Who tries again |
| --- | --- |
| GitHub does not answer: no network, a timeout, a 5xx | the door, every 5 minutes |
| GitHub's rate limit, or Overdeck's own pause for it. The merge has already waited up to 60 seconds for the end of a pause and looked at the pull request again (PAN-7625, [GitHub state](GITHUB-STATE.md#when-github-asks-for-a-pause-pan-7625)) | the same |
| GitHub still works out whether it can merge, or `main` moved | the same |
| The same, in the reads before a merge starts | the queue, and the row of an automatic merge |
| Checks still run or have not started | the queue and the row, within their limits (see "Waiting for CI") |
| `main` is red or untested | the hold, for as long as it lasts; the red `main` has its own entry |
| A dashboard restart in between | the row and the queue entry survive it |

An automatic merge goes back to its row and spends none of its three retries. A
manual merge keeps its place in the queue, others go on, and the operator's own
click tries at once. The journal gets one `merge.retrying` per wait, with its
first moment, so a restart does not start the 45 minutes again. Strikes and
polyrepo merges end `failed`, and so does a manual merge whose branch the server
could not bring up to date, because each new try would ask the agent again.

**Anything else** shows at once, with the reason. A conflict, failed checks and a
review that asks for changes do not: they go to the agent.

`merge-refusal-repair.ts` does the asking and the telling. It runs in the tick of
the merge queue, which no freeze of the Deacon stops, and reads only the journals
of issues with an open refusal. The derived state (`derived-merge-refusal.ts`)
makes the entry from the journal and the pull request, so it ends by itself with
a new head, a new attempt, a merge, by hand too, or the end of the issue. While a
`pan ask` of the issue is open, that question is the entry; one that was asked
about a refused merge ends when the merge is done.

## The per-project merge queue

Merges are serialized per project. A Merge clicked while another merge holds
the project's slot is queued, and when a merge finishes the queue advances
(`advanceMergeQueue` in `routes/workspaces/merge-strike.ts`): it drops every
entry that cannot start, lets every entry that waits for the forge keep its
place, and triggers the first one that is ready. The queue is also walked at
boot and every 30 seconds (`startMergeQueueTick`), so it goes on by itself
after a restart. Only one walk
runs per project: an advance that arrives during a walk only removes its
completed entry, and the walk goes on with the queue (PAN-5916). Every entry
passes the same gate as a direct Merge (every condition in Flow step 3) and
merges its feature PR (#4016). The queue once landed
an entry's `strike/<issue>` branch instead whenever one existed, without that
gate; strikes now open their own PR (PAN-3973), so the queue no longer looks
for strike branches.

### When the scheduler asks GitHub (PAN-7575)

The pass runs once a minute and checks everything on this machine first: the
labels of the issue, the merge policy, holds, the queue, and from the local
GitHub state the draft, a conflict and the checks. All of that acts in the next
pass without a request. Only the verdicts on a pull request need a look at
GitHub (`src/dashboard/server/services/merge-answer-inputs.ts` lists each input
and who tells us when it changes; a new input does not compile without its line).

- **No look** while the checks of a commit run and events show that nobody has
  judged that commit. The reason is "nobody has judged this commit yet".
- **A look in the next pass** after an approval, also while checks run, so the
  merge waits in the queue when they turn green.
- **A look as before** once the checks have ended. After a change of the pull
  request an earlier look stands only when it proves an approval of the commit
  (PAN-7576). While nothing changed, the earlier look still answers.
- **A lost approval** is found with the next pulse. When a later event covers it
  and GitHub keeps no review decision for the repository, it is found once the
  checks are green.
- A main that turns green and a rollout hold that ends need no look: the merge
  waits in the queue, and the executor asks for both every 30 seconds.

The state right before a merge is read live.

### The window to cancel (PAN-7368)

An automatic merge gives the operator a full 5 minutes to cancel
(`AUTO_MERGE_COOLDOWN_MS`). For one PR they start at the approval, while CI
runs, so an approved PR usually merges at the first tick after its last check.

- **One answer.** `evaluateMergeReadiness` marks a refusal as `waiting` when the
  approval is proven at the head, nothing speaks against the PR, and only the
  forge has not finished (`forgeUnfinished`). The scheduler, the schedule door
  and the executor ask with `whileChecksRun` and accept `waiting`. Only the
  whole gate merges. A PR that reports no check at all is not scheduled.
- **What starts the 5 minutes again.** A new push, and an approval that is
  withdrawn and given again. The reviews say since when the head is approved
  without a gap (`approvedAt`); a row older
  than that is blocked, and the scheduler arms a new one. A second approval
  changes nothing; one after a dismissal or a change request does.
- **Without a usable approval time** only the look on every tick applies. GitHub
  keeps no time for a dismissal, and a marker comment carries none. A time that
  is still in the future is ignored (PAN-7389).
- **Rows inside their window are checked on every executor tick** too: a new
  head, a missing approval, red checks, a draft or a conflict ends the row at
  once. A failed read changes nothing before the row is due. Another head than
  the row's is believed only from an uncached read, because the merge door may
  have pushed the row's head less than 60 s ago. The door's push also drops the
  cached facts of the issue (`forgetPrFacts`, PAN-7389), because the eligibility
  is asked first.
- **A row blocked after 60 minutes of waiting** gets a successor at the same head
  while CI runs only for a newer approval. Otherwise it waits for green, or it
  would start over again and again. A row blocked for another reason, such as
  a forge outage, is armed again as soon as the approval stands and nothing
  speaks against the PR.
- **Forge reads.** An unapproved PR with running checks is read again only when
  its `updatedAt` or head changed, and for 90 seconds after that, because the
  60 s cache of the PR facts may be older than the change. While a feature's row waits, one read of the reviews
  answers for one read of the PR (60 s). A strike is read uncached, twice per
  tick.
- **Not for changes that span several repositories:** a merge set is judged once
  all its members are green, and its window starts then.

### Waiting for CI (PAN-7238)

A CI run takes longer than a merge, so a merge that waits for one never holds
the project's slot.

1. **The door starts a new CI run** when it brings a branch up to date and
   pushes the result. It then carries the approval to the new head
   (`cloister/merge-approval-carry.ts`: the same `git patch-id --stable` before
   and after, the merge train's rule), gives the slot back, and ends with
   outcome `queued`. It runs no local verification for that head, because CI
   does. When the merge starts again it passes the whole gate at the new head.
2. **A manual merge** keeps its place in the queue. The walk reads the gate of
   each waiting entry again, uncached, 10 seconds after the last pass (times
   the number of waiting entries), and starts the first ready entry, so one
   behind it can merge first. When its CI is green it is again the first.
3. **An automatic merge** has no queue entry. Its `pending_auto_merges` row
   goes back to `pending`, bound to the pushed head, and the executor goes on
   with the other due rows. It merges as soon as the gate passes, with no
   second cooldown: `scheduled_at` moves too, so the carried approval is not
   taken for a new one.
4. **The wait ends** with a failing check (the entry is dropped, the row
   blocked) or after 60 minutes at one head. A queue entry also ends after 10
   minutes in which the checks do not start, the forge does not compute
   mergeability, or it refuses the read for good. While the forge gives no answer
   at all, the entry stays, and that time counts against no limit (PAN-7580, see
   "When GitHub refuses a merge"). Each reason has its own clock, so the CI
   run does not count against those 10 minutes. The reason names the bound. The
   wait is counted across walks. A restart starts it again.
5. **`pan merge`, `GET /api/merge-queue` and the board** say what it waits for,
   for example "waits for 20 checks of #7227". `pan merge cancel <id>` and the
   car's **Cancel** button end the wait.

A merge still waits in place, up to 15 minutes in the slot, when the approval
cannot be carried (the rebase changed the patch), for a strike, a GitLab project
or a merge set, and when the next try could not simply land the pushed head:

- no GitHub App covers the repository, or branch protection demands the newest
  `main` (GitHub calls the pull request `behind`). That try would bring the
  branch up to date again each time another merge moved `main`. For the same
  reason one merge request gives its slot back only once;
- `verification.acceptance.merge: enforce`: the evidence is judged at the
  reviewed head, and no receipt names the pushed one.

`pan merge cancel` cannot end a wait in place; it answers that the merge is in
progress.

## While main is red (PAN-7272)

Two pull requests can each be green and red together. `main`'s own CI run is the
check for that, so a red `main` stops the merges that Overdeck starts and names
the ones that can be the cause.

**Where Overdeck acts.** Overdeck writes to a repository or a tracker by itself
only where it merges by itself anyway. `redMainRole` (`services/red-main.ts`)
decides that for each project, from what the project says already; there is no
setting for it:

| Project | Red `main` |
| --- | --- |
| Overdeck merges by itself (GitHub, not polyrepo, not held for UAT, `OVERDECK_DISABLE_AUTO_MERGE` unset) and no tracker owns the ticket status (`status_owner: tracker`, PAN-7108) | Everything below |
| Any other project with a GitHub repository | One activity entry with the merges since the last green commit, from the dashboard's own CI record and the local git log. No GitHub read, no write, no hold, no message |
| A project where the `gh` user cannot push to any repository (PAN-8099), also where Overdeck merges by itself | The patrol treats it as the row above, with or without a star, and clears the entries that it wrote there before. The hold stays: a merge that the GitHub App makes still waits for a green `main` |

In a project of the first kind that names another tracker than GitHub, no
flaky-test issue is opened; the activity feed names the test instead.

1. **Red** is the newest push run of `ci.yml` that ended in failure
   (`src/lib/ci/red-main.ts`). A cancelled run is no verdict. While the failed
   jobs run again GitHub clears the conclusion of the run, so the attempt before
   decides. A verdict that cannot be read holds nothing.
2. **The names go out at the first red**, marked "being checked again": one
   activity entry with the failed tests and the merges since the last green
   commit. It is no "Needs you" entry (see the table below). Merges that changed the
   failed test come first, then those that changed files near it, then the newest.
   The author conversation of each merge gets the same text.
3. **One re-run.** `runRedMainTick` (`services/red-main.ts`, every 60 seconds)
   lets GitHub run only the failed jobs again, once: the newest attempt number of
   the run says that it was done. When it fails again and no pull request repairs
   it, the author conversations are asked once more. Nothing runs again while a newer
   run of `main` is unfinished: all runs share one concurrency group, so a re-run
   would cancel the newer run that waits, and that one holds the red commit too and
   gives the verdict. When the re-run was cancelled and no newer run is left, or
   GitHub refused it three times, nothing checks it by itself any more.

   **One entry says the state (PAN-7478).** Each look works out one state, the first
   that fits, and writes its entry. Only the last two are in "Needs you":

   | State of the red `main` | Entry | "Needs you" | CI word on the project page |
   | --- | --- | --- | --- |
   | Its failed jobs run again or are about to, or a newer run is unfinished | `first` | no | main red, being checked again |
   | An open pull request repairs it, and was updated in the last 2 hours and since `main` is red | `repair` | no | main red, being repaired |
   | It failed twice, and an author conversation got the message less than 30 minutes ago | `repair` | no | main red, being repaired |
   | The second check was cancelled, or GitHub refused it three times | `unfinished` | yes | main red, nobody repairs it |
   | It failed twice, and nobody is on it | `again` | yes | main red, nobody repairs it |

   While GitHub does not say which pull requests are open, no entry asks for a
   person, and the one that stands stays. The 30 minutes are in memory: after a
   restart a person can be asked earlier. The authors are asked once per run, also when
   a repair pull request was there first and is left (`red-main-asked:` in Diagnostics). There is one entry per red `main`: the
   newest is written first, then the others of this run and of older red runs
   leave. After a restart the current one is written once more. An entry stays in
   the feed as long as `main` is red, also after 24 hours, and all leave when it is
   green. The project page reads the word from the entry's id
   (`packages/contracts/src/red-main-entry.ts`).
4. **Flaky tests.** When the re-run is green, each test that failed first gets an
   issue "Flaky on main: …" with a count and the runs. It points at issues that
   name the test file already. A closed one is opened again. A repository gets at
   most three new ones in 24 hours; after that the activity feed names the test.
   More than five failed tests in one run are reported as a broken run instead.
5. **The hold.** `redMainHold` is asked by the auto-merge executor, the batch
   auto-promote and a merge that an agent asks for. An automatic merge keeps its
   row and its head. `pan merge` from an agent's session queues the merge and says
   why it waits. Both go on by themselves when `main` is green.
6. **What still merges.** A pull request that names the run (its number or URL) or
   says "Repairs main" in its title or text, also when nobody touched it for longer
   than 2 hours, and every merge the operator starts: the Merge button of the
   issue, or `pan merge` from the operator's own shell. A merge asked for with an API token counts as an agent's. A held car on
   the merge train card offers only **Cancel**. The hold is a rule for the
   pipeline, not an access check. With the merge train on, a repair leaves the
   batch path: the patrol notes the open repairs at every look
   (`src/lib/ci/red-main-repairs.ts`), and the merge route rule asks that note.
   An operator's merge that waits in the queue loses its exemption when the
   dashboard restarts; asking again merges it.
7. **Quiet projects (PAN-7331).** When the newest run on the default branch was
   pushed more than 7 days ago and no pull request was opened in that time, a red
   `main` is nobody's news. Overdeck runs nothing again, holds nothing, messages
   nobody and takes its entry out of "Needs you". The CI word on the project page
   says "main red since <date> (<commit>)" in the muted colour, both of the first
   red push after the last green one. The next push or new pull
   request wakes the project at the next look. If GitHub does not answer the
   question, the project counts as active. An old pull request that merges into a
   quiet red `main` is not held; its merge is the push that wakes the project.
8. **After a restart (PAN-7437).** The patrol keeps a settled verdict, green,
   quiet red or "no push run yet", and does not read GitHub again while the local
   GitHub state names the same commit with the same result
   ([GITHUB-STATE.md](GITHUB-STATE.md)). It also keeps which recovered runs it has
   written down, so it does not load their logs again. A red that holds merges, an
   unfinished run and a failed read are not kept: the patrol reads them after every
   start. A merge never uses what was kept: `redMainHold` asks GitHub until the
   patrol itself has read a red since the start.

## What makes a PR "ready" (Work, Merge, Merge to main)

The merge train card shows the same readiness per car; see
[MERGE-TRAIN.md](MERGE-TRAIN.md) for how the board derives each car's state.

**Ready to merge** in Work, Merge (`/work/merge`) lists every issue whose derived state is `ready`.
The issue view offers **Merge to main** for the same state (`canMerge` in
`src/dashboard/frontend/src/lib/issueActions.ts`). An open PR derives
`ready` when all of these hold (`deriveState` in
`src/lib/overdeck/derived-issue-state.ts`):

- the forge reports its checks green and the PR mergeable, and nobody has
  requested changes;
- the merge gate's cached answer for the PR's **current head** says the
  approval stands at that head (`cachedApprovalAtHead` in
  `src/lib/cloister/approval-at-head.ts`). That means a trusted verdict
  marker naming the head, or a trusted reviewer's GitHub review of it.
  `reviewDecision` alone never derives `ready` (#3983, #4066).

A gate answer lives `GATE_ANSWER_TTL_MS` (5 minutes). The approval refresher
(`src/dashboard/server/services/approval-at-head-refresh.ts`, PAN-4597)
runs on the 60-second UAT-train tick. It asks the gate again for every open,
non-draft PR that the forge reports approved, green and mergeable, once that
PR's answer is missing, belongs to another head, or is older than
`GATE_ANSWER_REFRESH_AFTER_MS` (3 minutes). The read model then re-derives
the issue. So an approved, green PR shows in Work, Merge within about a
minute and stays there until it merges, a push moves its head, or a check
goes red. Before PAN-4597 only auto-merge, the merge doors and the post-merge
sibling walk ran the gate. A PR held for UAT showed as `ready` for five
minutes after some other merge, then dropped back to `in-review`. The
refresher runs only in the primary dashboard process, and it tries each
issue head at most once per refresh window, so a failing forge read is not
retried every tick.

For a polyrepo project, a GitHub member PR's answer is read from that PR
by its own URL (`evaluateMemberPrApprovalAtHead` in `merge-gate.ts`),
because the one-PR gate (`evaluateIssueMergeGate`) finds an issue's PR only
through the project's single GitHub repo, never a member repo. Approval
answers are kept per PR, so one issue's member PRs each keep their own
(PAN-5794). Derived state needs the answer at every open writable member
PR's head before it derives `ready` (PAN-5791). A member repo without branch protection
reports no review decision, so the refresher judges such a green, mergeable
PR by its own facts (a trusted marker, or a trusted standing review of the
head) before it asks the gate
([#6817](https://github.com/eltmon/overdeck/issues/6817)). The same holds for
a GitLab polyrepo issue's member MRs. The one-PR gate reads only the first
member with an open MR, so the refresher records each member MR's answer from
that MR's own facts, where a named approver is the approval
([#6818](https://github.com/eltmon/overdeck/issues/6818)). Every member that
is due is judged in the same tick
([#6823](https://github.com/eltmon/overdeck/issues/6823)).

**GitLab and polyrepo projects (PAN-3657).** The merge train's ready set
reads every forge the project uses (`src/lib/overdeck/ready-set.ts`). A GitLab
MR is ready when its own facts show a named approver, a green pipeline and
mergeability; the MR listing carries neither approval nor pipeline. A polyrepo
issue is ready when every open PR/MR for it, across the writable member repos,
is ready. Its queue is ordered per member repo (`orderPolyrepoQueue`). A forge
read that fails makes the ready set unknown, never empty, so a live batch
survives an outage. The batch window stays GitHub-only; see
[MERGE-TRAIN.md](MERGE-TRAIN.md#the-ready-set).

### What a merge asks GitHub (PAN-7523)

One try of an automatic merge asks three times whether the pull request is ready, each time live, and no look takes
anything from an earlier one. A push, a red check or a withdrawn approval in between stops it at the next look.

| Step | Requests |
|---|---:|
| 1. May it merge by itself? (`isAutoMergeEligible`: facts 2, approval 1, labels 1) | 4 |
| 2. Is it ready? (`askGate`: the facts of step 1, the approval again) | 1 |
| Is main red, is the ticket closed | 2 |
| 3. Is it ready? (`forgeMergeGate`, which every merge passes, also one by hand: facts 2, approval 1) | 3 |
| The pull request of the branch | 1 |
| 4. Its state, statuses and checks, and all check runs of its head | 4 |
| Its head, right before the two status marks | 1 |
| The two marks | 2 |
| 5. Its state, statuses and checks again, and the merge, which names the head that was approved | 4 |

- **The approval is one question** (`defaultReadGitHubReviews`): the head and every review with its number, its commit and
  the kind of its author. Only a complete answer counts. A page that is cut off, a review without its state or an error
  beside the data makes the approval unknown, and nothing merges. The scheduler plans the merge again once GitHub answers
  in full, with a new window to cancel.
- **When GitHub refuses the merge** (405, 409, 422), step 5 runs again: 3 or 4 requests more. The ceiling of
  a merge is 25, so one refusal is not reported and a second one is.

## Review freshness

A review verdict is a PR review against a specific commit. A push after
approval is visible on the PR itself: the new commits postdate the review.
This repository does not dismiss approvals on push, so `reviewDecision` stays
`APPROVED` after a push. There is no separate "stale" flag to maintain. The
guarded review request behind `pan done` and `pan review request` is
head-bound (PAN-4384): it re-reviews an approved PR whose approval does not
stand at the current head, and stays a no-op only when the approval names the
head or cannot be read.

## Single Merge Oracle

The forge's own review/merge state is the only oracle. GitHub repositories
read the PR's `mergedAt` / `mergeCommit` fields directly; other configured
forges use their adapter's merged-artifact lookup. A polyrepo issue is
complete only when every required repository is merged or change-free and
at least one repository has positive merged-artifact evidence — an
all-change-free result is not proof a merge occurred. There is no inferred
ancestor-of-main or diff fallback; both were sources of "the oracles
disagree" bugs (PAN-1024, May 2026).

When a repository's source branch is gone from origin (a forge that deletes
the branch on merge), `assessRepoMergeCompleteness` in
`src/lib/cloister/merge-completeness.ts` asks the forge for a merged PR/MR
(PAN-5964). With a stored PR/MR link it asks for that PR/MR. With no stored
link it can ask only by branch name, and a reopened issue uses the same branch
name again, so the answer may be a PR/MR an earlier round merged. On that path
the repository's reviewed head, from the server's review record
(`reviewedHeadsForMerge`), must be an ancestor of the merged PR/MR's head
(`git merge-base --is-ancestor <reviewedHead> <mergedHead>` in the repository,
PAN-5994). The head need not equal the reviewed head: the merge door merges
the target into each member and pushes before it merges, so the merged head is
often the door's merge commit on top of the reviewed head.

- The reviewed head is an ancestor: the repository is `merged`.
- It is not an ancestor: the PR/MR is an earlier merge and does not count. The
  repository reads `no-changes`, as it does when the forge finds no merged
  PR/MR for a missing branch.
- Git cannot compare the two commits, even after one `git fetch origin
  <mergedHead>`, or the forge reports no head for the PR/MR: the repository is
  `unverifiable`, never `merged`.
- The server recorded no proven reviewed head for the repository (a
  single-repository issue, an approval made before PAN-5786, a merge made
  outside the door): there is nothing to compare, and the PR/MR counts as
  before.

A repeated Merge click re-reads the merge set from the forge before acting.
Repositories the forge already reports merged or skipped are excluded from
rebase, verification, and merge calls; a partially merged issue processes
only its unmerged repositories.

## Polyrepo completeness blocker

`unmerged_sibling_repo` means a required sibling repository still has
commits on its feature branch but the forge shows no merged PR/MR for them.
The issue stays unmerged even when the tracker repository's own PR is
already merged.

The blocker appears on the dashboard merge-blockers surface. It names the
repository, source branch, target branch, and ahead count. Recover by
creating and merging the missing PR/MR in that repository, then retry the
merge. If a configured repository is intentionally read-only and should
never participate in issue merges, set `readonly: true` on that entry under
`workspace.repos` in `projects.yaml` — do not mark a writable code
repository read-only to bypass a real stranded branch.

## Issues that span registered projects (PAN-6944)

An issue with attached member projects (see
[WORKSPACES-AND-PROJECTS.md](WORKSPACES-AND-PROJECTS.md#issues-that-span-registered-projects-pan-6944))
merges as a merge set, even when its home is a single-repository project.
`requiresMergeSet` (`src/lib/merge-set.ts`) routes it; an unreadable
membership record refuses the merge.

- **One PR per member.** `pan done` opens or reuses one PR per member, each
  into its own target, and records each link on the merge set the moment it
  exists, so a crash between PRs resumes. A member with no diff refuses
  `pan done`. A member whose PR already merged is reused, not refused. PR
  bodies link the tracker URL and carry no closing keywords.
- **Merge order and pinning.** The merge door merges members in record order
  (home first), each pinned to its reviewed head and run with that member's
  own quality gates in its own worktree. It stops at the first failure.
- **Slots.** A spanning merge reserves the merge slot of every member project
  in one transaction (`src/lib/overdeck/merge-slots.ts`). If any slot is busy
  it queues once under the home and holds nothing. All slots are released
  together, and a restart frees reservations with no live merge run.
- **Partial merges.** After the first member lands the issue stays open, for
  example "1 of 2 PRs merged". A retry merges only the outstanding PRs. A
  failed second merge never rolls back the first.
- **Closure.** Every closure path (the merge door, the out-of-band sweep and
  `verifyBranchMergedImpl`) requires `verifyEveryMemberPr`: a merged PR for
  every member, read from its own forge against its own target. A verified
  ref, batch evidence, "no changes", a closed PR or a missing merge set never
  counts. The tracker transition runs under a per-issue lock and only while
  the tracker still reports the issue open, so a retry never repeats it.
- **Automatic merges** need every member project's normal auto-merge policy
  and `auto_merge_polyrepo: true` on each. Merge trains and UAT batch
  promotion refuse spanning issues.
- **Adopted members (PAN-6983).** A member adopted from an existing PR (see
  [WORKSPACES-AND-PROJECTS.md](WORKSPACES-AND-PROJECTS.md#adopting-existing-prs-pan-6983))
  merges from its own branch: its merge-set row, the ready set, the
  candidate listing and the closure proof all read `memberSourceBranch`, so a
  PR on `feature/<issue>` in that repository never stands in for it. The
  merge door never pushes an adopted branch: a member that is behind its
  target, or has unpushed commits, refuses the merge with "adopted PR …
  Overdeck never pushes an adopted PR's branch". Bring the PR up to date on
  its forge and request review again. An automatic merge still needs a review
  run. When every PR is merged on its forge by hand, the post-merge lifecycle
  runs once and moves the issue to *merged, verifying on main*, and close-out
  closes it on the "Gathered tickets" DoD rows below (PAN-7123). On Jira,
  Linear and Rally the ticket keeps its own workflow's status (PAN-6979, see
  WORKSPACES-AND-PROJECTS.md "One ticket, many repos").
- **Teardown.** Worktrees are removed only after the full merge proof and a
  cleanliness check of every member (local changes, untracked files, an
  operation in progress, commits outside the merged change). Members go
  first, each through its own registered clone, and the home goes last. Any
  failure keeps every remaining worktree. The membership record and PR links
  survive teardown.

## After another feature merges

With the merge train on, a merge rebases the project's approved sibling
branches onto the new main and re-reviews them (see "The merge-train roll"
below). A rebase that conflicts is left to the conflict-repair patrol. When
another merge (or a direct push to `main`) makes an approved PR conflict, the
forge reports it
non-mergeable and the merge gate refuses it. The conflict-repair patrol
(PAN-4384) finds it within one 60-second tick and sends the issue's work agent
one repair per PR head: run `pan sync-main <id>`, resolve the conflict, push,
and run `pan review request <id>`. This includes a PR whose approval names an
older head (PAN-4467); its repaired head is re-reviewed. If the same head
still conflicts 45 minutes later, or the agent cannot be reached, the patrol
raises Needs-you once. See
[Conflict repair](PIPELINE-GATES.md#conflict-repair-pan-4384). GitHub runs no
CI on a conflicting PR, so the patrol does not wait for CI before the repair
(PAN-4451); CI runs again on the pushed head. If CI fails
after the merge, treat the failing check as the evidence: fix it and let
review and verification run again.

Three files are union-merged in `.gitattributes`:
`.overdeck/context/codebase/concerns.md`, `.beads/issues.jsonl`, and
`scripts/frontend-test-subset.txt` (the old CI frontend test list, PAN-4697:
retired by PAN-7175, read by nothing, and union-merged until PAN-3532 deletes it,
so that open pull requests that still add a line merge). When
two PRs append to them, git keeps both sides' lines, so the merge door's
server rebase and a local `git merge` or `git merge-tree` report no conflict.
Git does not dedupe, so a concerns.md merge can leave two
`<!-- last-verified -->` lines when both PRs stamped different dates. A
`pan sync-main` merge into a branch created before the attribute landed
(PAN-4614) can still conflict once. GitHub's own mergeable check may ignore
the attribute and still report the PR conflicting; that path is tracked in
PAN-4616. JSON state files under `.pan/` never get union.

Union is safe only for files with one independent entry per line. It is not safe for markdown
with sections: git emits lines that both sides added (blank lines, `| --- |` table rows, repeated
boilerplate) once and splits the rest around them, so two appended sections come out interleaved,
with no conflict markers (PAN-5054). That is why `apps/mobile/ACCEPTANCE.md` is not union. Each
phone-app issue writes its acceptance evidence in its own `apps/mobile/acceptance/PAN-<n>.md`, so
parallel phone PRs add different files and do not conflict.

Each codebase-map file ends with one `<!-- last-verified: YYYY-MM-DD -->`
footer that holds only the date (PAN-5020). Agents correct statements
without touching it; only a full `/pan-map` refresh changes the date, so
parallel PRs do not edit the same line. `npm run lint:last-verified` fails
any footer with issue ids or other text after the date. It does not count
footers, because a union merge of concerns.md can leave two date-only ones.

An agent that parked an item with `pan task block <issue> <item> --on <ref>...`
gets one `BLOCKERS MERGED` message within about two minutes of the last of
those issues or PRs merging. See
[Blocker wake](PIPELINE-GATES.md#blocker-wake-pan-4451).

### The merge-train roll (PAN-4801)

After a verified merge, `postMergeLifecycle` starts the merge-train reconcile
(`runMergeTrainReconcile` in
[`src/lib/cloister/merge-train.ts`](../src/lib/cloister/merge-train.ts)) once,
when the lifecycle settles. Every merge door reaches `postMergeLifecycle`: the
Merge button, the auto-merge executor and the merge queue (all through
`triggerMerge`), the merge specialist's report, UAT batch promotion and the
`pull_request` webhook. Its once-per-issue guards make this the single call
site. The reconcile is not awaited, so a merge response and the auto-merge tick
never wait for sibling rebases. It is a no-op unless the merge train is
enabled (`merge_train.enabled`, or `merge_train: enabled|disabled` per project
in `projects.yaml`).

The reconcile
([`merge-train-deps.ts`](../src/lib/cloister/merge-train-deps.ts)) works
through the merged issue's own project only:

1. **Siblings.** An in-flight issue with an open PR is a sibling when the merge
   gate passes it, or when it is approved at its head, open, not a draft, has
   no changes requested, no failed UAT and no red checks, whatever the cached
   `mergeable` flag says. Right after a merge GitHub still reports a
   just-conflicted PR as mergeable, or has not computed it yet.
2. **Rebase.** The workspace must be on `feature/<issue>`, have no uncommitted
   changes to tracked files, and have the PR head checked out. When main has
   new commits, the branch is rebased onto `origin/main` and pushed with a lease
   on the PR head. A workspace in any other state, or a failed push, is an
   `error` outcome; a failed push also restores the workspace to the PR head.
3. **Approval carry or re-review.** A rebase moves the head, so the old
   approval no longer stands at it. When the rebase was clean and the PR's own
   patch is unchanged (`git patch-id --stable` of the merge-base..head diff is
   the same before and after), the approval is carried: an approving review
   pinned to the new head (the reviews API's `commit_id`, or a
   `<!-- overdeck-verdict: APPROVED sha=<new head> -->` marker when GitHub
   refuses a self-review) is posted, and the workspace journal records
   `review.approval-carried` with both heads. The merge gate accepts it at the
   new head; CI still re-runs there, so checks stay authoritative. A changed
   patch-id, a head that moved again, a non-GitHub forge or a refused post
   falls back to a re-review through the guarded review door (source
   `merge-train`).
4. **Conflicts.** A rebase that conflicts is aborted and left to the
   conflict-repair patrol ([PIPELINE-GATES.md](PIPELINE-GATES.md), "Conflict
   repair"), which messages the issue's work agent once per conflicting head.

Each run logs `[merge-train] reconciled N sibling(s) after <ISSUE>` with one
`<ISSUE>=unaffected|approval-carried|rebased|conflict|error` entry per sibling, including runs
with no siblings.

## Stash Discipline

The merge workflow does not create stashes. Agents never run `git stash`.
The single supported stash kind is `salvageable:`, which only humans create
when preserving uncommitted work they want to recover later. See the
"Stash Discipline" section of `/home/eltmon/.overdeck/context/global.md`
for the full rule.

## The merge of a project that stays on this computer (PAN-8021)

A project with `push_policy: never` has no pull request and no forge to merge
it. `runMerge` hands its issues to `mergeStaysLocal`
([`src/lib/cloister/local-merge.ts`](../src/lib/cloister/local-merge.ts)), so the
Merge button, `pan merge` and the automatic merge share one door. One merge runs
per repository at a time.

1. The reviewed commit R comes from the server's records. The merge refuses
   without a proven approval, without a `verified` record for R, when the branch
   is no longer at R, or when the caller expected another commit. From here on
   only R is used, never the branch name.
2. If the local target already holds R, the merge only writes the `merged`
   record. That also repairs a crash between the last two steps.
3. The merge commit M is made in a private tree on the target's commit T, with
   the parents T and R. There is no squash and no rebase, so ancestry proves the
   landing. A conflict refuses and names the files.
4. The target moves from T to M. When no folder has it checked out, only its ref
   moves. When one folder has it, that folder's files move too, unless it has
   changed or staged tracked files or an unfinished operation. Two folders with
   the target checked out are refused, because git moves only one.
5. The `merged` record is written, and `postMergeLifecycle` runs as after every
   merge.

The gates ran on R, not on M. When the target has moved since, only a conflict is
looked for, and there is no CI on the target afterwards. A project's own
`release` commands run after this merge too. Git's block stops a push in them,
but not a forge program they call directly.

A refusal changes no ref and no file. The route answers 409 with
`refused: true`, and the reason shows on the issue as `mergeRefusal`.

`runLocalAutoMergeTick`
([`src/dashboard/server/services/local-auto-merge.ts`](../src/dashboard/server/services/local-auto-merge.ts))
merges a `ready` issue by itself under the usual settings: `auto_merge_default`,
the UAT hold, the blocker labels, the cooldown and
`OVERDECK_DISABLE_AUTO_MERGE`. It writes no `pending_auto_merges` row, because
those rows belong to a pull request. After a refusal it tries again when the
branch, the target or the folder changed, or after 10 minutes. The same tick
sends the work agent a repair when the target moved and an approved branch now
conflicts, also when automatic merging is off.

Close-out judges the same records
([`src/lib/lifecycle/dod-local.ts`](../src/lib/lifecycle/dod-local.ts)); its
main-verify and deploy rows are skipped. The automatic close-out counts its delay
from the merge.

## Post-merge handoff and Docker cleanup

The merge agent's post-merge handoff
([`src/lib/cloister/merge-agent.ts`](../src/lib/cloister/merge-agent.ts)) is
non-destructive: it pauses the work/planning/strike agents and closes their
terminals, closes the review/test/uat specialists' terminals, preserves
workspace/branches/xBRIEF, and removes the workspace's Docker containers and
`overdeck-feature-<issue>_devnet` network. Terminals close through the terminal
backend (`closeAgentPane` / `closeIssuePanes` in
[`src/lib/terminal-backends/launch.ts`](../src/lib/terminal-backends/launch.ts)):
`kill-session` on tmux, `pane.close` on Herdr. A tmux-only kill left every Herdr
pane alive, and close-out's DoD row 5 then failed on "running agents" (PAN-3947).
After it closes a paused agent's terminal, the handoff records that agent as
`stopped` (keeping `paused: true` and the close-out reason), so the crash
watcher does not count the closed pane as a crash and push a false "stopped
responding" alert (PAN-5112). This must run **at most once per
merge** — a concurrency guard prevents the handoff from re-triggering itself
(a missing guard caused a 24,626-call tracker API loop, PAN-328).

The handoff frees the agents first, before the Docker teardown, the label
cleanup and the `verifying_on_main` transition
([`post-merge-agent-release.ts`](../src/lib/cloister/post-merge-agent-release.ts)),
so a failed tracker write cannot leave a merged agent running. When a close
fails for an agent whose pane is still live, the handoff logs an error and
retries the close once. Nothing records that a handoff is in flight, so a
dashboard restart part-way through one used to lose the rest of it (PAN-5396).
At boot, the primary dashboard waits 30 s and then runs
[`merged-agent-recovery.ts`](../src/lib/cloister/merged-agent-recovery.ts) once.
For each live work or planning agent whose PR merged after the agent started or
last resumed, it runs the handoff again. An agent started after the merge (a
reopened issue) is left alone. The merge comes from the
[local GitHub state](GITHUB-STATE.md), so agents that work cost no request
(PAN-7463). While that does not know a repository, its issues are looked at
again every minute, at most 15 times; then the log names them. The handoff
itself asks GitHub live before it stops anything.

An issue tracked outside GitHub has no webhook to report a hand merge, so the
dashboard also runs the
[out-of-band merge sweep](PIPELINE-GATES.md#out-of-band-merge-sweep-pan-5967)
every 5 minutes (PAN-5967). For each such issue whose journal reached review
and has no `merge.completed`, it asks the merge oracle and runs the handoff on a
confirmed merge.

A merged **strike** also cleans up after itself (PAN-3981). When the
`pull_request` webhook reports a `strike/<issue>` PR merged, it runs
`finishStrike`
([`src/lib/cloister/strike-completion.ts`](../src/lib/cloister/strike-completion.ts))
next to the handoff: it stops the `strike-<issue>` agent through the terminal
backend (`stopAgent`, which closes the Herdr pane or kills the tmux session and
writes `stopped`), removes the `feature-<issue>-strike` worktree unless it holds
unsaved work ([Before a workspace is deleted](#before-a-workspace-is-deleted-pan-7304)), and deletes the local `strike/<issue>`
branch only when its content is on `origin/main`. Strikes land by squash merge,
which `git merge-base --is-ancestor` cannot see, so the merged check
(`isStrikeBranchMerged`) also accepts a branch whose `git merge-tree` result
against `origin/main` is main's own tree. A commit made on the branch after the
merge fails that check, and the branch is kept. The run journals `strike.landed`
when the issue has a `feature-<issue>` workspace. The deacon
strike-workspace reaper (`strike-workspace-reaper.ts`) is the fallback for what
this misses: it uses the same merged check, asks the selected terminal backend
whether the strike agent is alive (never reaping on an indeterminate answer),
and logs each reap as a warning that completion missed it.

Docker cleanup happens at merge time because orphaned networks from merged
workspaces accumulate and eventually block new workspace creation ("all
predefined address pools have been fully subnetted" — Docker's default pool
supports ~31 bridge networks). New stacks take a subnet outside that pool
(PAN-8174, [The networks of workspace stacks](WORKSPACES-AND-PROJECTS.md#the-networks-of-workspace-stacks-pan-8174)),
but older stacks and other tools still use it. NEVER remove this cleanup step.

The daemon can refuse below that count: Docker skips pool subnets that overlap
host routes, so on the dev host it refused at 30 bridges (PAN-6752). A refused
rebuild records the count of bridges in the pool in
`~/.overdeck/cache/docker-bridge-pool-refusal.json`, and the bridge-pool patrol
and `pan doctor` then use that count as the limit while the record is valid:
younger than 7 days, taken under the same daemon.json pools, and not
contradicted by a higher bridge count (the patrol deletes it then). The refused
rebuild also brings down one stopped workspace stack to free a network; see
[Freeing a network for a new stack](WORKSPACES-AND-PROJECTS.md#freeing-a-network-for-a-new-stack-pan-6752).

An Overdeck workspace stack creates one bridge network (`_devnet`); before
PAN-4663 the template's `init-perms` service also created an empty `_default`
network, which halved how many stacks fit in the pool. Existing `_default`
networks are removed on the stack's next rebuild (its `down` runs against the
old compose file) or by teardown's `removeComposeProjectNetworks`;
`pan workspace reap` leaves them alone while the workspace directory exists.

Every workspace teardown path removes the stack's compose networks, not only
its containers (PAN-3900). `docker compose down` alone leaks the network when
shared infra (overdeck-traefik) is still attached or the compose files are
gone, so `stopWorkspaceDocker` and `teardownWorkspaceDockerByName`
([`src/lib/workspace-manager/docker.ts`](../src/lib/workspace-manager/docker.ts))
finish with `removeComposeProjectNetworks`, the one function that removes a
stack's networks; the release after a stop and the eviction call it too: every
network labeled with the
compose project (`_devnet`, `_default`, custom names) is freed (its own
containers removed, foreign ones only disconnected) and removed. Paths that
remove a worktree out of band tear the stack down by name first: swarm slot
GC (`<issue>-slot-<n>` stacks), the dashboard's orphaned-issue cleanup, and
lifecycle teardown when the workspace directory is already gone.

Networks leaked before this, or by a manual `git worktree remove`, are swept
by `pan workspace reap`. The dry run lists them; `--apply` removes them (after
the typed-count confirmation, or `--yes`). A network qualifies only when all
of these hold, so nothing that is not an Overdeck workspace network is
touched: it carries a compose project label of the form
`<prefix>-feature-<issue>[-slot-<n>]` whose issue prefix belongs to a
registered project, its name is `<label>_<network>`, no container
(running or stopped) is attached, the `feature-<issue>[-slot-<n>]` workspace
directory does not exist, and no agent is active on the issue. Attachment is
re-checked immediately before each removal.

The durable, verified teardown owner is **close-out**: `pan close <id>` /
dashboard Close Out (or, when `close_out.auto` is on, the deacon's automatic
close-out once the delay has passed; see "Close-out settings") stops and removes the remaining workspace Docker stack,
verifies the network is gone, completes the xBRIEF, archives planning
artifacts, and closes the tracker issue per `close_out` config. When the
project's [ticket status owner](../configuration/issue-trackers.mdx#who-owns-the-tickets-status)
is `tracker` (Jira, Linear or Rally only), close-out skips that last step: it
never asks the tracker to close the ticket, and the ticket stays in whatever
state its own team left it in. "Closed out in Overdeck" then becomes a fact
derived from the workspace and the pipeline journal (no workspace directory,
and the journal's last close-out step after any later handoff or review
step) instead of a tracker status, so an open ticket for a kept project is
not read as unfinished work. It then
archives the issue's finished Claude Code Flywheel handoff successors
(successors on other harnesses are kept)
(`close-out:archive-handoff-successor`). An ended turn is not enough (PAN-7259,
`lifecycle/conversation-open-work.ts`): a successor is kept while a background
command, a Monitor watch or a background agent of it runs, while a worktree it
works in or created has uncommitted or unpushed work, while a pull request linked
to it is open, or while the branch or folder of such a worktree names another
issue that is not closed. The step names the reason. The conversation that
started an archived one gets one message saying so. A `pan handoff --fresh` conversation has no
parent or handoff document, so it counts as a Flywheel successor when the conversation
that started it, followed back, is the Flywheel (PAN-6840); one with no recorded
starter is kept. Close-out then removes their clean, pushed handoff
worktrees that hold no ignored files beyond rebuildable build and dependency
folders, the root `.pan/handoff-*.md` brief, `apps/mobile/android/build/` and
`apps/mobile/android/.gradle/` (`close-out:remove-handoff-worktree`, PAN-6828).
Any other ignored file, such as one under `.tmp/`, keeps the worktree, and the
step names the file; both only report what they
kept and never fail the close-out (PAN-5853). Host
hygiene (orphaned Docker networks/containers, stale worktrees, disk
pressure) also runs from a plain interval scheduler independent of any
issue's merge — check `pan workspace list --stale [--all]` for merged
branches still on disk and reclaim with `pan workspace destroy <id>`.

Close-out's DoD row 5 (post-merge) asks the liveness oracle
([`src/lib/agents/liveness.ts`](../src/lib/agents/liveness.ts)) about every work or planning
agent whose stored status still says `starting` or `running`. The stored status is a
spawn-time snapshot, so an agent that exited on its own (after `pan done`, or when planning
finalized) keeps it. A stored `running` agent with no live pane does not block the row; a live
pane does, and so does a probe that cannot answer (`runtime-indeterminate`). The row only
reads; it never writes agent status (PAN-4324). For an issue not tracked on GitHub, the row has no
canonical state and no PR `mergedAt` to read; complete forge landing evidence (the same memoized
read rows 1/2 use, `src/lib/lifecycle/dod-forge-merge.ts`) stands in for `mergedAt`, so the row passes
when no work/planning agent is live (PAN-5225, `src/lib/lifecycle/dod-post-merge-row.ts`).
When a live or unprobeable agent makes the row miss, the observed text starts with that agent and the
merge evidence follows: `pan close` prints only this text as its failure reason (PAN-5863).

Close-out's DoD row 3 (verification) reads the workspace's `verification-latest.json`. A
missing or non-terminal (`running`, `skipped`) artifact carries no verdict, so the row passes
only when row 4 proves the work landed and row 6 (main-verify) passed; the observed text then
says `stale non-terminal artifact` for a present file. A verification run cut short because
the PR merged after its gates now rewrites its own `running` artifact to `skipped`
(latest file only, no per-run file) instead of leaving `running` on disk (PAN-4543).
A verdict that failed only because the CI test job was red (`failedCheck: test` with
`ciTestHead` set, PAN-6178) is read against the PR's newest test checks: when they are green
on that head (the failed job was re-run green), the row passes and says the re-run supersedes
the failure. When that run had skipped local gates (`notRun`), the green re-run makes the
artifact no verdict instead, settled like a `skipped` one.

Close-out's DoD row 6 (main-verify) resolves its required check-run list in precedence order:
GitHub branch protection on `main`, then the project's `main_verify_required_checks` in
`~/.overdeck/projects.yaml`, then — only for the GitHub repo `eltmon/overdeck` — the built-in
list `test`, `lint`, `build (22)`, `reject-planning-paths`
([`src/lib/lifecycle/dod-main-verify-checks.ts`](../src/lib/lifecycle/dod-main-verify-checks.ts)).
Any other project with no list and no branch protection resolves to an empty list, which puts
the row in all-checks mode: the merge commit passes when at least one check run concluded
success, none failed, and none is still running (skipped and neutral runs are ignored either
way). The later-green fallback
([`src/lib/lifecycle/dod-later-green.ts`](../src/lib/lifecycle/dod-later-green.ts)) works the
same way in both modes — it reads the 50 newest commits on `main`'s history that descend from
the merge (`git rev-list --ancestry-path <merge>..origin/main`), so a merge commit at `main`'s
tip (for example from `git pull --no-rebase`) does not hide a green commit on its second
parent, and a first-parent commit that predates the merge is never counted. It probes at most
5 of those commits that carry a CI run, accepting one only when that commit carries at least
one check run and, in all-checks mode, carries every check that ran on the merge commit. A
candidate on `main`'s first-parent line counts as before, while one reached only through a
second parent counts only when GitHub Actions ran a `push` build of it on `main` (a PR or
`uat/**` run never tested `main`). A merge commit with zero check runs of its own (for example one
pushed together with a later commit, so GitHub ran CI only on the tip) passes through that
later commit once it carries any check run and is green. A project whose main CI is
path-filtered, with a small workflow running on every commit, should set
`main_verify_required_checks` explicitly rather than rely on all-checks mode. Every row-6 miss
built from check evidence, in either mode, names `main_verify_required_checks` as the setting
to adjust.

Close-out's DoD row 8 (deploy) probes the dashboard's `/api/health` up to 3 times, with a
5 s timeout per attempt and a 2 s pause between attempts, because the dashboard event loop
can stall for several seconds right after a close-out. The row reports `dashboard not
reachable` only when every attempt fails, and the observed text says `after 3 attempts`.

**Two fetches at the same time (PAN-7775).** All workspaces of a project are worktrees of one clone and share its refs.
When two `git fetch` run there at once, git refuses one: `cannot lock ref`. The fetches of a merge, of a new workspace and
of a review request go through `fetchAgain()` (`src/lib/git/fetch-again.ts`): 5 tries within 1.5 seconds, for this refusal
only. Every other failure is reported at once. A push is never tried again this way, because its refusal says that the
remote has moved. Use it for each new fetch whose result decides something.

Close-out's DoD row 4 (merged) check lives in `src/lib/lifecycle/verify-merged.ts`. It runs `git fetch
origin +refs/heads/<target>:refs/remotes/origin/<target>` in each required repo's checkout and compares
every ancestry, diff, and `git log` check with `origin/<target>`, never the local branch — primary
checkouts never pull `main`, so the local branch goes stale and a merged feature branch reads as
unmerged. The fetch only updates the remote-tracking ref; it never moves local `<target>`. A failed fetch
falls back first to the last-fetched `origin/<target>` when `refs/remotes/origin/<target>` resolves (text
`Checked against the last-fetched origin/<target> because git fetch origin <target> failed: <reason>`),
then to the bare local `<target>` only when no remote-tracking ref exists (text `Checked against local
<target> because git fetch origin <target> failed: <reason>`), and fails before any comparison when
neither exists (PAN-5225). The fallback assumes the merge target is a protected branch that is never
force-pushed or rewound — see D3a in `.pan/drafts/PAN-5225.md` for why that keeps the fallback
conservative. A merged GitLab MR whose head differs
from the branch tip passes under the same rule a squash-merged GitHub PR already does: when every later
non-merge commit is on `origin/<target>`, or the branch-unique delta touches only `.pan/` paths
(PAN-5209).

An epic lands in slices, so DoD row 4 is a miss for an open issue labeled `epic`, even when its PR
merged: a merged PR is one slice, not the epic landing. `evaluateDodGate` flips the row after the
other rows have read the landing evidence, with an observed text that names the epic. Only an operator
can close the epic out, with `pan close <id> --accept-merged` after its last slice lands; the Flywheel
cannot accept a DoD miss. For an open epic the merge agent still removes the stale workflow labels (`in-review`,
`in-progress`, `merge-agent`), but it adds neither `merged` nor `verifying-on-main`
(`postMergeLabelSkipReason` in `src/lib/cloister/merge-agent.ts`, `addMergedLabel: false` in
`cleanupMergedLabels`), because those labels map the tracker state to done (PAN-5279).

For an ordinary GitHub ticket the step after a merge asks GitHub once and sends one write (PAN-7541,
`src/lib/cloister/merged-ticket-write.ts`, `src/lib/lifecycle/issue-state-write.ts`): `merged` and
`verifying-on-main` on, the workflow labels off, and reopened when the merge closed it. The
reopen comes after the labels, because the close-out takes a reopen without `verifying-on-main` right
before it for that of a person. GitHub closes a ticket 1 or 2 seconds after the merge of a pull request
with a closing word. So one that was still open, and has such a pull request, is looked at once more
after 10 seconds and reopened if the merge closed it by then. Only a missing `verifying-on-main` fails the step; everything else is a
warning. After a lost connection GitHub is asked before anything is sent again. The two single steps
(`cleanupMergedLabels`, then the transition) still run for an open epic (only the first), for an issue
that spans projects, and when GitHub does not say how the ticket is now. Every status change reopens a
ticket only when it is closed, or could not be read. The step after a merge is the exception: it never
reopens what a person closed (PAN-7618).

- **What counts as closed by a merge:** the closer of the last close (`ClosedEvent.closer`) is a merged
  pull request, or a commit that came in with one. GitHub names the commit, not the pull request, when
  only the commit message has the closing word. A person, a command, a project board and a commit pushed
  without a pull request do not count.
- **A ticket you closed before its pull request merged** stays closed. It gets `merged` and
  `verifying-on-main` and loses the workflow labels, like every merged ticket. The automatic close-out
  leaves it alone, and `pan close <id>` finishes it. The same holds for one you close in the 10 seconds
  before the second look.
- **When GitHub does not say who closed it,** it is not reopened, and the server log says so:
  `[merge-agent] <issue> was not reopened: <why>`. An ordinary ticket that the merge closed is then
  found by the automatic close-out ([An issue that a merge closed](#an-issue-that-a-merge-closed-pan-7611)).
  One that spans projects stays closed.

Close-out's DoD rows 1 (review) and 2 (tests) read the issue's PR from the forge, retrying once after
1 s (`src/lib/lifecycle/dod-pr-read.ts`). A read that fails twice is a `MISS` whose observed text is
`pull request read failed on the forge after 2 attempts: <error>` — never `no pull request found`, which
now means only that the forge answered and no PR exists. A failed read is never waived by the strike
path or by tracker-closed settlement. Each failed attempt prints a `[dod-gate] … pull request read
failed (attempt n of 2)` warning. `fetchIssuePullRequest` never caches a failed read (PAN-4821).

Row 2 asks whether the tests passed, not whether every check did (PAN-7597,
`src/lib/lifecycle/dod-checks-outcome.ts`). In a project with `verification.tests: ci` the test job alone
decides, by the merge gate's own two questions (`summarizeTestChecks`, `testJobSucceeded`); one that failed,
was cancelled or skipped, still runs or is missing misses the row, also when it ended after the merge. In any
other project nobody knows which check runs the tests, so all of them count, except advisory ones. A check that
is not green and does not decide is named in the row, and so is a skipped part of the test job. The merge gate is stricter: it refuses a head with any check that is not green. When the
automatic close-out leaves an issue open, its log line and its entry on the issue give each row's reason.

When the forge answers that a GitHub-tracked issue's own `feature/` and `strike/` branches have no PR, and
branch containment shows no landing from those branches (PAN-6837: new work that landed without a PR
outranks an older closing PR, and a failed containment read stops the lookup and makes row 4 miss, even when
git ancestry passed: PAN-6841), row 4 looks for a merged PR that closes the issue by reference (`closedByPullRequestsReferences`), because one PR
can fix two linked issues (PAN-5999, `src/lib/lifecycle/dod-closing-pr.ts`). The PR must be in the issue's
repository, must not come from a fork, must have merged into the target branch, and its merge commit must be
on `origin/<target>`: the proof the closed-issue reaper demands (PAN-5979). The newest PR that passes stands
in for the missing one in rows 1, 2 and 4, and its merge commit feeds rows 6 and 8. The observed text says
`PR #<n> (<branch>) closes <issue> by reference`; a refused PR is named with its reason in row 4. Unmerged
work on the issue's own branch still makes row 4 miss. Row 5 passes with a proven closing PR, because the
post-merge step runs once, for the issue of the PR's own branch (PAN-7265). An issue with
more than one required repository gets no such lookup, since one PR cannot prove every member landed. A
lookup that fails twice, or fails on an unexpected error (PAN-6841), is a `MISS` on rows 1 and 2, never "no pull request found". Nothing outside close-out
(the merge gate, the PR tab, the reaper) uses the closing PR. Automatic close-out reads it too, to find such
issues and to count its delay (PAN-7265).

**Gathered tickets (PAN-7123, `src/lib/lifecycle/dod-gathered.ts`).** Adoption runs no Overdeck review, tests
or verification, so an issue whose every member was adopted from an existing PR settles rows 1, 2 and 3 on
one fact: each member's own PR is merged on its forge (`verifyEveryMemberPr`, the proof row 4 uses; the
pipeline journal is never read). The rows are then `SKIP`, never `PASS`, with observed text
`merged by your team; Overdeck ran no review or tests (N of N member PRs merged on their forges)`. A member
PR that is open, closed unmerged or unreadable, or a membership record that cannot be read, makes all three
rows `MISS`. An issue with even one member that Overdeck built keeps the ordinary rows. If Overdeck did judge
a gathered ticket (`pan review request`), a newest review verdict that requests changes or a `failed`
verification makes the rows `MISS`, and a passed one is named in the text. The issue's PR is read by its adopted number, never from
`feature/<issue>`. That gives row 6 the home PR's merge commit. Row 6 is `SKIP` for a gathered ticket only
when GitHub shows that the home repository has no CI: no required check, no GitHub Actions run on any commit,
and no check run or commit status on the merge commit, the home PR's head or the target branch. CI that ran
on another commit, or any answer GitHub failed to give, keeps the miss and the ticket open. Otherwise it is judged as for any issue. Only the home repository's checks are read.

Row 1 passes on the forge's `reviewDecision: APPROVED`. When the forge reached no decision — the
reviewer could not submit a formal GitHub review, so the review agent posted its verdict as a
comment — row 1 runs the PR it already read through the merge gate's reader (`getPrFacts` in
`src/lib/cloister/pr-facts.ts`) and passes when `approvalProvenAtHead` holds: the newest trusted
`<!-- overdeck-verdict: APPROVED sha=… -->` comment names the PR head. That is the same evidence
the merge door accepts, so a PR the merge gate merged on a comment verdict closes out without
`--accept-review`. A verdict comment for another commit does not pass, a forge
`CHANGES_REQUESTED` is never overridden by a comment, and the pipeline journal is not read. When
the newest trusted verdict comment requests changes, row 1 treats it like a forge
`CHANGES_REQUESTED`: tracker-closed settlement does not skip it, and the row
misses with `Overdeck verdict comment requested changes`. A failed verdict read is appended to the
observed text and the row falls back to its strike and settlement rules (PAN-5401). A strike
without an approval misses row 1 with `strike/<id> was merged without an approving review`, and
one that landed without a pull request with `so nobody reviewed it` (PAN-8472).

For an issue that is not tracked on GitHub (`ctx.github` unset) whose GitHub PR read answers "no PR",
rows 1 and 2 fall back to repo landing evidence from `src/lib/lifecycle/dod-forge-merge.ts`: the forge is
asked first for every required repo, with no ahead-count gate (unlike the Single Merge Oracle,
`assessMergeCompleteness` in `src/lib/cloister/merge-completeness.ts`, which skips the forge once a repo
counts zero commits ahead — the exact MYN polyrepo shape this fallback exists for). A repo with no merged
artifact has no branch work of its own when its branch is missing on the forge or its tip sits on
`origin/<target>`'s first-parent line; otherwise it is unlanded. A branch off that line whose three-dot
diff against `origin/<target>` is empty (`git diff --quiet origin/<target>...<tip>`) adds no changes
over `<ref>` either, so it is also no branch work rather than unlanded (`<source> adds no changes over
<ref>`, PAN-5225) — a branch whose commits add then undo their own changes has nothing left to land. A
failed fetch of the target still makes the repo unverifiable for rows 1/2: `assessRepoLanding()` never
judges landing against an unrefreshed target, even though row 4 may fall back to the last-fetched
`origin/<target>` (PAN-5209 FR-6, kept by PAN-5225 D3). Complete evidence (no unlanded or
unverifiable repo, at least one merged) makes both rows `SKIP` — never `PASS`, since no review decision or
check result was actually read — with observed text `forge merge complete: <repo list>`. A failed forge or
git read on any repo is a hard `MISS` (`forge merge evidence unavailable: <reasons>`) that no strike or
tracker-closed waiver covers (PAN-4821 applies here too). This is read-only and runs at most once per
close-out, memoized across both rows (PAN-5209).

Close-out prunes only regenerable agent-directory weight: `pending.lock`,
`*.sock`, and each `codex-home*/` entry except `sessions/`. It keeps
`state.json`, the append-only `sessions.json` index, lifecycle and activity
logs, context receipts, Codex thread IDs, and every transcript. Explicit wipe,
garbage collection, and retention remain the destructive cleanup paths.
The ceremony runs no agent-row garbage collection of its own (PAN-3968 removed
the `close-out:prune-agent-rows` step); the paths that delete `state.json` are
deep-wipe, `pan admin db gc-agents`, the startup legacy-row sweep
(`dropLegacyAgentStatesMissingRoleAsync`), review-agent purge, and swarm reset
— all of them route through `removeAgentStateDir`. Transcript retention
deletes only `*.jsonl` transcripts and keeps `state.json`.

### Close-out settings

The dashboard's **Settings → Close-out** section (`src/dashboard/frontend/src/components/Settings/sections/CloseOutSection.tsx`)
controls the `[close_out]` table in `~/.overdeck/cloister.toml` through narrow
`GET`/`PUT /api/cloister/close-out` endpoints (`src/lib/cloister/close-out-settings.ts`) —
unlike `PUT /api/cloister/config`, the write touches only the one key it is
given and never materializes the rest of the config into the file. Four keys:

- `remove_workspace` — removes the workspace worktree at close-out. Default
  **`true`** since PAN-4283 (previously `false`); the new default applies to
  every install whose file does not already set the key, not only fresh
  installs.
- `delete_feature_branch` — deletes the local and remote feature branch.
  Default `false`. The closed-issue reaper respects it too (PAN-7991).
- `auto` — automatic close-out (PAN-4547). Default `true`. The deacon's
  automatic close-out routine (`src/lib/cloister/auto-close-out-patrol.ts`)
  closes an open GitHub issue labelled `verifying-on-main` once every
  Definition-of-Done row passes, with no `--accept-*` override. It skips an
  issue with the `parked` label or an operator-paused work agent, and reads
  the pause again just before teardown (PAN-6809). It also leaves an issue open
  that a merged pull request did not finish: "Part of #n" alone, another open
  pull request, or a pushed branch with unmerged commits (PAN-7259), except a
  branch `evidence/<issue>` with only pictures and one whose content was merged
  through another branch (PAN-7453). `pan close`
  prints the same reasons as warnings and goes on. A missed
  row leaves the issue open and posts one activity entry naming the row.
  PAN-3917 had removed automatic close-out; this restores it.
  It also finds an issue that a merge closed in the last 7 days and that still
  has the label, see [below](#an-issue-that-a-merge-closed-pan-7611).
- `auto_delay_minutes` — how long automatic close-out waits, in whole
  minutes from 0 to 10080 (one week). Default `60`. The wait starts at the
  first observation of a live build that contains the merge, recorded as a
  `close-out.deploy-observed` pipeline journal entry so a reload does not
  restart it. When the deploy check does not apply to the project (the live
  dashboard serves another repo), the wait starts at the merge, so the
  close-out can come before that project deploys. A value that is not a
  number turns automatic close-out off.

The PUT endpoint takes `{ key, value }`: a boolean for the first three keys
and a whole number for `auto_delay_minutes`; any other value is HTTP 400.
See routine 16 in [Deacon-lite](PIPELINE-GATES.md#deacon-lite-eighteen-routines)
for how the routine picks issues and what it posts.

DoD row 9 ("Close-out teardown verified") always reports `pass` — a workspace
or branch kept on purpose is not a miss — but its `observed` text
(`describeTeardownObserved` in `src/lib/lifecycle/dod.ts`) says what actually
happened: `workspace kept (close_out.remove_workspace is off)`, `workspace kept
because removing it would lose work` or `workspace removed`, and `feature branch kept (close_out.delete_feature_branch is off)`
when that setting is off.

The section also shows how many closed issues still have a workspace on disk
and their total size (`GET /api/cloister/close-out/disk`,
`collectClosedIssueWorkspaces` in `src/lib/workspaces/closed-issue-workspaces.ts`),
with a "Clean up now" button (`POST /api/cloister/close-out/cleanup`,
`cleanupClosedIssueWorkspaces`) that runs `pan workspace destroy <id>` — which
also deletes the local branch — for every issue that is closed, merged, and
has no uncommitted changes. Polyrepo projects are counted in the disk line but
skipped by cleanup with the reason "polyrepo workspace — run pan workspace
destroy by hand"; destroy it by hand there.

This dashboard-triggered cleanup does not replace the **closed-issue reaper**
(`reconcileClosedIssueAgents`, run by deacon-lite every 60s): the reaper
removes the workspace of any closed issue whose branch is merged, whatever
`remove_workspace` says. It deletes the local and remote feature branch only
with `delete_feature_branch` on (PAN-7991). It
looks at an issue it already reaped again after 6 hours (PAN-5001). When nothing of
it can run, it looks at the folder first and asks GitHub at most once a day, and only
when nothing keeps the folder (PAN-7767). The
disk line and "Clean up now" are the backstop for when the reaper cannot run —
for example while `deacon.globally_paused` is set (PAN-4210) or during a
GitHub quota pause, either of which lets closed workspaces accumulate.

#### An issue that a merge closed (PAN-7611)

The pull request that finishes an issue says `Closes #n` where GitHub Issues
tracks the repository of the code (`src/lib/closing-reference.ts`, PAN-8472).
Overdeck used to write no closing word, because GitHub closed the ticket before
the step after the merge ran. That step now reopens it, so the word is safe, and
a pull request merged by hand still leaves a trace on its ticket.

GitHub closes an issue when a pull request with a closing word merges, also when
that is the pull request of another issue: the sentence "GitHub closed #7428 two
seconds after its merge" in #7609 closed #7428. The step after a merge reopens
the issue of its own pull request when the merge closed it. What it misses, the
automatic close-out finds.

- **Which ones:** closed in the last 7 days, with `verifying-on-main`, and the
  last close was done by a merged pull request (`ClosedEvent.closer`). GitHub
  names none for a close by a person or a command. Such an issue is left alone:
  no check, no label, no entry. `pan close <id>` finishes it. An issue that spans
  projects is not covered.
- **How it is judged:** like an open one. `pan close` accepts a closed issue
  without a review or tests; the automatic close-out does not.
- **What is written:** the comment with the Definition of Done and the labels. It
  is never reopened, and the reason of its close stays.
- **When:** the delay counts from its last merge, because the reaper has removed
  the workspace with the journal. The merge must be live.
- **When it is not finished:** the ticket stays closed, and one activity entry
  says why (`closed-ticket-entry.ts`). It is in "Needs you" only when a person can
  act: a missed row, a failed step, or a hold that needs a person. The page of a
  closed issue offers **Reopen**. The entry ends by itself when the issue is
  reopened, closed out or parked, 7 days after the close, and when the automatic
  close-out is switched off.

#### What a close-out asks GitHub (PAN-7465)

For an issue with one repository on GitHub, a close-out sends three requests, in
this order:

1. **The question** (`readCloseOutFacts`, `src/lib/lifecycle/close-out-facts.ts`).
   One live GraphQL query brings the issue with its labels and history, its pull
   requests, its pushed branches, the required checks and the checks of the merge
   commit. The Definition-of-Done rows and the holds judge by it
   (`close-out-gate.ts`); what they decide, and their texts, did not change. A
   part that GitHub did not answer is "not known", and its row misses.
2. **The last look** (`readLastLook`), right before anything is deleted. The
   close-out stops, with the step `close-out:last-look`, when the issue was
   reopened or got the label `parked`, when a pull request was opened on one of
   its branches (the review, feature and strike branch), when a pushed branch of
   the issue moved or appeared, and when GitHub does not answer. A pull request that is
   still open on `feature/<issue>` also stops it. The patrol looks again
   30 minutes later. The check for unsaved work comes after the last look.
3. **The write** (`close-out-write.ts`). One mutation leaves the comment, closes
   the issue, adds `closed-out` and removes the workflow labels. When GitHub
   refuses to close, the labels are put back. An issue that is closed already
   gets only its labels, and also the comment when a merge closed it and the
   automatic close-out finishes it. After a lost connection the issue
   is read, and only what is missing is sent.

A fourth request reads the checks of later commits when the merge commit lacks a
required check. A fifth looks for the origin of a later commit that is not on
the direct line of `main`. For an issue that the pull request of another issue
closes, that pull request and its checks are read apart, in two more requests.
An issue with a pushed branch
`evidence/<issue>` needs one more, which looks whether that branch holds only
pictures.

Counted over its whole life, a close-out needs one request more (PAN-7522). To
find the merge, the patrol asks the first question once, before the issue is
due, and keeps the time and the commit of the merge. When the issue is due, it
asks the question anew for its holds and hands the answer on when it is younger
than 30 seconds. When the issue is due as soon as its merge is found, one answer
serves both. The patrol finishes one issue before it starts the next.

**The clean-up a minute later asks twice (PAN-7527).** The closed-issue reaper of
the same process looks for agents, folders and branches that are left. A
close-out that judged by the question and closed the issue leaves a note in
memory for 10 minutes (`closed-out-lately.ts`): its merged pull request. A merge
is final, so the reaper does not look for it again. The rule: a kept answer may
start work, never end it. So the tracker is asked live whether the issue is
closed, once before anything is stopped (`issueClosedNow`) and once more before
anything is removed (`confirmClosedForRemoval`), and git judges at that moment
whether the branches hold a commit from after the merge. When the second answer
is not a clear "closed", the Docker stack goes on running too. Without a note, as
after a restart, after `pan close` or when a person closed the issue, the reaper
asks 4 or 5 times.

`pan close <id>` reads the state of the issue, and then asks the question once
for its warnings and for the close-out. When the person takes longer than
30 seconds to confirm, the close-out asks it anew. `--abandon` and `--residue`
print no warnings, so nothing is asked in advance.

Every other issue is read and closed as before, part by part: code on GitLab,
several repositories (also when the second one on GitHub is read-only) or member
projects, a ticket in another tracker,
`--abandon`, `--residue`, and more than 100 branches whose names contain the
issue id.

#### Before a workspace is deleted (PAN-7304)

Whatever deletes a workspace by itself asks two questions right before it
(`src/lib/workspaces/removal-guard.ts`). A check that fails is a reason to keep,
and the activity feed names the workspace that was kept, and why.

1. **Is the ticket closed?** `confirmClosedForRemoval`
   (`src/lib/cloister/issue-closed.ts`) reads the tracker that holds exactly this
   ticket, past the cache and past Overdeck's own notes. In a project that names
   Linear or Rally and has a `github_repo`, the state of GitHub issue `#<n>`
   counts only when that issue is the ticket (PAN-7293). No clear answer means
   "not closed". Close-out ends an open ticket, so it only needs an answer.
2. **Would work be lost?** `workLostByRemoval` runs `checkWorkspaceUncommittedWork`
   (below): changed and new files, precious ignored files, and commits. Without a
   merge proof a commit must be on origin, or the merge must cover it; a local
   branch does not count. `commitsLostByBranchRemoval` asks the same before
   close-out deletes the feature branch.

| Deletes | Closed? | Work? |
| --- | --- | --- |
| Closed-issue reaper (`reap-issue-residue.ts`) | yes | yes |
| The removal 3 days after the close (`finished-folder-removal.ts`) | yes, for at least 3 days | yes; and nobody uses it, and git agrees |
| The scratch folders of an issue's agents (`agent-tmp-sweep.ts`) | yes, for at least one day | no: work in a scratch folder is not looked at; but nobody uses it |
| "Clean up now" (`cleanupClosedIssueWorkspaces`) | yes | yes |
| `pan hygiene --fix-safe` | yes | yes |
| Close-out, approve and close (`teardownWorkspace`) | an answer is enough | yes, also for the branches; close-out finishes and keeps the folder |
| Clean-up of one workspace by hand (`cleanup-workspace`) | yes | yes; it answers with the reason |
| "Remove workspace" in Test stack (`POST /api/workspaces/:issueId/reap`) | no: it is asked for | yes, before any agent ends and once more after |
| Strike completion and its fallback patrol | no, the merged strike branch decides | yes; a commit must be on some branch |
| Swarm slot clean-up (`deacon-swarm-gc.ts`) | no, the merged slot branch decides | yes; a commit must be on some branch |
| An operator's reset, cancel, `pan wipe`, `pan workspace destroy` | no | no: it is asked for |

**"Remove workspace" looks, ends the agents, looks once more, and then removes** (PAN-8085). The route first asks
`whyRemovalIsRefused` (`src/lib/lifecycle/teardown-gate.ts`). A reason to keep the folder is answered with 409 and the
whole text for the person: the reason, and what to do next. Nothing is ended and nothing is deleted. Without one,
`teardownWorkspace` ends the agents and asks the same checks again (`checkTeardown`), so a file that an agent wrote
while it ended keeps the folder; the removal then counts as failed and Activity has the reason. Approve, close and
close-out have no first look: they end the agents of a finished issue also when its folder stays.

**The folder of a finished ticket goes 3 days after the close (PAN-7991).** Most
folders go right after the close. `removeFinishedFolders`
(`src/lib/cloister/finished-folder-removal.ts`) runs every hour and removes the
ones that were left, for example because of pictures in `.tmp/`. It does nothing
while the Deacon is paused or `remove_workspace` is off, and it leaves strike and
slot folders to their own clean-up. It asks in this order; the first reason keeps
the folder:

1. The tracker says that the ticket was closed at least 3 days ago. GitHub gives
   the date of the close; for other trackers the last update counts, which is
   later. A ticket that is opened again and closed again starts anew. No date is a
   reason to keep.
2. A merged pull request covers the commits (`commitsLostByBranchRemoval`). The
   answer is remembered for 24 hours, or until a commit is added.
3. No work would be lost (`workLostByRemoval`), in every repository of a polyrepo
   workspace. Ignored files under `.tmp/` pass here, because step 6 copies them; a git
   repository there does not. `pan workspace keep <id>` is a reason too.
4. Nobody uses the folder (`src/lib/workspaces/folder-use.ts`): no live
   conversation in it, no live agent of the issue, no container of its stack, also
   a stopped one, and no process that works in it. What cannot be read counts as
   use. The empty tmux server that a test left behind does not count.
5. Git would agree: only files that Overdeck wrote are untracked, nothing tracked is
   changed, and no worktree is locked. A folder that is no worktree goes only when
   Overdeck wrote every file in it. The same holds for the files beside the
   repositories when the folder of a polyrepo workspace has no `.git` (one from before
   2026-12-19), except its `.tmp/`; they are checked again right before they go. For an issue that spans projects, every member
   must also pass `checkSpanningTeardown`.
6. The tracker again, right before the removal. Then the records are copied
   (`src/lib/workspaces/kept-records.ts`, see
   [Workspaces and Projects](WORKSPACES-AND-PROJECTS.md#the-records-of-a-removed-folder-pan-7991)).
   A copy that fails, more than 200 MB or more than 5000 files keep the folder.

`git worktree remove` then removes each worktree, the innermost first, and never
with `--force`, so git has the last word. When git still lists the worktree, it
refused, and its message is the reason. When git took it off the list and could not
delete every file, Overdeck deletes the rest. After the folder go its Docker stack
with the caches (databases stay 7 days, see below), its DNS names, tunnel entries,
Hume config and ports. The branch stays, and the feed says so. Each reason is one
entry in the feed. A removal that fails after step 5 is tried again after 24 hours.

**The scratch folders of its agents go one day after the close (PAN-8087).** These are
the folders under `~/.overdeck/tmp/claude-<uid>/`, not the work folder. Work in them is
not looked at: they hold temporary files. `sweepAgentTmpDirs`
(`src/lib/cloister/agent-tmp-sweep.ts`) runs every hour and asks in this order, with
the questions about the issue in `closed-issue-scratch.ts`:

1. Is an agent of the session running? Then the folder stays.
2. Whose folder is it? A session belongs to every agent whose `sessions.json` names it.
   The rule applies only when all of them have the same issue in `state.json`. A
   conversation has none, so a folder that it owns or shares follows the 3 and 14 idle
   days. The name of an agent proves nothing.
3. Does the dashboard hold the issue as closed? This only chooses candidates and costs
   no request.
4. Does a process use the folder (`pathsInUseUnder`: working directory, program file or
   open file)? Then it stays, also when it is over 500 MB. The scan compares paths, never
   inodes, because packages are hard links. It does not see processes of other users.
5. Does the tracker say that the issue was closed at least one day ago? The date is the
   one of `readLiveTrackerIssue`, so a reopened issue starts anew. A young close is not
   asked about again before its day is over; "open", no date and an unclear answer are
   asked again after a day; the answer that a close is due counts for 10 minutes. A pass
   asks at most 50 times, and stops after the first question without an answer.
6. The processes and the running agents again, right before the removal.

When the held states, a `sessions.json` or the processes cannot be read, the one-day
rule is off for that pass, and the 3 and 14 days apply. A removal that fails is tried
again after a day. The rule has no setting; a paused Deacon stops the whole sweep.

**Deleted without a question**, because it can be made again or nobody can tell:

- `node_modules/` and the build and cache folders (`dist/`, `build/`, `target/`,
  `.venv/`, `.next/`, …), whatever they hold;
- every other gitignored file that the list below does not name: logs, uploads,
  generated code. Most workspaces hold some, so keeping them all would keep nearly
  every folder;
- the pipeline's own records and the files Overdeck wrote and nobody changed;
- the caches among the Docker volumes of the workspace's stack, and its anonymous
  volumes.

**Databases in containers (PAN-7308).** A clean-up that nobody asked for by name
(merge, close-out, reaper, slot clean-up, `pan close`, the clean-up button, **Tear
down** on the Resources page, `pan workspace reap --apply`, `pan workspace migrate`) keeps every other named volume for 7 days
(`src/lib/workspace-manager/kept-volumes.ts`). The images and mount paths of the
containers, read before the stack goes down, say what is in a volume. Only the
volume's own name or the folder it is mounted on can say "cache" (`/app/dist/media`
is none), and a word for data in either keeps it. What is not clearly a cache is
kept, and so is everything when Docker cannot be read twice.

- The date is a file per volume in `~/.overdeck/kept-volumes/`. A later clean-up
  does not move it; a close-out starts the 7 days again. A volume without a
  readable file stays. So does one whose stack names no issue, or whose issue has
  no project here: it shows "until you remove it" instead of a date.
- An hourly pass (`removeExpiredVolumes` in `hygiene-scheduler.ts`) removes what is
  due. Right before that the tracker must say "closed", no workspace folder may be
  back and no container may use the volume. If the issue is open, the folder is back
  or a container uses the volume, the date is dropped and the volume stays. The
  volume of a merged slot does not wait for its issue.
- A volume that a container of another stack mounts, or whose name is not
  `<project>_<volume>`, is never removed: another stack may use it.
- `pan close` names the volumes, their size and the date. The Resources page lists
  them with **Remove now** (`pan resources remove-kept-volume <target>`), and the
  low-disk warning names them.
- When a kept volume goes, on its date or earlier, the activity feed says which one
  and why.
- When the disk gets low, Overdeck prunes Docker's build cache by itself
  (`disk-pressure-patrol.ts`), and no volume. The warning names the kept volumes, so
  a person can remove one.
- `pan workspace destroy`, `pan workspace rebuild --wipe-volumes` and a deep-wipe
  delete every volume at once.

The reaper and the close-out also copy the records of a folder before they remove it
(PAN-7991). Before the reaper removes a folder it runs `checkWorkspaceUncommittedWork`
(`src/lib/workspaces/uncommitted-work.ts`) and keeps the folder, the branches
and the volumes on any doubt. Besides `git status` entries, it keeps the
workspace for what `git status` cannot show (PAN-5990, PAN-6006):

- A commit the merged branch does not hold, or an operation in progress
  (`unheld-commits.ts`). In a polyrepo wrapper, every commit, merge commit and
  stash entry may touch only `.gitignore` and pipeline records; a merge commit
  is judged by its diff against its first parent.
- A gitignored file that nothing rebuilds (`PRECIOUS_NAMES` in
  `ignored-work.ts`): `.env*` and `.envrc`, a database, a dump or a database's
  data folder, a key, a secrets or credentials file, local configuration
  (`*.local.*`), Terraform state, and anything under `.tmp/`. A gitignored `.devcontainer/` is inspected too.
  One exception, for the clean-up of a closed ticket only: a left-over file of a killed build of the documentation index
  (`.pan-docs-index-tmp/docs-index.<pid>.<time>.tmp.sqlite`) that was not changed for a day (`docs/index-temp.ts`, PAN-7770).
- A git checkout inside a gitignored folder (`vendor/x/`,
  `.claude/worktrees/x/`). The walk skips `node_modules/` and build and cache
  output and is bounded at 20,000 folders and 16 levels; past a bound the
  workspace is kept. A checkout found there has its git dir settled (PAN-6772)
  before any git runs in it. A worktree of the project's repository is judged
  by its commits; a separate clone is kept outright.
- A file Overdeck wrote at setup that was edited since
  (`overdeck-written-paths.ts`). Setup records the hash of the rendered `.env`
  and the agent template's files in `<workspace>/.overdeck/written-files.json`
  (`written-files-record.ts`), and the dashboard's `.env` repair refreshes its
  entry. The record only narrows the paths the project config names; an
  entry for any other path exempts nothing. A workspace without the record,
  set up before PAN-6006, keeps the older rule: those paths are exempt
  whatever they hold.

When the merge-train flag (`merge_train.enabled`, falling back to the legacy
`flywheel.merge_train_enabled`; off when neither is set, which a new installation never is; the **Merge train**
switch on the Flywheel header) is on, a merge-train reconcile pass
rebases/re-verifies ready sibling branches (PAN-1691) and normal-priority
features batch (PAN-4753, "Merge train on or off" above); with the flag off,
every ready PR merges on its own and an affected workspace is reconciled
explicitly with `pan sync-main <id>` before it proceeds through review or
merge. Outside the batch window, the UAT reconciler
(`src/lib/cloister/uat-reconciler.ts`) assembles a batch only for 2+ ready
features; with exactly one it returns `single-feature` and
builds nothing, even on a forced rebuild — unless that feature is held for
UAT (`issueHoldsForUat` in `cloister/auto-merge-eligibility.ts`: the issue's
label, then the project default, then the global flag — the same tiers
auto-merge eligibility applies), in which case the one-feature batch
assembles as before. Before any of that, the reconciler drops every feature
`mergePathOwner` (`src/dashboard/server/services/merge-path-owner.ts`,
PAN-4970) assigns to the per-PR auto-merge train from its ready set, so it
never bundles a feature the train already owns. A live batch that already
holds such a feature is invalidated with the reason "\<ID> merges through
the per-PR auto-merge train", not "\<ID> is no longer ready to merge" —
the feature is still ready, it just merges through a different path. The
reason is stored as the batch's `status_reason` ([MERGE-TRAIN.md](MERGE-TRAIN.md)).

## Deploy progress on the project row

The post-merge deploy is `pan reload` (the systemd `post-merge-deploy` unit and
`/tmp/overdeck-deploy.log` were deleted in PAN-3917, D1). While it runs, the
owning project's Command Deck row shows a deploy chip next to the CI chip
(PAN-3751): `Deploying <elapsed>` while it builds, `Deploy: approve restart`
once it waits on the restart gate, `Deploy: restarting` after approval, and
`Deploy ✗` for 15 minutes after a failure. The chip's tooltip carries the
error, the reload's log path and its last lines.

A release hold (PAN-6518) renders as a failed deploy too: the chip shows
`Deploy ✗` with the trigger `release verification · <environment>` and the
hold summary as its error until the operator clears the hold with
`pan rollout clear-hold <projectKey> --reason "…"`. A `pan reload` of the same
project takes the chip while it runs. See
[Deployed revision verification](PIPELINE-GATES.md#deployed-revision-verification-pan-6518).

`pan reload` builds `origin/main` HEAD whatever its CI state. When HEAD is a
bookkeeping commit it has no CI run (PAN-4618); it holds the same code as the
newest commit CI ran on, so the build is the same. The CI chip next to the
deploy chip shows the CI head — the newest commit CI was started for.

Nothing is stored. [`deploy-progress.ts`](../src/dashboard/server/services/deploy-progress.ts)
re-derives the projection on a 3-second server tick from runtime files that
already exist: the restart lock (`caller: 'pan reload'`, live pid), the restart
gate (a pending request whose requester id ends in that pid), the
restart-status journal (`phase: 'stopping'`, or a failure), and the reload's
stdout when it is a regular file (the composer's reload log). The owning
project is the one containing the reload's cwd, else the active dashboard
bundle's source repo. It publishes `project.deploy_changed` with `emitOnly`
when the projection changes, and the frontend reads `deployByProjectKey` from
the snapshot and those events. The frontend never polls.

### Deploy the newest green commit (PAN-7036)

`pan reload --green` builds the newest commit on `origin/main` that is both
green (its CI passed) and strictly newer, by git ancestry, than the commit
the running dashboard was built from — never the tip, which stays red,
running or cancelled while PRs merge faster than main's CI finishes. Plain
`pan reload` is unchanged: it still builds the tip whatever its CI state.

CI state comes only from the running dashboard's
[`greenCommits`](EXTERNAL-EVENT-STREAM.md) field of `GET /api/github/ci/:owner/:repo`,
never from `gh`. [`green-target.ts`](../src/lib/deploy/green-target.ts) reads
the running build (`/api/health` `buildCommit`), reads `greenCommits`, then
runs `git rev-list --topo-order --ancestry-path <running>..<tip>`: the first
commit that list prints which is also in `greenCommits` is the target. This
enforces "on `origin/main`" (a wait can name a commit never pushed there) and
"never backwards" in one command, and covers a merge commit whose second
parent, not its first, carries the green PR. The ring holds at most the
newest 20 commits with CI (`COMMIT_RING_SIZE`), fewer after a dashboard
restart when one commit has several runs, so the search looks back only that
far; the "nothing is known to have passed CI" message below says "known to",
never that nothing passed.

Three outcomes:

- **A green commit newer than the running build exists:** it is built, and
  restart approval is requested exactly as for a plain reload. Exit 0.
- **None exists, or the running build is already the tip:** nothing is built
  or restarted, no restart status is recorded, and it prints why. Exit 0.
- **The answer is unknown** — the running dashboard did not report its build;
  this checkout has no GitHub origin; the dashboard could not be asked or
  answered; the running dashboard is older than `--green` (no `greenCommits`
  field); the repository has no `ci.yml` workflow; GitHub's CI state for
  `main` has not been read yet; or the running build is not a commit of
  `origin/main` — nothing is built, a failed reload is recorded, and it
  prints the reason. Exit 1. No message or rule falls back to plain
  `pan reload`: see the one-time update below instead.
  The running build's version is read up to three times (8 s limit for each
  try, a 5 s pause between tries), so at most 34 s for each of the two checks
  (PAN-7173). A JSON answer without a version is not read again. The message
  names the cause: connection refused, no answer in time, or an answer without
  a version. The restart announcer also adds an activity feed row,
  "No green build was deployed", with the cause in its details.

`--green` is refused, before anything is built or signalled, together with
`--skip-build` (there is no commit to choose without a build) and while a
`pan dev` session owns the dashboard (`pan dev` rebuilds its own working
tree, which can hold uncommitted code, never a commit that passed CI). Plain
`pan reload` still hot-restarts a `pan dev` session.

Taking the restart lock can wait up to 20 minutes (see below). Right after it
is taken, `pan reload --green` checks its target again: the running build and
`greenCommits` are read fresh, and if the target is no longer newer than the
running build, or a CI re-run took it out of `greenCommits`, nothing is
built — it prints why, records no restart status, and exits 0. It never
rechecks after that: a CI re-run during the build or the approval wait does
not stop the deploy.

#### One-time update of a dashboard that cannot use `--green`

The first deploy of this change runs a CLI and a dashboard that do not know
`--green`, so it ships with plain `pan reload`, verified by hand instead of
by the flag:

1. Run `pan reload`. It prints `✓ Built dashboard from origin/main <sha12>`
   and waits for restart approval. The restart banner shows the same
   `build <sha12>`.
2. Run `pan ci wait main --commit <sha12>`. If that commit is a bookkeeping
   commit it has no CI run: use the newest commit below it that has one,
   because its code is the same.
3. Exit 0: run `pan restart approve`. Any other exit: do not approve, and
   leave the reload waiting. When main has a newer commit, run `pan reload`
   again: it replaces the waiting one, which restores the previous build
   (above). Then repeat step 2 for the new commit.

Never kill the waiting reload: it has already recorded its build as the
active one, and `reload.ts` has no signal handler that undoes that, so the
next `pan restart` would start the unverified build. The restart gate's one
existing exception still applies: if the running dashboard's health check
fails for 60 seconds, the restart goes ahead without approval.

### A newer reload replaces a waiting one (PAN-4888)

`pan reload` resolves its target — the tip of `origin/main`, or with
`--green` the newest green commit — before it takes the restart lock, writes
that commit (`targetSha`) and `supersedable: true` into the lock record, and
builds exactly that commit. A reload that finds the lock held runs the
protocol in [`reload-supersede.ts`](../src/lib/deploy/reload-supersede.ts).
It compares the two commits by git ancestry. When its own commit equals, or is
an ancestor of, the holder's, it is covered: it exits 0 without building and
records no restart status, so an older invocation that resumes late never
replaces a newer build. When the holder's commit is a strict ancestor of its
own, it writes its own marker, `~/.overdeck/reload-supersede/<pid>.json`,
naming the holder's pid, rewrites it every 2 seconds, and waits up to 20
minutes for the lock. Diverged history is refused with exit 2 and nothing is
replaced. A holder that is not a supersedable `pan reload` (`pan restart`, the
supervisor, `pan connect`, a reload from an older CLI) is refused with exit 2
exactly as before.

The holder checks for a fresh marker from a live writer that names its pid
before each restart-gate poll. It steps aside only after
`POST /api/restart-gate/withdraw` removes its request; the server refuses
that withdraw once an approval epoch covers the request, in the same
synchronous transition `approve` uses, so an approval is never discarded and
the holder restarts as approved instead. A holder that steps aside restores
the previous active-bundle record and primary `dist/` and removes its
generation, unless `/api/health` `buildCommit` shows the dashboard already
runs its build, in which case it keeps it. It records no restart-status
entry, so no `Deploy ✗` chip appears, and it exits 0. The first deploy of this
change still runs the installed CLI as the holder, so that one reload is
refused the old way.

### Operator restart hold (PAN-5007)

The restart gate's approval is often given by an agent conversation
(`pan restart approve`), so an operator's spoken "hold reloads" reached only
the conversation that heard it. The restart hold is the shared, durable
version of that instruction:

```bash
pan restart hold --reason "live three-machine check" [--until 2h|<ISO time>]
pan restart hold --status
pan restart release
```

`hold` writes `~/.overdeck/restart-hold.json` (mode 0600, atomic rename) with
the reason, who set it (`OVERDECK_RESTART_INITIATOR`, else `OVERDECK_AGENT_ID`,
else `OVERDECK_CONVERSATION`, else the OS user), when, and the optional expiry. A second `hold` replaces the
first. An expired hold reads as released; nothing deletes the file except
`pan restart release`. The module is
[`restart-hold.ts`](../src/lib/restart-hold.ts).

While the hold is active:

- `pan reload` refuses with exit 1 before it fetches, builds or takes the
  restart lock, and before it signals a `pan dev` session. It records a failed
  restart status (`restart hold active: <reason>`), so a held post-merge
  deploy shows `Deploy ✗` with the reason. A refused reload is not queued:
  after `pan restart release`, run `pan reload` to ship what merged meanwhile.
- `pan restart` and `pan restart --full` refuse with exit 1, `--now` and
  `--force` included. The supervisor watchdog's restart
  (`OVERDECK_RESTART_INITIATOR=supervisor-watchdog`) is exempt: it restarts a
  dashboard that is already failing, so the live links are already gone.
  `--cliproxy` and `--traefik` are not held.
- `pan restart approve` refuses with exit 1, and the server enforces the same
  rule: `POST /api/restart-gate/approve` and
  `POST /api/system/restart-dashboard` answer 409 while the hold is active. A
  request that was still waiting for approval when the hold was set keeps
  waiting until the hold is released and somebody approves it. A request that
  was already approved but had not yet claimed its restart is held too:
  `POST /api/restart-gate/claim` answers `granted: false` with the hold as
  `restartHold`, the approval stays open, and the requester keeps polling and
  prints the hold. Within about 5 seconds of `pan restart release`, or of the
  hold's `--until` expiry, it claims and restarts the dashboard with no second
  approval (PAN-5057). Every claim reads the hold file fresh; if the file
  cannot be read, the claim is refused.

The restart banner shows `Restarts on hold — <reason>` in place of the
"Restart now" button. The gate reads the hold file on every read, every
5-second sweep and every claim and publishes it as `restartHold` on the
restart-gate snapshot (`GET /api/restart-gate`, `restart_gate.changed`).

Anyone who can run `pan` as this user can set or release a hold; it is one
shared lock, not per-conversation memory. An agent must never release a hold
it did not set unless the operator asks it to. Every refusal message says so.

### Boot preflight before switchover

`pan reload` builds `origin/main` into the idle generation, then refuses to
switch if the PTY supervisor or the dashboard server bundle cannot resolve
its external packages from that generation (`supervisorDeploymentFailure`,
`dashboardServerBootFailure`; PAN-3172, PAN-3264). On refusal the old
dashboard keeps running.

The check resolves real import specifiers only: it tokenizes the bundle with
es-module-lexer, so static imports, export-from re-exports, and dynamic
imports with a literal specifier count, while a package name that merely
appears inside a comment or a string never does (PAN-4541; before this, a
JSDoc comment mentioning an unrelated word blocked every reload).

The lexer is bundled into `dist`, so the check needs nothing from
`node_modules` to run.

The `pan reload` that deploys a change runs the CLI that is already
installed, so a scanner fix protects deploys only from the next reload on.

## What This Replaces

This design supersedes the multi-actor "ship-role" pipeline removed in
PAN-1531 (an LLM agent spawned in a dedicated tmux session to rebase, run
verification, push, and flip a stored ready flag) — retired because rebase
conflict resolution is deterministic mechanical work, not something an LLM
should improvise, and the ship-role's own verification gates duplicated the
test specialists'. It was further simplified in PAN-3917 ("The Overdeck
Cut"): merge readiness is now read live from the PR/checks/forge instead of
mirrored into a pipeline record, and Deacon's patrol-driven reconciliation
of merge state was replaced by direct forge reads at the moment they're
needed.

## References

- [PAN-1531](https://github.com/eltmon/overdeck/issues/1531) — the ship-role removal
- [PAN-632](https://github.com/eltmon/overdeck/issues/632) — in-process rebase
- [PAN-1024](https://github.com/eltmon/overdeck/issues/1024) — the three-oracle disagreement bug
- [PAN-3917](https://github.com/eltmon/overdeck/issues/3917) — The Overdeck Cut; see [`THE-CUT.md`](./THE-CUT.md)
- [`src/lib/cloister/merge-rebase.ts`](../src/lib/cloister/merge-rebase.ts) — server-side rebase
- [`src/lib/cloister/merge-agent.ts`](../src/lib/cloister/merge-agent.ts) — merge-button handler and post-merge handoff
- [`src/lib/stashes.ts`](../src/lib/stashes.ts) — canonical `salvageable:` stash builder and parser
