# Merge Train

The merge train is one project's merge pipeline: everything that turns ready
PRs into commits on `main`. This page is the developer reference for the
train restored by PAN-4753: how a ready PR is routed, how batches assemble and
say why they ended, what the operator sees, and where each piece lives. The
operator-facing walkthrough is [`features/merge-batches.mdx`](../features/merge-batches.mdx);
merge mechanics after a PR is chosen are in [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md).

## Glossary

| Term | Meaning |
| --- | --- |
| **Train flag (global)** | `merge_train.enabled` in `app_settings`, read by `isMergeTrainEnabled()`. The **master switch**: off means no project batches, and every ready PR merges on its own — except in a manual-merge project, where nothing does. The Flywheel header carries it as **Merge train**. A new installation starts with it on (PAN-8474); an installation from before that keeps its value, and without one it is off. `applyNewInstallMergeTrain` (`src/lib/overdeck/merge-train-default.ts`) writes the value at the first start of the dashboard. A project without CI on `uat/**` still merges one PR at a time, after at most 10 minutes of waiting. |
| **Train flag (project)** | `merge_train: enabled \| disabled` in `projects.yaml`, read by `isMergeTrainEnabledForProject()`. `disabled` turns this project's train off; `enabled` and absent both mean "on while the master switch is on". |
| **Hold project** | A project whose policy holds merges for UAT (`projectHoldsForUat`): its `auto_merge_default` is `hold`, or it has none and the global `require_uat_before_merge` is on. Shown with the chip **Holds for UAT**. |
| **Auto project** | Any other project. Shown with the chip **Auto-merge**, or **Merges by hand** when it is a manual-merge project. |
| **Manual-merge project** | A project the per-PR scheduler never schedules and auto-promote never covers: `OVERDECK_DISABLE_AUTO_MERGE=1` is set, it is a polyrepo project whose config does not set `auto_merge_polyrepo: true`, or it is a single-repo project whose forge is GitLab (first match wins; `manualMergeReason`, `src/lib/cloister/manual-merge-reason.ts`). An opted-in polyrepo project's merge sets auto-merge (PAN-6070). Single-repo GitLab waits for a GitLab approval bound to a head (PAN-6075). The board sends the reason as `BoardProject.manualMerge`. Nothing there merges without a click: the operator promotes a batch or uses the issue page's Merge button. |
| **Issue policy** | The per-issue override carried by tracker labels: `auto-merge` (Auto), `hold-for-uat` (Hold), neither (follow the project). |
| **Merge route** | Where a ready PR goes, from `mergeRouteFor` (`src/lib/cloister/merge-route.ts`): `per-pr` (the auto-merge scheduler merges it alone after the cooldown) or `batch` (it waits for a batch). |
| **High priority** | A PR that never waits for a batch: a strike branch `strike/<id>`, or an issue labeled `critical`, `blocks-main`, `P0` or `urgent`, or both `substrate-improvement` and `bug`. |
| **Batch window** | With the train on, an auto project's batch assembles at `merge_train.batch_size` ready features (default 3) or when the oldest has waited `merge_train.batch_wait_minutes` (default 30). |
| **Ready set** | The issues whose PRs are approved, green and mergeable (`listReadyIssuesForProject`, `src/lib/overdeck/ready-set.ts`). Batches are assembled from it and the queue orders it. See [The ready set](#the-ready-set). |
| **Car** | One issue on the train: an open PR a review approved, or an issue with a live auto-merge row or merge run. |
| **Batch** (generation) | A `uat/<label>-<codename>-<MMDD>-<n>` branch merging several ready features for joint testing, stored in `uat_generations`. |
| **Live batch** | A batch with status `assembling` or `ready`. Cleanup never touches one. A `superseded` batch is listed with them until cleanup reaps it. |
| **Superseded** | A batch a newer one replaced (main moved by a code commit, or its input set changed). Since PAN-5966 promote refuses it. It stays testable: cleanup reaps it only once no UAT stack is running for it and it has been superseded for 24 hours (`SUPERSEDED_REAP_AFTER_MS`), then marks it `invalidated`. |
| **Bookkeeping commit** | A commit that touches only `BOOKKEEPING_PATH_GLOBS` (`.pan/**`, `.overdeck/memory/**`; `src/lib/cloister/bookkeeping-paths.ts`). CI's `paths-ignore` is the same list, and a test fails if the two drift. |
| **Invalidated** (voided) | A batch whose content can no longer be trusted, or one the operator voided with `pan merge void`. Cannot be promoted. |
| **Status reason** | `uat_generations.status_reason`: one sentence saying why a batch became `superseded` or `invalidated`. |
| **Voided by** | `uat_generations.voided_by`: the name of the batch whose promote voided this one. Promote writes it on every sibling it voids; it is null for any other void and for rows voided before PAN-5364. |
| **Outcome** | The merged batch the board shows in the hero slot when no live batch remains and nothing was created after its merge except voided rebuilds of its own members. |
| **Cooldown** | `AUTO_MERGE_COOLDOWN_MS` (5 minutes) between scheduling an auto-merge and merging it, the operator's window to cancel. For one PR it starts at the approval, while CI runs; a new push, or an approval withdrawn and given again, starts it again (PAN-7368, [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md#the-window-to-cancel-pan-7368)). Cancel works during it and while the merge waits for its checks. |

## The merge route rule

`mergeRouteFor({ heldForUat, trainOn, highPriority, repairsRedMain, droppedFromBatch })`.
First match wins:

| # | Condition | Route |
| --- | --- | --- |
| 1 | Held for UAT (its label, else the project default, else global) | `batch`. A hold always wins; priority never bypasses it. |
| 2 | The train is off for the issue's project (master switch, project override, or the project lacks batch CI) | `per-pr` |
| 3 | High priority | `per-pr` |
| 4 | Its open PR repairs a red `main` ([While main is red](MERGE-WORKFLOW.md#while-main-is-red-pan-7272)); a batch waits until `main` is green | `per-pr` |
| 5 | Dropped from a batch because the combined CI failed | `per-pr` |
| 6 | Otherwise (train on, normal priority) | `batch`; the batch window decides when it assembles |

The schedule door's policy check (`autoMergePolicyRefusal`), auto-merge
eligibility, `mergePathOwner` and the board all ask this one rule, so the
scheduler, the executor, the reconciler and the UI agree.

**Manual merges stay allowed.** The per-row Merge button and a batch member's
**Merge alone…** (`POST /api/merge-train/merge-next` with `issueId`), the issue
page Merge button and batch promotion are operator actions, not subject to
the route rule. In the train UI, merging a live-batch member alone first asks
for confirmation naming the batch it voids. `merge-next` refuses while the
train is off for the project, so the card hides its Merge and Merge alone
buttons then; the issue page's Merge button still merges one feature. When
the newest batch failed and no testable batch exists, the card offers
**Retry batch assembly** (a forced `POST /api/merge-train/assemble`, PAN-4598).

On the Flywheel page's Merge train rail and in Work, Merge, the
project name in a card's header opens that project's page
(`/command-deck/<name>`, its Home pane), the same page the project switcher
opens. On the project's own Home pane the name is plain text.

## The ready set

`listReadyIssuesForProject(projectPath)` (`src/lib/overdeck/ready-set.ts`)
answers for three project shapes (PAN-4753 WI-4, PAN-3657):

| Project | Rows read | Ready when |
| --- | --- | --- |
| GitHub monorepo | the cached open `gh pr list` rows | its checks are green, it is mergeable, and the row's review decision is approved; a row with no review decision at all (a repo without branch protection, such as a new standalone project) is judged by the PR's own facts, the same `readGitHubMemberReadyFacts` read a polyrepo GitHub member gets, cached per PR head for a minute (PAN-5625). A `REVIEW_REQUIRED` row costs no facts read |
| GitLab monorepo | the cached MR listing: every page of open MRs plus the newest 100 merged | the MR is open, not a draft and has no conflicts on the listing, and its own facts (`readGitLabMrFacts`: `glab mr view` plus the approvals endpoint) show a named approver, a green pipeline and mergeability (`detailed_merge_status` `mergeable`; see `cloister/gitlab-merge-status.ts`) |
| Polyrepo | every writable member repo, each with its own forge and branch prefix (`memberReposForProject`) | every open PR/MR for the issue, across the member repos, is ready by its forge's rule; a GitHub member PR with no forge review decision is judged by its own facts (`readGitHubMemberReadyFacts`: a trusted `overdeck-verdict: APPROVED` marker no older than the head commit, or a trusted standing review of the head); a member that declares `ci: none` in `projects.yaml` has its PRs' and MRs' `none` checks counted as passing (`checksPass`, `src/lib/cloister/member-ci.ts`, PAN-5637; GitHub members, whose listing reads an empty check rollup as `pending`, through `withCiNone`, #6830); `red` and `pending` still block |

The merge gate (`evaluateMergeReadiness`, `src/lib/cloister/pr-facts.ts`) applies
the same `ci: none` waiver to facts read from such a member, so the ready set
and the gate agree. Admission to the ready set is not the same as merging:
the batch promote checks each member again (see "Promote member check" below).

A GitHub row judged by its own facts (`readGitHubMemberReadyFacts`) counts a
trusted standing review of the head only when the reviews, their authors'
account types and the Overdeck identity (the `gh` user or the App bot) each
such review needs all read. If one of those reads fails, the facts carry an
`error`. The ready set then throws `ReadySetUnavailableError` and skips the
tick, and the failed read is not cached. A head that moved between reads is
not an error: the row is not ready until the next tick reads the new head
(PAN-6694). The polyrepo merge-set gate reads the same facts, so its refusal
names the failed read.

GitLab's list endpoint carries no `approved` and no `head_pipeline`, so a
GitLab row is never ready from the listing alone. Each MR's facts come from a
shared cache that reads an MR again when its row changes, a running pipeline
every minute, and an unchanged MR after 15 minutes (PAN-6908; see "When an open
MR is read again" in [PIPELINE-GATES.md](PIPELINE-GATES.md)). The reads are
spread to stay under GitLab's limit, so after a restart the set can be
unavailable for about three minutes, until every MR that could merge has been
read once. A GitLab or polyrepo read
that fails throws `ReadySetUnavailableError`, and an unread approval is never
an approval. The reconciler then skips the tick instead of reading an empty
ready set, which it would treat as authoritative and use to invalidate the live
batch. The queue route reports the project's error instead.

The listing read is `readRepoMergeRequests` (`src/lib/overdeck/gitlab-mr-listing.ts`, re-exported from `derived-issue-state.ts`),
cached for 30 seconds per repo path. The open side is the one listing every
reader shares (`src/lib/overdeck/gitlab-mr-rows.ts`, PAN-5824): the ready set,
the derived state, the merge gate's PR facts, pipeline membership and agent GC.
The newest 100 merged MRs are read again only when an MR leaves the open
listing, and otherwise every 5 to 10 minutes, one repo every 30 seconds
(PAN-6908). It calls `glab api
projects/:fullpath/merge_requests`, never `projects/:id`: glab expands `:id`
with an extra API request, and GitLab.com limits each user to a burst of 100
requests a minute on the free plan, shared with every agent's `glab`. Over that
limit glab exits with `glab: HTTP 429`, and every GitLab call pauses (see
"GitLab rate limit" in [PIPELINE-GATES.md](PIPELINE-GATES.md)). The first failure of a streak logs
`[mr-listing] <repo>: GitLab MR listing failed: <glab's error>`, and the first
success after it logs `[mr-listing] <repo>: GitLab MR listing read again`
(PAN-5680). The derived state reads a polyrepo issue's MR from its member
GitLab repos in the merge gate's order (`gitLabMrSources`, using
`gitLabReposInOrder` from `src/lib/project-repos.ts`), never from the polyrepo
root, which is not a git repo. It returns an open MR from any member repo
before a merged one, so a polyrepo merge that stopped partway still derives
as not merged and its retry can resume. The issue derives `ready` only when the
approval answer is `true` at every open writable member MR's head
(`openHeads`, #6818), looked up by MR URL because two member MRs can share a
commit (#6832).

The approval refresher's `listOpenPullRequestsForProject` and the Flywheel
strike lookup's `readStrikePrFromListings` read a polyrepo project the same
way: through `src/lib/overdeck/project-pr-listing.ts`
(`projectListingRepos`, `listProjectPullRequests`), which lists every
writable member repo with its own forge and branch prefix and never the
wrapper root (PAN-5789). The refresher judges each GitHub member row by its
own PR URL with `evaluateMemberPrApprovalAtHead`, not the one-PR merge gate,
and answers are kept per PR (PAN-5794). A GitHub member row with no forge
review decision is a candidate when its own facts approve it, the rule the
ready set uses (#6817). A GitLab member row's answer is recorded from the MR's
own facts (#6818).

Every cached GitHub listing (`src/lib/overdeck/pr-listing.ts`) names its
repository with `gh pr list --repo` (PAN-6813). With only a cwd, `gh` in a fork
checkout that has an `upstream` remote lists the upstream's PRs.
`gitHubRepoForListing` (`src/lib/overdeck/github-listing-repos.ts`) picks the
repository: a single-repo project's `github_repo`, else the checkout's `origin`.
A polyrepo member always uses its own `origin`, because the project's one
`github_repo` names at most one member. A checkout with no `origin`, or one not
on github.com, keeps `gh`'s own choice. A failed `origin` read fails the listing.

The remaining GitHub readers follow the same rule (PAN-5791). Before it, each
ran `gh pr list` at the polyrepo wrapper root, logged `[pr-cache] <root>: open
PR listing failed: fatal: not a git repository`, and read the project as
having no PRs:

| Reader | What it reads for a polyrepo project |
| --- | --- |
| Derived issue state (`loadIssueStatesForProject`, `getDerivedIssueState`) with a GitHub project forge | Each GitHub member repo's listing once per batch (`loadGitHubMemberPrsForIssues` in `src/lib/overdeck/github-member-prs.ts`), in `gitHubPrSources` order: writable members first. It applies the GitLab rules above: an open PR in any member beats a merged one, several open PRs report the first one's identity with the worst checks and are mergeable only when every one is, changes requested on any member PR wins and the issue is approved only when every member PR is, the issue derives `ready` only when the merge gate's approval answer is `true` for every writable member PR at its head (`openHeads`, looked up by PR URL, since two member PRs can share a commit, #6832), a `ci: none` member with no checks passes, and a member whose listing failed rules out the merged answer. On either forge, when another member has an open PR or MR, a writable member whose listing failed leaves the issue's `mergeable` unknown (`null`), so it never derives `ready` (#6830). |
| Pull-request sync, substrate stats and `GET /api/merge-train/auto-merge` | The raw `gh` rows of every GitHub member repo (`readProjectGitHubRows` in `project-pr-listing.ts`). For pull-request sync, one failed member read fails the whole listing, so "failed" is never read as "no PRs" and the project backs off. Substrate stats and the auto-merge route read a failed listing as an empty one, as they did for a single-repo project. Pull-request sync never matches a conversation on any member's default branch. |
| Strike review (`dispatchStrikeReviews`) | Nothing. Strikes are single-repo, so a polyrepo project is skipped and the skip is logged once per process. |

The scheduler (`listMergeSetCandidates`), the batch window
(`batchWindowAppliesToProject`), the merge path owner (`mergeSetPrOf`), the
board and the ready set already read member repos. A project whose forge
resolves to GitLab still derives its state from its GitLab members only; a
GitHub member PR of such a project is read by the ready set, the board and the
merge-set gate, not by the derived state.

A polyrepo GitHub member row is judged on the listing alone when GitHub
reported a review decision (`approved` or `changes-requested`) — most member
repos leave branch protection off, so this read runs for the common
undecided, open, green, mergeable row (PAN-5638). It is cached per
`<repoPath>|<number>|<headSha>` for a minute (a GitLab member MR's facts are
kept per MR instead, and read again when its row changes), and a failed read throws `ReadySetUnavailableError` rather than
answering "not ready". That includes a failed identity read behind a
bot-posted verdict marker: the facts carry an `error` and are not cached
(PAN-6710). The merge-train board reads a polyrepo car's member PRs and MRs
through these same caches (`readMemberPrFacts`, PAN-5641); see
"Cars" under [The board read model](#the-board-read-model).

A polyrepo root is not a git repo, so its queue is ordered per member repo by
`orderPolyrepoQueue` (`src/dashboard/server/services/polyrepo-queue.ts`).
`GET /api/merge-train/queues`, `POST /api/merge-train/merge-next` and the
reconciler share it. A member repo whose refs could not be refreshed throws
`PolyrepoRefsUnavailableError`, never a shorter queue.

### Polyrepo members are pinned to their reviewed heads

A polyrepo batch lands each member only at the heads its review approved
(PAN-5786). The record is the dashboard server's (`review_run_records` in
`overdeck.db`, read through `reviewedHeadsForMerge`), the same one the
per-issue merge route reads; see "Polyrepo reviewed heads" in
[REVIEW-AGENT-ARCHITECTURE.md](REVIEW-AGENT-ARCHITECTURE.md).

- **Build.** The reconciler's polyrepo ready set passes through
  `pinReadySetToReviewedHeads` (`src/dashboard/server/services/uat-reviewed-heads.ts`).
  A member whose record refuses (no approval, an unproven one, a newer review
  round), or one of whose repos' pushed branch (`origin/<branch>`) is not an
  accepted head, is left out of the batch with the reason `needs re-review: …`,
  for example `needs re-review: api's branch at 9f1c… is not its reviewed head
  2b7e… plus bookkeeping-only commits and clean merges of main: commit 9f1c…
  changes src/app.ts, …`. The reason is logged and posted to the activity feed
  once per member and reason. The other members proceed.

  An accepted head is the reviewed head, or (PAN-5926) the reviewed head
  followed only by what the per-issue merge door accepts: commits that touch
  only review-free bookkeeping paths (`.pan/**` such as a continue-file
  commit, but not `.pan/skills/`, `.pan/skill-overrides/`, `.pan/context/` or
  `.overdeck/memory/`, which `REVIEW_REQUIRED_BOOKKEEPING_PREFIXES` in
  `src/lib/cloister/bookkeeping-paths.ts` still sends to review) and clean
  merges of the target. The check is the door's own
  (`doorMergeChainCheck` in
  `src/dashboard/server/routes/workspaces/polyrepo-member-update.ts`), run in
  the project's member checkout. A git failure during the check skips the
  reconcile tick, the same as a pushed head that cannot be read, so an outage
  never drops a member.

  Each kept contribution carries `reviewedSha`, the pushed head that passed
  the check, and assembly merges that commit by SHA (`mergeBranch(branch,
  sha)`), so a push after the check cannot change what lands. The pin is the
  pushed head, not the reviewed SHA, because the reconciler compares the
  member anchor assembly stores with the branch head it reads live; a
  reviewed-SHA pin under a branch with bookkeeping commits would read stale on
  every tick. A left-out member returns to the ready set once a new review
  records its heads, which rebuilds the batch.
- **Promote.** See "Promote member check" below.

The batch window and auto-promote still apply only to GitHub monorepo auto
projects (`batchWindowAppliesToProject`). A GitLab or polyrepo project batches
on today's terms: the batch assembles at once, and the operator tests and
promotes it.

### Polyrepo merge sets

With the train off (or for a high-priority feature), a polyrepo issue merges
on its own like a single-repo PR (PAN-6070), but only in a project whose
config sets `auto_merge_polyrepo: true`. It is off by default, so no existing
project starts to merge by itself. Without it the scheduler
skips the project (one log line), the merge-set gate refuses, and the board
shows **Merges by hand**. The per-PR scheduler lists every
member repo on its own forge (`listMergeSetCandidates` in
`auto-merge-scheduler.ts`); if any member's listing cannot be read, the whole
project gets the "PR listing unavailable" skip and nothing in it is scheduled.
A draft, a conflict or failing GitHub checks on any member drop the issue,
naming that member.

The merge-set gate (`evaluateMergeSetGate` in
`src/dashboard/server/services/merge-set-gate.ts`) judges every active member:
the server's reviewed heads are read first, then the door's own member
preflight (`resolveMergeSetMembers`), then each member's forge facts (open, not
a draft, approved by its forge, checks passing, mergeable) and
`polyrepoMergeStart`, which pins the member to its reviewed head. One member
that is not ready holds the whole issue. A GitLab member needs a head pipeline
that ran on its head. A head pipeline that is `manual` or `skipped` (green for
the board and a manual merge) holds it, unless the member declares `ci: none`.
A pipeline that ran on an older commit than the MR head always holds it,
`ci: none` or not (a merged-results or merge-train pipeline, which runs on a
merge ref, is exempt). The door's readiness wait and the GitLab merge's own
wait read `manual` and `skipped` as pending for an automatic merge too
(`requirePipelineRun`), except on a `ci: none` member. A member with a failed
browser UAT at its head blocks when UAT is required, as in the one-PR gate. A
member whose source branch is gone with no merged PR/MR found, but whose
reviewed head its target does not contain, holds the whole set. A merged PR/MR
found by branch name alone (the member has no stored link) counts only when
the member's reviewed head is an ancestor of that PR/MR's head; an earlier
merge on the same branch name reads as no merged PR/MR found (PAN-5994, see
"Single Merge Oracle" in [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)). The scheduler, the schedule door and
the executor reach it through `automaticMergeGate` /
`automaticMergeEligibility`; every other issue still gets the one-PR gate.

The row's `head_sha` is the merge-set head, `sha1(anchor)` of the reviewed
anchor (40 hex), and its `pr_url` is the set's stable artifact: the first
member by `mergeOrder` that has an artifact, landed or not
(`mergeSetPrimaryArtifact`). Neither moves when a member lands. The merge-set
head changes only when a review approval records different member heads (a
new approval of the same commits records the same anchor, so the same head).
So a failed automatic merge, including one that landed some members before
another failed, stays failed until the reviewed commits change; until then the
operator merges it by hand. A blocked one re-arms when the gate passes again.

By default every member needs the approval of its forge, because the server's
record of the review only restricts a merge. A GitHub
member's verdict marker stops counting once the PR head is newer than it, and
the door's own target merge makes such a commit. So an automatic attempt that
pushed a target merge must land it in the same run: it waits (up to 15
minutes) for the pushed head's checks, while an attempt that pushed nothing
checks readiness once and defers if a member is pending, so it does not hold
the executor's tick. If a pushed head's checks outlast the wait, or the
attempt stops for another reason (deferred or retryable), the next gate read
says `<repo>: PR is not approved` and the row blocks until a new review.

With the train on, a normal-priority polyrepo feature still routes to a batch,
and a polyrepo batch is never auto-promoted, so it waits for the operator.

## Batches and their status reason

A batch moves `assembling` → `ready` → `promoted`, or ends `superseded`
(then `invalidated` once cleanup reaps it), `invalidated` or `failed`. Only a
`ready` batch can be promoted (PAN-5966): the promote route and the board's
Merge batch button both refuse every other status. Every write of `superseded` or `invalidated` stores
`status_reason` in the same update:

| Writer | Reason |
| --- | --- |
| Engine supersede (`uat-generation-engine.ts`, `uat-polyrepo-engine.ts`) | `replaced by <name>` |
| Promote (`uat-promote.ts`), for every other live batch | `<name> was merged to main`, and sets `voided_by` to `<name>` |
| Reconciler (`uat-reconciler.ts`, `isStale`) | `<ID> was merged on its own, outside the batch`, `<ID> is no longer ready to merge`, `<ID> branch gained commits`, or `<ID> merges through the per-PR auto-merge train` |
| Reconciler, train off (`staleWhileOff`) | `<ID> was merged on its own, outside the batch`, `<ID> has no open PR or MR any more (closed or merged)`, `<ID> had changes requested`, or `<ID> branch gained commits` (`… in <repo>` for a polyrepo member) |
| Cleanup of a superseded batch (`cleanupUatGenerations`) | its replaced-by reason plus `; cleaned up: a superseded batch can no longer merge` |
| Operator void (`pan merge void`, `uat-generation-void.ts`) | `voided by the operator: <reason>`, or `voided by the operator` without one |
| Auto-promote drop or dissolve (`batch-auto-promote.ts`) | the drop reason, e.g. `combined CI failed on <name> (<checks>); <ID> merges on its own` |

The "merged on its own" reason needs to know which members merged. The
reconciler's optional `mergedIssueIds` dep answers it with
`mergedIssueIdsForProject` (`ready-set.ts`): the merged rows of the same
listings the ready set reads, from any member repo in a polyrepo project. It is
read once per tick and only while a live batch exists. If that read fails, the
less specific "no longer ready to merge" reason is used. The generations payload and the board carry `statusReason`
and `voidedBy` (invalidated batches only).

### How the board shows the chain

The board payload (`getUatGenerationsPayload(root, { board: { now } })`, which
calls `selectBoardChain` in `uat-board-chain.ts`) scans the newest 50 batches.
It drops voided batches whose `updatedAt` is older than 24 hours, merged
batches whose merge time (the latest repo `promotedAt`, else `updatedAt`) is
older than 24 hours, and failed batches older than 24 hours unless the failure
is the newest row. Live batches stay at any age. It keeps at most 10 batches,
newest first, and always appends the newest merged batch that survived the
age filter. No row is deleted: the database keeps the full chain, and
`/api/merge-train/generations` still returns the plain newest 10.

The card (`batchSections.ts`) then groups the chain:

- **Hero.** The live batch, else the **outcome**: the merged batch with the
  latest merge time, shown as "merged to main · <sha7> · <ago>", but only when
  no other batch was created after that merge except voided rebuilds of its
  own members. Creation time is used because stack start/stop and record heals
  move `updatedAt` on unrelated batches. A newer failed batch means no
  outcome, so Retry batch assembly stays offered.
- **Folded rebuilds.** Voided batches whose `voided_by` names the outcome are
  one line under it, "2 rebuilds voided when this merged: …", with **show**.
- **Covered voided batches.** A voided batch whose members all merged in a
  later merged batch is behind one "N voided batches whose features all merged
  later" line with **show**.
- **Identical runs.** Two or more consecutive voided batches with the same
  members are one row, "8 rebuilds voided, <oldest> to <newest>, same members".
- **Cap.** Three older rows show, then **show N more**; a failed batch is never
  hidden by the cap.

Superseded and failed batches are never folded, covered or collapsed, and
every voided batch stays reachable through a **show** control.

### When a batch is rebuilt

Each tick, the reconciler assembles a new batch only when no `ready` batch
answers the ready set (a superseded batch never answers it, since it cannot
merge). A ready batch answers it when its members, held-out
features and branch heads match the ready set, and its base is still main's
head. Main moving past the base counts as no change (PAN-5356) when all
three of these hold:

- the base is an ancestor of main;
- every commit between them is a bookkeeping commit, checked per commit with
  renames split, so a code change and its revert still count;
- none of those commits touches a file the batch changes.

The third rule keeps a kept batch promotable: promote refuses as
`stale-base` when main's new commits overlap the batch's files, and the
reconciler would never rebuild a batch it kept. The check
(`isBookkeepingOnlyBaseMove` in `uat-generation-deps.ts`) runs for monorepo
projects only. A polyrepo batch, a failed check, or any other main move
rebuilds the batch as before. Bookkeeping-only churn also leaves a recent
failed assembly's 10-minute backoff in force. When the batch merges, the
bookkeeping commits come in with it.

Before this rule, a writer pushing bookkeeping commits every one to three
minutes rebuilt the batch each time. No batch lived long enough for its
roughly 25-minute combined CI to finish.

### Cleanup

`cleanupUatGenerations` (`uat-generation-engine.ts`) reaps exactly the
statuses in `CLEANABLE_STATUSES`: `superseded`, `invalidated`, `promoted` and
`failed`, each once (`cleaned_at` marks it done). An `invalidated`, `promoted`
or `failed` batch is reaped on the next tick. A `superseded` batch is reaped
only when no UAT stack is running for it (`stack_started_at` is null) and its
`updated_at`, the supersede write, is at least 24 hours old, so a batch an
operator is testing keeps its stack. For each batch it reaps, cleanup stops the
UAT stack, removes the `workspaces/uat-*` worktree (per member repo in a
polyrepo project, then the wrapper folder) and deletes the `uat/*` branch
locally and on origin. It never touches an `assembling` or `ready` batch, or a
batch a promote is merging. Two guards in
`uat-generation-deps.ts` refuse anything else before git runs:
`safeBranchName(…, 'uat')` accepts only `uat/<name>`, so a `feature/*` branch is
never deleted, and `safeGenerationWorktreePath` accepts only a `uat-*` folder
under `workspaces/`, so a `feature-*` workspace is never removed. Every cleanup
git call has a 60-second timeout (`CLEANUP_GIT_TIMEOUT_MS`). A step succeeds
only when git succeeds or says the target is already gone (`removeOrAlreadyGone`:
"remote ref does not exist", "branch … not found", or git's exact LC_ALL=C line
`fatal: '<path>' is not a working tree`). Any other failure, including a
timeout, leaves `cleaned_at` unset, so a later tick retries and no origin
`uat/*` branch is silently leaked. A failed attempt backs that batch off
(PAN-5995): `cleanup_attempts` counts the failures and
`cleanup_next_attempt_at` holds the next try, 1 minute after the first failure,
doubling per failure, capped at 1 hour (`cleanupBackoffMs`). A success clears
both. Neither write moves `updated_at`, so a failing cleanup never restarts a
superseded batch's 24-hour grace period. A failed stack teardown skips that
batch's worktree and branch removal for the tick, so the worktree is never
removed under a running `compose down`. For a polyrepo batch, a member repo
the batch never recorded (a failed assembly) has its leftover
`<wrapper>/<repo>` worktree removed before its branch is deleted. That sweep
refuses to run when any such repo key is not one plain path segment (it
contains `/`, `\` or `..`), so a key can never reach outside its own
`workspaces/uat-*` folder. Stack teardown in
the reconciler and in cleanup is bounded at 120 seconds
(`UAT_TEARDOWN_DEADLINE_MS`), below compose's own 300-second cap.

**Promotes in flight.** `promoteUatGeneration` marks its generation in an
in-process set (`uat-promote-inflight.ts`) for its whole run. The reconciler
neither stamps nor invalidates a marked generation, cleanup does not reap it,
and the void verb refuses it, so promote's final `promoted` write never
overwrites a void.

**Partially promoted batches (PAN-5995).** The in-process set is lost when the
dashboard restarts. A polyrepo promote publishes one member repo at a time and
stamps each repo's `promoted_at` as it lands, so the durable record of a
half-finished promote is a batch that is not `promoted` but has at least one
repo with `promoted_at` (`isUatGenerationPartiallyPromoted`). Whatever the train
setting or the departure evidence, such a batch is never invalidated by the
reconciler, superseded by a new assembly, voided by another batch's promote or
by `pan merge void` (409), or reaped by cleanup. While a `ready` one exists the
reconciler assembles nothing for the project, even when forced (action
`partially-promoted`); the hold lifts once the row reads `promoted`. The
reconciler logs it and the board shows it as "partially promoted: resume
promote".

To finish it, merge the batch again. The normal member gate cannot pass: a
member whose repo already landed reads as merged and leaves the ready set. So
for a partially promoted batch, and only for one, `uat-promote-members.ts`
replaces that gate, and the promote checks the rest:

- every stamped repo is confirmed merged on its target (`findLandedMerge`
  finds a merge containing the `uat/*` head assembly recorded; a current tip
  that differs from that head, a rewritten branch, never counts as landed, and
  a repo with no recorded head cannot be proven, so the resume refuses);
- every pending repo's `uat/*` branch on origin is still at the head assembly
  recorded (`uat_generation_repos.head_sha`, PAN-5995; a row without one is
  refused);
- in every pending repo, each member's PR or MR is open, has no changes
  requested (GitHub `CHANGES_REQUESTED`, GitLab `requested_changes`), and is
  at the head the batch bundled. A PR that is no longer open passes only when
  its repo already landed without its stamp (`findLandedMerge` finds the merge:
  a push the remote accepted before a crash or a timeout). Promote's recovery
  then stamps that repo before anything else runs;
- a member with work in a pending repo still lands only at the heads its
  review approved (the PAN-5786 reviewed-heads check, which reads review
  records rather than the PR). The merge gate (approval and CI per PR) and
  the ready-set check are not used: they judge PRs the landed repos merged;
- each pending repo's target is unchanged over the batch's files and the
  trial merge is clean (the normal phase A checks).

Any failure refuses with the reason and publishes nothing. Otherwise the
promote skips the stamped repos, lands the rest, finalizes the batch and runs
the normal per-member post-merge path. The reconciler never stamps a
partially promoted batch `promoted` on containment evidence, even when every
repo landed: the resumed promote finalizes it, so post-merge runs.
`uatBranchHead` fetches the `uat/*` ref before it reads it, and the trial merge
merges that verified SHA, not the ref name, so a fetch in between cannot swap
what lands. A batch assembled before PAN-5995 has no recorded head, so its
resume is refused.

If a partially promoted batch cannot be resumed (a remaining PR was closed for
good, a target moved over the batch's files, the `uat/*` branch moved), the
operator abandons it: `pan merge void <generation> --abandon-partial --reason
<text>` (see "Voiding a batch"). Nothing else ends a partially promoted batch.

### When the train is off

Turning the train off stops new batches; it does not freeze the existing ones
(PAN-5966). The 60-second tick (`runUatTrainReconcileAllProjects`) visits every
tracked project. For a train-off project it reads only the database until a
live batch or an uncleaned terminal batch exists, so an idle project costs no
forge or git read. With a live batch it runs the reconciler with
`isEnabled() === false`, which:

- stamps a batch whose branch is contained in main `promoted`;
- invalidates a batch, and stops its stack, only on positive evidence that a
  member left it. A member in the ready set right now is never departed
  (PAN-5995: checked before the merged-ids evidence, so an older merged PR on a
  reused `feature/<id>` branch cannot void it). Otherwise: the member merged outside the batch, its PR or MR is no
  longer open, changes were requested, or its branch head moved
  (`departureEvidence`, `uat-departure-evidence.ts`, reading the same cached
  listings as the ready set). A member that is merely not ready right now
  (GitHub `mergeable` unknown after main moved, GitLab `checking` or
  `ci_still_running`, a CI rerun) keeps the batch, because nothing rebuilds a
  batch while the train is off. So does a head that cannot be read (`unknown`,
  or a polyrepo anchor with a `<repo>@unknown` segment), and a PR missing from a
  GitHub open listing at its 100-row cap, which may be truncated;
- runs cleanup, then returns `disabled`. It never assembles, even when
  `POST /api/merge-train/assemble` forces it.

Per-PR ownership is not consulted while the train is off. With the train off
every normal feature reads as per-PR owned, so asking would void every live
batch the moment the train was switched off. A member the per-PR scheduler then
merges leaves the ready set, and the batch is invalidated with the "merged on
its own" reason. An unreadable GitHub PR listing skips the tick; it is never
read as an empty ready set.

A failure that lasts is logged once, not at each pass (PAN-7746,
`uat-train-failures.ts`): once per project and reason, again after 24 hours, and
once when it ends. The memory of it is in the server process, so a restart logs
it once more. An unreadable ready set reads
`[uat-train] the merge train skips <key>: <detail>`, and its end
`[uat-train] the merge train reads <key> again`. The line keeps the project's
registry key: `dashboard.log` stays on this machine, and telemetry sends no text
of an error.

One folder counts as having no pull requests: a registered folder that is not a
git repository, whose project names no `github_repo` and no `gitlab_repo` and is
not a polyrepo. Every other listing that cannot be read stays unavailable,
because an empty ready set would void live batches.

### Voiding a batch

`pan merge void <generation> [--reason <text>]` posts
`POST /api/merge-train/generations/:name/void`. The route is operator only: it
has no row in `route-scopes.ts`, so it keeps the `admin` scope that no agent
token holds. It voids a `ready` or `superseded` batch: the row becomes
`invalidated` with the reason as its status reason, an activity entry journals
the void, and the UAT stack teardown is attempted (the answer waits at most 120
seconds and reports `stackTeardown: done | failed`; cleanup retries a failed
teardown). The journal entry is written before the teardown. Voiding a batch that is
already `invalidated` succeeds and changes nothing (`alreadyVoided: true`), so
a retry after a lost answer is safe. It refuses an `assembling` batch, because
the engine's final write would overwrite the void; a batch a promote is
merging, for the same reason; a partially promoted batch (PAN-5995), whose
promote must be resumed; and a `promoted` or `failed` batch.

`--abandon-partial` (PAN-5995, needs `--reason`; body `{ abandonPartial: true,
reason }` on the same admin-only route) is the operator's exit for a partially
promoted batch that cannot be resumed. It never reverts a landed repo and
never touches a target branch. It writes the activity entry first and is
refused (503, nothing changed) when that write fails, since the entry is the
record of what was left landed. The row then becomes `invalidated` with a reason
naming the landed and the unlanded repos; the landed repos keep their
`promoted_at` and merge SHA rows as the record. An `invalidated` row no longer
counts as partially promoted, so the assembly hold lifts, and cleanup reaps
the batch's `uat/*` branches and worktrees like any voided batch. The activity
entry says it was abandoned and what landed. The next tick's
cleanup removes the worktree and branches, whether the train is on or off.
With the train on, that same tick may assemble a fresh batch from the features
that are still ready: a void retires that tree, and does not hold the
features back. Nothing in the system calls it on its own.

## Strikes

A strike PR (`strike/<id>`, from `pan strike`) is high priority, so it never
batches; batches stay feature-only. Each open strike with green checks gets
one expedited (quick-mode, single-reviewer) review per head
(`strike-review.ts`). An approval is a head approval, so the scheduler
schedules the strike per-PR (`pending_auto_merges.kind = 'strike'`) and the
executor merges due strike rows before due feature rows. A
CHANGES_REQUESTED verdict stops the strike, and the reviewer's `summary` is
journaled for the strike lane. A strike held for UAT is never scheduled: it
waits for the operator's strike Merge button,
`POST /api/merge-train/strikes/:issueId/merge` (PAN-4750), the only merge
that does not require a head approval. The full flow is in
[MERGE-WORKFLOW.md](MERGE-WORKFLOW.md) ("Strike PRs: expedited review and
auto-merge"). The board shows each open strike's state: checks running, bot
review running, flagged by review (with the reviewer's summary), waits for
UAT, merging next (scheduled), merging, failed, blocked, or approved.

## The board read model

`GET /api/merge-train/board[?project=<key>]` (`getMergeTrainBoard`,
`src/dashboard/server/services/merge-train-board.ts`; types in
`merge-train-board-types.ts`) returns everything one `MergeTrain` component
renders, per project: identity (repo, forge, polyrepo members), the effective
flag and the project override, the mode, the cooldown, the batch window
(waiting count and when the next batch assembles), cars, strikes, batches with
their status reason, and up to five recent merges. An unknown `project` is a
404.

**Cars.** Candidates are picked without a forge read: an open `feature/<id>`
PR whose listing row has a decided review, whose head has a cached gate
answer, or whose workspace journal has a `review.verdict` entry (the leg that
finds marker-approved PRs: `reviewDecision` is empty without branch
protection); an issue the scheduler's last pass left unscheduled; an issue
with an active or problem `pending_auto_merges` row from the last 7 days; or
an issue with a merge run. Only candidates read PR facts,
through the 60 s cache the merge gate and the approval refresher already fill.
State, first match wins: `merging` (a run in flight, meaning `queued`,
`merging` or `verifying`, or a `merging` row), `failed`
(a failed run, a failed row at the current head, or the journal's last merge
outcome), `blocked` (any blocker, or a `blocked` row), `cooldown` (a `pending`
row; carries `mergeAt` and the row id for Cancel, and in `notes` the checks it waits
for, which the pill shows once `mergeAt` is over), `held` (batch-routed, in
the ready set, not in a live `ready`/`assembling` batch), `ready`. A member of
a live batch carries `liveBatch`; the UI shows it inside the batch, not as a
row. `readyAt` is the D4 ready-since clock (newest check completion on the
head), shown only once the PR is approved; it is null while any check on the
head is still running, and ignores a `0001-01-01` zero-time `completedAt`
that `gh` reports for a check that has not finished (PAN-6130) — without
either rule a still-running head could report a stale, arbitrarily old
`readyAt`. A car's (and strike's) title is the PR title with its issue-id
prefix stripped (`PAN-1: Fix x` or `[PAN-1] Fix x` → `Fix x`), falling back to
the issue title when the PR has none, and to the bare issue id when neither
is known — pipeline PRs are opened titled with the bare issue id, so the
board never shows it twice. A ready car the scheduler skipped
carries "Not scheduled: <reason>" in its notes (PAN-4772); a project the pass
skipped whole (PAN-5036) carries it in the card's `notices`. While a cancel holds
the open PR, the car or strike carries `autoMergeCancelled` (`by`, `at`), and the
row shows it with **Schedule again** (PAN-7352). `by` is `cancelled_by`:
`operator`, or the id that `pan merge cancel` sent in `x-overdeck-sender`
(`auto-merge-canceller.ts`).

A polyrepo car never reads `getPrFacts` (PAN-5641). That read finds one PR
per issue through the project's `github_repo` or its GitLab members, so it
cannot see a GitHub member PR of a Linear-tracked project, and no such car
ever reached the board. Instead the car reads each of its open member PRs and
MRs with `readMemberPrFacts` (`src/lib/overdeck/ready-set.ts`), through the
ready set's own caches, and judges them together:

- The car is a candidate when any member's review is decided: approved,
  approved at head, or changes requested.
- It is in the ready set (so `held` on the batch route) only when every
  member passes the ready set's rule: open, not a draft, approved, green (a
  `ci: none` member's missing checks pass) and mergeable.
- Its blockers are every member's blockers, each summary prefixed with the
  member's label (`fe !11: CI checks are failing …`).
- A `ready` car with a member not yet approved carries "Awaiting approval:
  <members>" in its notes, and `readyAt` stays null until every member is
  approved.
- A failed auto-merge row stays a failure while its head is still one of the
  members' heads. A car with no open member PR or MR left is gone (each merged
  or closed), unless a merge run is in flight.
- If any member's read fails, the car is unknown, as a failed `getPrFacts`
  read leaves a monorepo car: it is not a candidate (a live row or run still
  shows it, never as `held`), and the project card shows no error.

The board trusts the run's phase, so the merge route keeps a run in flight
only while something will carry the merge on (PAN-5774). A manual merge waits
in flight only in the project merge queue (step `queued`), and an automatic
merge only while its auto-merge row is `pending` or `merging`. Every other
stop ends the run `failed`, or clears it. When an automatic merge's row ends
first (blocked, failed or cancelled), the executor's end-of-tick sweep ends
the run. When a queue entry is dropped or cancelled, its waiting run is
cleared. "Ending a merge run" in `docs/MERGE-WORKFLOW.md` lists each exit.

**Policy.** `policyWritable` is true when the project's tracker is GitHub,
so the row's Auto/Hold toggle writes the issue policy through
`POST /api/merge-train/policy/:issueId` (see "Issue policy writes" below). On
any other tracker it is false, and the toggle is read-only and names the
tracker labels to set instead. The board result is cached for 5 seconds per project key, so several tabs and
placements share one read. Both writes that change what the board shows drop that cache, cached and
in-flight reads alike: the issue-policy write and the project override write
(`POST /api/projects/:projectKey/merge-train`, PAN-5363).

**Blockers** (`merge-blocker-types.ts`): `failing_checks` (with the failing
check names), `merge_conflict`, `not_mergeable`, `draft_pr`,
`changes_requested`, and `unresolved_conversations`. Unresolved review
threads are one GraphQL question for all GitHub repos (`unresolved-threads.ts`).
They are kept over a restart and read again after a change; without an answer
the last counts stay and the other five types still show. On GitLab, `detailed_merge_status: discussions_not_resolved` counts as
one thread. `GET /api/merge-train/merge-blockers` keeps its three
forge-native types.

**Errors.** One project's failure never blanks the board: that project
returns its card with `error` and empty lists.

**Polyrepo.** A polyrepo project's listing is its writable member repos'
listings, each read with that repo's own forge (`memberReposForProject`). A car
shows one PR link per member repo (`fe !11`, `skills #30`). Recent merges
include merges in every member repo.

## Recent merges

`recent-merges.ts` derives a project's last five merges from the cached forge
listings and attributes each from records that already exist. Nothing new is
stored.

1. Members of a `promoted` batch whose PRs merged within 10 minutes of the
   promote become one `batch` entry.
2. A PR whose newest auto-merge row is `merged` is `auto-merge`.
3. A PR with a `merge.attempted` journal entry in the 30 minutes before it
   merged is `overdeck` (an operator merge door).
4. Anything else merged outside the train (`outside-train`). When an
   auto-merge was still scheduled for that PR, the entry says how many minutes
   before its cooldown it merged. Merges outside the train are noted, never
   refused or reverted.

## Issue policy writes

`POST /api/merge-train/policy/:issueId` with `{ policy: 'auto' | 'hold' | 'default' }`
(`writeIssueMergePolicy`, `src/dashboard/server/services/merge-policy-write.ts`;
PAN-4753 WI-8, PAN-5321) sets the issue policy by writing tracker labels
through `IssueLifecycle`. Overdeck stores no copy (R9).

| Policy | Label writes |
| --- | --- |
| `auto` | remove `hold-for-uat`, add `auto-merge` |
| `hold` | remove `auto-merge`, add `hold-for-uat` |
| `default` | remove both (follow the project) |

- **Trackers.** A project whose tracker is not `github`, or an id that does
  not resolve to a GitHub issue, gets 501 before any label call:
  `IssueLifecycle.addLabel` is a silent no-op elsewhere, and a Linear project
  with a `github_repo` would otherwise label an unrelated GitHub issue.
- **Errors.** 400 for a bad id or body, 404 for an issue no registered
  project owns, 502 / 429 for a tracker API error / rate limit.
- **Refresh.** After the write the cached tracker row is patched with the new
  labels when the cache holds it (`refreshed: true`), and the board cache is
  dropped. An uncached issue converges on the next tracker poll
  (`refreshed: false`).
- **Response.** `{ issueId, policy, effectivePolicy, route, refreshed }`, with
  `effectivePolicy` from the policy tiers and `route` from `mergeRouteFor`
  over the new labels.
- **Operator only.** `auto-merge` and `hold-for-uat` are operator grant
  labels. The route has no row in `route-scopes.ts`, so it keeps the `admin`
  default, which no agent token holds (`AGENT_TOKEN_SCOPES`): an agent token
  gets 403 `insufficient_scope`. The agent `gh` shim refuses the same labels
  (`launcher-git-guard.ts`). Neither is a sandbox: a process holding the
  internal token, or an absolute `/usr/bin/gh`, is not stopped.

`AutoMergeToggle` is editable by default and falls back to read-only on a 404
or 501, so every render site (train rows, issue header, Work's Merge rows, merge
policy roster, the Overview of an issue) uses the same door.

## Promote stack-health gate

Promoting a batch (`POST /api/merge-train/generations/:name/promote`) checks
its UAT stack first when UAT is required for it (PAN-4753 WI-9, #3176;
`promoteStackHealthRefusal`, `src/dashboard/server/services/promote-stack-gate.ts`).
UAT is required when the project holds for UAT (`projectHoldsForUat`) or any
member's issue policy is Hold. The check runs after the status refusal and
before any per-member forge read.

- `probeUatStack` answers `running`: the promote continues.
- Anything else (`degraded`, `unknown`, `absent`): the promote returns
  `{ success: false, reason: 'stack-unhealthy', message: 'UAT stack is <status>; start it and test, or merge anyway with a reason' }`,
  which the route maps to 409.
- With `overrideStackHealth: true` and a non-empty `overrideReason` (400
  without one), an unhealthy stack is merged past: each member's workspace
  journal gets `merge.attempted` with `source: 'batch-promote'` and
  `data: { batch, overrideStackHealth: true, reason, stackStatus }`.

An auto project with no Hold member never probes. Batch auto-promote takes
that path with no override, so automatic window batches are never held here.

## Promote member check

After the stack-health gate, `postUatGenerationPromotePayload` checks every
member before anything merges (PAN-5680):

- Each member's eligibility is the merge gate's own verdict
  (`evaluateIssueMergeGate`): its MR view, approvals and member CI, read
  fresh on the click. The derived state is not used: its approval half is
  the gate's cached answer, which can be up to five minutes old.
- A polyrepo member must also still be in the ready set
  (`listReadyIssuesForProject`), because the gate judges one MR per issue and
  the ready set requires every member-repo PR and MR to be ready. For this
  check the ready set judges only the batch's members and reads each of their
  GitLab MRs on the click, not from the shared facts cache (`freshFactsFor`,
  PAN-6908). GitHub members keep their one-minute cache.
- The gate finds a polyrepo issue's PR through the project's `github_repo` or
  its GitLab members. So a member whose contributions are all in GitHub member
  repos (a Linear-tracked project has no `github_repo`) reads there as having
  no PR at all (PAN-5641). For that member alone, when the gate's read found
  no PR and did not fail, and every contribution the batch recorded is in a
  configured GitHub member repo, `gitHubOnlyMemberRefusal`
  (`src/dashboard/server/services/uat-promote-github-members.ts`) runs the
  gate's checks per contribution instead. Each contribution's PR must be open
  at the head the batch bundled and pass `evaluateMergeReadiness` on its own
  facts (`readMemberPrFacts`): not a draft, no changes requested, approved by
  the forge, green with the CI test job when tests run on CI, no failed
  browser UAT when UAT is required, and mergeable. Then the repo guards and
  the acceptance evidence decision (PAN-6514) at the bundled heads must pass.
  A gate read that failed, or a member with a GitLab or unknown contribution,
  keeps the gate's refusal.
- A polyrepo member must have been merged into the batch at its reviewed
  heads (PAN-5786, `memberReviewedHeadsRefusal`). Each repo head the batch
  merged (`uat_generation_member_repos.head_sha`) must be the head the server
  recorded for the member's approval, or that head plus only bookkeeping-only
  commits and clean merges of the target (PAN-5926, the same chain check as at
  build). A repo that moved otherwise, a member with no record, or a member
  the batch recorded no repo head for is ineligible with a `needs re-review: …`
  reason, and the reconciler then rebuilds the batch without that member, so
  the rest promote. A head the check cannot read makes the member's state
  unreadable instead: the promote stays blocked, the reconciler skips its
  ticks while the read keeps failing, and the promote can be retried once git
  reads recover.
- All of these reads share one deadline, `PROMOTE_MEMBER_READ_DEADLINE_MS`
  (60 seconds). A member whose read fails or runs past it is ineligible with
  the reason `state could not be read (<error>)`.

Any ineligible member makes promote answer `member-not-ready` (409) and merge
nothing. The batch card keeps that message on the card until the next merge
click. The card also stops waiting after `BATCH_MERGE_WAIT_MS` (5 minutes) and
says the merge may still be running, so it never stays on "Merging…".

## Project override writes

The Train switch on a project's board card and the project settings
disclosure's Merge train control both post `{ value: 'disabled' | 'enabled' | null }`
to `POST /api/projects/:projectKey/merge-train` (PAN-5363). The route writes
`projects.yaml`, then drops the board cache. The dashboard applies the
answer — `{ value, effective }` — through `useApplyProjectTrainWrite`: it
cancels in-flight board and settings reads (a board read that was already in
flight is discarded, not applied over the confirmed write), patches
`override`/`enabled` for that project in every cached board placement and the
settings query, then refetches both. A write from the `pan` CLI in another
process still shows after the 5 second board cache TTL.

## The master switch

`isMergeTrainEnabledForProject` returns false whenever the global flag is off,
whatever the project says. The flag gates batch assembly and the post-merge
roll; existing batches are still invalidated and cleaned up while it is off
(see [When the train is off](#when-the-train-is-off)).
It no longer pauses the scheduler or the executor: off means per-PR merges.
`OVERDECK_DISABLE_AUTO_MERGE=1` stays the switch that stops every automatic
merge.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /api/merge-train/board` | The board read model (PAN-4753) |
| `GET /api/merge-train/queues`, `GET /api/merge-train/generations` | Per-project ready queues and the batch chain (with `statusReason`) |
| `POST /api/merge-train/generations/:name/stack`, `/promote`, `/ship` | Start a batch's UAT stack, merge the batch to main (stack-health gate, `overrideStackHealth` + `overrideReason`), ship its version |
| `POST /api/merge-train/assemble` | Assemble a batch now |
| `POST /api/merge-train/merge-next` | Merge one or N ready features of a project (per-row Merge, Merge alone) |
| `POST /api/merge-train/strikes/:issueId/merge` | The operator's strike merge door (PAN-4750) |
| `POST /api/merge-train/generations/:name/void` | Void a ready or superseded batch so it can never merge; operator only (PAN-5966) |
| `POST /api/merge-train/policy/:issueId` | Set the issue policy (`auto`, `hold`, `default`) through tracker labels; operator only, 501 off GitHub (PAN-5321) |
| `GET/POST /api/merge-train/config` | Policies: `merge_train_enabled`, `batch_size`, `batch_wait_minutes`, and the Flywheel switches |
| `GET /api/merge-train/auto-merge`, `/auto-merge/pending`, `/auto-merge/problems` | Policy map of every open issue (PAN-8036: also without a pull request), cooldown queue, stuck rows |
| `POST /api/merge-train/auto-merge/schedule`, `DELETE /api/merge-train/auto-merge/:issueId` | Schedule and cancel an auto-merge |
| `GET /api/merge-train/merge-blockers`, `GET /api/merge-train/merge-backend` | Blocked approved PRs; which merge backend is available |
| `GET/POST /api/projects/:projectKey/merge-train` | Read and set the project override; the POST drops the board cache |

## File map

| Concern | Files |
| --- | --- |
| Route rule, priority, drop lookup | `src/lib/cloister/merge-route.ts` |
| Batch window | `src/lib/cloister/batch-window.ts`, `src/dashboard/server/services/merge-train-batching.ts` |
| Scheduler and executor | `src/dashboard/server/services/auto-merge-scheduler.ts`, `auto-merge-executor.ts`, `auto-merge-door-policy.ts`, `merge-path-owner.ts` |
| Ready set and merged issues | `src/lib/overdeck/ready-set.ts`, `src/dashboard/server/services/polyrepo-queue.ts` |
| Reconciler and engines | `src/lib/cloister/uat-reconciler.ts`, `uat-generation-engine.ts`, `uat-polyrepo-engine.ts`, `src/dashboard/server/services/uat-train.ts` |
| Promote and auto-promote | `src/lib/cloister/uat-promote.ts`, `src/dashboard/server/services/batch-auto-promote.ts`, `promote-stack-gate.ts` |
| Polyrepo reviewed heads (build and promote) | `src/dashboard/server/services/uat-reviewed-heads.ts`, `src/lib/cloister/reviewed-heads-record.ts`, `reviewed-heads.ts`, `review-run-records.ts` |
| Issue policy write | `src/dashboard/server/services/merge-policy-write.ts`, `src/dashboard/server/routes/merge-train-lanes.ts` |
| Board | `src/dashboard/server/services/merge-train-board.ts`, `merge-train-board-types.ts`, `recent-merges.ts`; `src/lib/cloister/merge-blocker-types.ts`, `unresolved-threads.ts` |
| Strike merge | `src/dashboard/server/services/strike-merge.ts`, `src/dashboard/server/routes/merge-train-lanes.ts` |
| UI | `src/dashboard/frontend/src/components/merge-train/train/` (`MergeTrain`, `ProjectTrainCard`, `BatchCard`, `TrainCarRow`, `StrikeLane`, `RecentMergesStrip`, …) |
