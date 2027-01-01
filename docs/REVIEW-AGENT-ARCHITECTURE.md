# Review Agent Architecture

Overdeck review is a direct convoy: four independent reviewers produce evidence, a
review parent synthesizes it, and posts one terminal PR review — approve or
request changes. The pipeline has no discovery phase, fork tree, lane-selection
policy, or autonomous branch-repair loop, and it stores no review status of its
own: the PR review *is* the verdict of record.

For the role taxonomy and the distinction between pipeline roles and Claude Code
subagents, see [ROLES.md](./ROLES.md).

---

## Invariants

1. **A full review always launches the complete convoy.** Security, correctness,
   performance, and requirements run in parallel for every full review. Recovery
   may launch a missing lane only when that lane has neither a report nor a live
   session.
2. **The review parent owns synthesis.** It reads the four reports, writes the
   durable synthesis evidence, and posts one PR review (approve or request
   changes) as the terminal result.
3. **The PR review is the only terminal verdict.** Reviewer reports, deacon-lite
   recovery, and dispatch logic never write a review status anywhere else — there
   is nowhere else to write it.
4. **Artifacts are evidence, never authority on their own.** A report only makes
   sense for the run that produced it, against the commit it reviewed. The
   worktree is writable by the work agent, so a stale file alone cannot post a
   verdict; the posted PR review is what matters.
5. **Blocked feedback is durable and delivered.** A request-changes review posts
   PR comments with the findings and uses `pan tell` to notify the work agent.
6. **Review never merges.** Review determines whether code advances to testing;
   the dashboard merge path remains separately human-gated.

### How the verdict reaches the forge

GitHub refuses to record a review on your own pull request
(`Can not request changes on your own pull request`). On a single-account
install the PR author and the reviewer are the same account, so every verdict
was rejected, `reviewDecision` stayed empty, and nothing downstream —
rework delivery, the review-stale gate, the merge-ready set — ever saw a
decision. `postReviewVerdict` therefore tries two identities, in order:

1. **The GitHub App.** When `~/.overdeck/github-app/` holds credentials, the
   `gh pr review` call runs with an installation token in `GH_TOKEN`, so the
   review is authored by the App's bot (`<app-slug>[bot]`, e.g.
   `overdeck-agent[bot]`), which is never the PR author and whose review
   GitHub accepts. The merge gate trusts that review only from an author
   GitHub types `Bot` with the installed App's slug (#4066 review). This
   applies only on a repository the App is installed on (PAN-5153). On an
   uncovered repository the token is null, the verdict posts as the `gh`
   user, and an `APPROVED` marker there counts from any trusted author. That
   is weaker than bot-only approval; installing the App on the owner restores
   it.
2. **A marker comment.** If the forge still refuses a self-review (no app
   installed, or the bot opened the PR), the verdict is posted as a PR comment
   whose first line is a machine marker:

   ```
   <!-- overdeck-verdict: CHANGES_REQUESTED sha=<head> -->
   ```

   (or `APPROVED`), followed by the verdict body. `sha=` names the commit the
   review run reviewed (#3853), and is written only while that commit is still
   the PR head; a marker posted without it, or before it existed,
   still reads as a verdict but proves nothing about which commit it approved. The result carries
   `via: 'comment'` so the CLI can say which path was used.

`pr-facts` reads both. A real forge `reviewDecision` always wins; only when the
forge reached no decision does it take the newest marker comment. A stale
`CHANGES_REQUESTED` still counts, because rework stays owed until a newer
verdict says otherwise.

**Approval for a merge is bound to the head commit (#3983).** Every GitHub
merge door (the Merge button, the merge queue, the auto-merge scheduler,
schedule door and executor) accepts exactly two proofs: a trusted reviewer's
standing GitHub `APPROVED` review whose `commit.oid` is the PR head
(`forgeApprovalAtHead`; trusted is the marker rule, and each reviewer's latest
review stands, so a later "Request changes" withdraws the approval), or a
trusted `APPROVED` marker whose `sha=` is the PR head (`approvedAtHead`). A
marker without `sha=`, or one naming another commit, never approves a merge,
however recent the comment. See [PIPELINE-GATES.md](PIPELINE-GATES.md).

GitLab: approval is `glab mr approve`, which the gate reads as a named approver
in `approved_by` (#4066 review; a green, conflict-free MR nobody approved is
not approved). A rejection is an MR note, and there is no marker. GitLab keeps
an approval across pushes unless the project resets it, so a rejection of an MR
that an earlier round approved also revokes that approval (`glab mr revoke`,
PAN-5819); the MR then reads as rejected and the work agent is told. GitLab
revokes only the reviewer identity's own approval. When another approver's
approval still stands, the forge never reports the rejection, so
`pan admin specialists done` journals `feedback.undelivered` and raises a
needs-you item instead of waiting for a re-run that nothing schedules.

**Polyrepo.** The verdict goes on every writable member's open PR/MR (PAN-5614,
PAN-5638), GitHub members included. Every member is read first, so nothing is
posted unless all of them could be read. On a GitHub member PR the operator
opened, GitHub refuses the self-review the way it does everywhere else, and
`postReviewVerdict` falls back to the `overdeck-verdict` marker comment.
Polyrepo markers carry no `sha=`: a polyrepo review run id hashes the full
composite anchor, not a single commit, so `reviewedHeadSha` never names a
member head. A rejection is delivered to the work agent once any member, read
again at verdict time, reports it — `getPrFacts` cannot see a GitHub member of
a Linear- or GitLab-tracked project at all, so this re-read, not that single-PR
lookup, is what drives the agent for a GitHub-only polyrepo issue.

**Polyrepo reviewed heads (PAN-5782, PAN-5786).** A polyrepo approval also
records the head of every repo the review read. The forge cannot hold it: a
GitLab MR reports only that it is approved, never at which commit. The record
is the dashboard server's, in `overdeck.db` (`review_run_records`,
[`review-run-records.ts`](../src/lib/cloister/review-run-records.ts)), never
the workspace journal or an agent's `state.json`, which the work agent can
write as the same OS user:

- **Dispatch.** `spawnReviewRoleForIssue` records a `dispatched` row for every
  review run it starts or resumes, full or quick, before the reviewer is
  spawned or resumed (so its verdict cannot arrive first), with the workspace
  snapshot the run id hashes (`agent-<issue>-review-<sha1(snapshot)[:8]>`). A quick
  review still journals no `review.dispatched` entry, so deacon-lite's
  stalled-review recovery, `recoverUndispatchedReviews`, synthesis recovery
  and the Flywheel board, which read that entry as a signal, are unchanged.
- **Verdict.** `pan admin specialists done review` sends a polyrepo verdict to
  `POST /api/review/:issueId/verdict-record` before it posts it on the forge.
  The body names only the run id and the verdict. The server records nothing
  unless the run is the newest one it dispatched. For an approval it reads
  the workspace heads itself and records that snapshot verbatim only when it
  hashes to the run id and equals the snapshot recorded at dispatch;
  otherwise it records the approval as unproven, with the reason. A
  rejection is recorded too, so it supersedes an earlier approval. Posting
  the same verdict again for a run (a replayed deferred verdict) returns the
  first record, except an unproven approval, which is proven again (a
  transient read failure must not cost a new review). When the dashboard does
  not record a rejection, the command warns that an earlier approval may
  still stand. The route has no `route-scopes.ts` row, so it needs `admin`:
  root credentials only, never an agent's MCP token. The posted verdict names
  the recorded heads (`Reviewed heads: …`), and the journal's `review.verdict`
  entry keeps `reviewedRunId` and, when unproven, `reviewedHeadsUnproven`, for
  display only.
- **Read.** Both merge paths, the per-issue merge route (`triggerMerge`) and
  the UAT batch promote, read `reviewedHeadsForMerge`
  ([`reviewed-heads-record.ts`](../src/lib/cloister/reviewed-heads-record.ts)).
  The newest dispatched run decides: its newest verdict, recorded after it
  was dispatched, must be an approval with proven heads, re-hashed from the
  stored snapshot in its original repo order. An earlier run's approval never
  stands in, and a run dispatched again after its verdict needs a new one.
  Heads are always full SHAs.

There is no operator bypass by design: a pass, the operator's included,
records heads only against a review run at the heads that merge. When an
approval's heads are unproven (the workspace moved during the review, or the
dashboard could not be reached), the operator re-requests review
(`pan review request <id>`). Then they let that run pass, or record the pass
themselves with `pan admin specialists done review <id> --status passed
--run-id <that run>` while the workspace is still at the heads it read.

**Approvals made before PAN-5786.** The first time a dashboard runs this code
it imports, once, each polyrepo workspace's waiting approval from its journal
under the PAN-5782 rule (`review-records-legacy-import.ts`): the entry must
come from `pan admin specialists done`, its run must have been dispatched (a
`review.dispatched` entry or the review agent's `reviewRunId`), and its
`reviewedHeads` must hash to the run id, or, for an approval older than
PAN-5782, the current workspace snapshot must still hash to it. A review run
that was dispatched but had no verdict yet is imported as a dispatch when the
workspace still hashes to its run id. An issue's rows are written in one
transaction, and only while the server holds no record for it, so a dispatch
recorded during the import is never superseded by a legacy approval; a
dispatch also waits for the import before it is recorded. A workspace whose
import fails is logged and needs a new review: the marker is still written,
because retrying on a later boot would read a journal written after the
change shipped. After the import finishes, no journal is read as evidence
again.

**Boundary.** The work agent runs as the same OS user as the dashboard, so it
could still open `overdeck.db` or call the route with the internal token. What
it can no longer do is make the merge trust a line in its own workspace, and
the server never records heads it did not read itself against a run it did not
dispatch. A stronger boundary needs the work agent to run without access to
`~/.overdeck`: a separate OS user, or a sandbox that denies it the internal
token and the database.

---

## Review modes

`spawnReviewRoleForIssue()` resolves the review mode at the single review entry
point, so manual requests, automatic dispatch, and recovery use the same mode:
`roles.review.mode` from merged project and global config, defaulting to `quick`.

The project config is the `.pan.yaml` (or older `.overdeck.yaml`) in the
registered folder of the issue's project (`issueReviewConfig` in
`src/lib/cloister/review-settings.ts`). It is never the file in the issue
workspace, which holds the branch under review, and never the one in the
server's working directory. The mode, `stallMinutes`, and the model and effort
of the parent, the lanes and the budget reservation all come from this one
config. When it is invalid, the review is refused with the reason before any
reviewer is stopped, reserved or started: `spawnReviewRoleForIssue()` returns
`success: false`, the restart route of one reviewer answers 409, and the
recovery routines skip that issue. Other projects are not affected.

A caller may pass `reviewMode` for one run. The dashboard's Request review menu
(Full, Quick, None) sends it through `POST /api/review/:id/trigger`. It takes
precedence over config for that run only and is never persisted, so the next
dispatch resolves config again.

Because a run's mode can differ from config, the dashboard's reviewer tree
reads the mode from the run itself (`currentRunIsConvoy` in
`src/dashboard/server/routes/reviewer-tree.ts`). The review parent's
`reviewRunId` names the current run. The tree shows the four convoy lanes only
when a lane's state row carries that `reviewRunId`, or its `<role>.md` report
is in `.pan/review/<runId>/`. A self-review writes into the same run directory,
so the directory alone does not show the mode. Each lane's status comes from
that same directory: a lane whose `<role>.md` is there is done, and a live
reviewer whose report isn't there yet is working on the current round.

| Mode | Behavior |
| --- | --- |
| `quick` | One review agent performs a combined pass and writes `review.md`. |
| `full` | The review parent plus the four-lane convoy run in parallel; the parent writes `synthesis.md`. |
| `none` | AI review is skipped, but the verification quality floor still applies. |

The shared `roles/review.md` is mode-neutral: it supplies evidence, severity,
coverage, verification, and reporting standards. `buildSelfReviewPrompt` supplies
only the combined-review workflow. `buildReviewRolePrompt` supplies the full-mode
wait/signals/synthesis workflow. Quick review never receives instructions to
wait for a convoy and then an override telling it to ignore them.

### Why a dispatch got its mode (PAN-7867)

`spawnReviewRoleForIssue()` records every decision in `overdeck.db`. The first
rule that matches explains it (`reviewRouteRule`):

| Rule | The mode came from |
| --- | --- |
| `deft` | The issue runs on Deft, so Overdeck dispatches no reviewer. |
| `strike` | A strike pull request always gets a quick review. |
| `request` | The caller passed `reviewMode` for this run. |
| `project-config` | `roles.review.mode` in the config file of the registered project folder. |
| `global-config` | `roles.review.mode` in `config.yaml`. |
| `default` | No file sets it, and the mode is `quick`. |
| `unknown` | No config file explains the mode that ran, for example because the file changed in between. |

The rule is worked out beside the routing and never decides a mode, so a wrong
explanation cannot change a review. Raise `REVIEW_ROUTE_POLICY_VERSION` with
every change of a rule, of the default mode, or of the roles a mode runs. Each
row keeps the version it was made under.

- **Decision** (`review_route_decisions`): the run id, the commit, the mode, the
  rule, the policy version, the roles that ran and those that did not, and the
  plan items that the `Item:` lines of the reviewed commits name. A repeated
  dispatch of the same decision adds no row.
- **Outcome** (`review_route_outcomes`): written when the dashboard receives the
  `review.verdict` journal entry of the run: the verdict, when the reviewer
  finished, when the verdict was recorded, the pull request, and the SHA-256 and
  size of each role's report. A decision takes one outcome. A run without a
  verdict has none.
- **Cost** is read from `cost_events` when somebody looks, for the agents of the
  chosen roles from the decision to the next one. What is not known is reported
  as not known, never as 0.

No row holds a prompt, review text, a verdict note, a secret or model reasoning.
A failed write is logged and never stops a review. No pipeline, review or merge
code reads these rows; a merge trusts `review_run_records`. People see them in
the issue's Activity tab and in `pan show <id>`, both worded by
`describeReviewRoute`.

To compare quick and full review on the same frozen changes, use the offline
script in [evals/README.md](../evals/README.md#quick-and-full-review-compared-pan-7867).
Its numbers are not measurements of production reviews.

Combined review applies explicit correctness, security, performance, and
requirements/UX checklists. Reviewers finish assigned coverage and a second pass
before signaling, distinguish implementation from specification defects, and
trace real callers before reporting a helper-probe failure as a product bug.
The report records changed-file coverage and acceptance-criterion evidence,
including whether tests exercise real entry points and run in normal gates.
There are no per-commit finding caps. New evidence of a real blocker remains
reportable on later cycles, with an explanation of why it was missed earlier.
The mechanical non-convergence escalation below is unchanged.

Reviewers reuse successful verification for the exact reviewed HEAD or run
focused checks. Overdeck TypeScript/Effect/compiler changes require the Effect
diagnostic ratchet; documentation/style-only changes can mark it not applicable.
This does not disable any CI or pipeline verification gate. Probe fixtures must
be isolated from live operator state.

### Prompt refactor no-loss audit

| Previous obligation | Current home |
| --- | --- |
| Mode and output file selection | Mode-specific dispatch in `review-agent.ts` |
| Full-mode wait, four terminal signals, failure handling, early-read exception | `buildReviewRolePrompt` only |
| Stale-signal guard and exact run ID | Full dispatch; preserved |
| PR scope, prior review evidence, deduplication, severity | Shared `roles/review.md` |
| Report head/base, findings, convoy status, AC coverage | Shared report contract plus full dispatch |
| One completion signal, contention fallback, Pi sentinel | Shared role plus exact dispatch commands |
| No merge, no delegation, no host lifecycle changes, no test dispatch | Shared role boundaries |
| Notify orchestration before a silent stall | Shared role; preserved |
| Arbitrary blocker-count cap and hiding previously missed blockers | Deliberately removed; evidence determines severity |
| Four specialist scope/checklists and completion contracts | Existing specialist templates, with evidence and coverage additions |

Focused tests in `review-agent.test.ts`, `role-definitions.test.ts`, and
`code-review-agent-definitions.test.ts` guard mode separation and these contracts.

A full review never substitutes a prior report for a fresh convoy lane. If rework
changes code, the next full review runs every lane again.

---

## The direct flow

1. **Work finishes.** The work agent (the foreman) commits, pushes, and calls
   `pan done`, which opens or updates the PR and requests review.
2. **Dispatch launches the complete convoy.** The synthesis parent and security,
   correctness, performance, and requirements lanes all start against the PR's
   current head. The parent waits for its reviewers; it does not perform a
   preparatory investigation first.
3. **Each lane reviews independently.** A lane reads the supplied review context
   and writes its assigned report. The launcher reports lane completion to the
   parent; deacon-lite only nudges a stuck reviewer, it never completes one.
   A reviewer that was dispatched but never started is re-dispatched once per
   run, and a second failure surfaces as needs-you (`recoverSilentReviewers`,
   PAN-4433); deacon-lite still never completes a review.
4. **The parent synthesizes evidence.** Once all terminal lane reports are
   available, the parent reads them and writes `.pan/review/<runId>/synthesis.md`.
5. **The parent posts one PR review.** Approve, or request changes with the
   findings as PR comments. That review *is* the verdict — nothing else records it.
6. **A pass makes the PR mergeable** once checks are also green; merge readiness
   is computed live from the PR's current approvals and checks, never cached.
7. **Request-changes returns actionable feedback.** The parent's PR comments and
   a `pan tell` nudge send the work agent what to fix. After it commits and
   pushes rework, the next full review begins at step 2 against the new head.

**What a dispatch reads from GitHub (PAN-7497).** `spawnReviewRoleForIssueBody`
reads the pull requests of the issue's branch live once, with
`branchPullRequestsOnce` (`src/lib/github-pr-lookup.ts`), and hands the answer to
four steps that follow each other within seconds:

- the guard against a merged pull request (`shouldSkipDispatchAsMerged`);
- the conflict gate, which then reads that pull request itself;
- the remarks of CodeRabbit (`fetchCodeRabbitFindings`);
- the author's replies to the last verdict (`readAuthorReplies`).

A failed read is not kept, so the next step asks for itself. For an issue with
one repository on GitHub the name of the repository comes from the project; a
member, a wrapper or code on GitLab asks the checkout. A dispatch after an
earlier verdict sends six requests. The verdict and the merge read live again.

**The budget step (PAN-7866).** With `[budgets] enforce` on, the review door
reserves the parent and its lanes as one group before it stops or starts any
reviewer (`withReviewBudget` in `src/lib/cloister/review-budget.ts`):

1. The merged-PR guard and the liveness checks run as before.
2. The group is reserved in one transaction: five members in `full` mode, one in
   `quick` mode. A parent resumed in its own run reserves only itself and the
   lanes without a report file. If it then has to start fresh, the remaining
   lanes are reserved before its state is wiped.
3. Only then are old reviewers stopped, and the parent and the lanes started.
   Each lane's own launch finds its reservation and is not refused half way.
4. Members that did not start give their reservation back.

A refusal answers `gated`: nobody was started or stopped, the review never falls
back to fewer reviewers, and it stays owed: every door journals it as
`review.budget-refused` (`src/lib/cloister/owed-review.ts`), and
`recoverUndispatchedReviews` asks for it again once no open budget hold refuses
it. A restart of the review leaves stopping the old reviewers to this door. A
restart of one reviewer reserves that reviewer before it stops it or removes its
report; Overdeck does not repeat that one, and the refusal says so. A strike
review has its own retry. The recoveries of missing lanes, of
a dead synthesis and of a silent reviewer reserve in the same way before they
reset anything. See
[Budget holds at launch and retry](PIPELINE-GATES.md#budget-holds-at-launch-and-retry-pan-6517).

The dashboard renders review state from the PR and reviewer-pane liveness. It
does not decide whether a review passes or hold any review state of its own.

---

## Staying current with new commits

A review posted against an old commit is a fact about that commit, not a live
gate — GitHub already tracks which commit a review approved and whether the
branch has moved since. Overdeck does not cache a separate "review is stale"
flag: readiness is recomputed from the PR's live approvals against its current
head every time it is checked. A push after an approval simply means the next
readiness check sees an unreviewed head; `pan review request` (or another
push) re-triggers the convoy.

### Recovery

A dead parent does not strand a completed convoy. The fallback reads the
completed lane reports for the active run and posts the PR review itself. A
reviewer's exit writes its own liveness state — the review sub-role launcher
runs `pan admin agents exited <agentId> --code <n>` when the reviewer process
exits, and the Stop-hook's convoy reaper calls the same verb before killing a
signaled reviewer's session. deacon-lite's `reconcileAgentLiveness` is the
backstop when that exit write is missed — it reconciles the dashboard's
liveness cache from the terminal backend's own inventory, never from inference
about review outcome.

The stall sweeper only reports: it may recommend that an operator inspect fresh
evidence. On 2026-08-05 it acted on states that had drifted, and stopped a
finished review (PAN-3511). Other routines may repair things.

---

## Evidence and polyrepo anchors

`snapshotWorkspaceHeads()` is the producer for review `HeadAnchor` values:
a monorepo anchor is one full SHA, while a polyrepo anchor is a space-separated
set of `repoKey@sha` tokens. `parseCompositeSnapshot()` is the shared parser for
inspection. Persisted strings do not regain the `HeadAnchor` brand: the
rehydrate helper had no caller and was removed in PAN-3958 CH-8.

This keeps review evidence tied to the actual code repositories rather than the
polyrepo wrapper repository. A composite/bare shape mismatch is indeterminate,
not proof of code drift, so it cannot spuriously erase a review verdict.

---

## Convoy prompts and output

The parent uses `roles/review.md`. The four lane prompts live in
`roles/review-security.md`, `roles/review-correctness.md`,
`roles/review-performance.md`, and `roles/review-requirements.md`. The
orchestrator reads each lane template and inlines it into that reviewer's spawn
message; they are not ambient Claude Code subagents and are not synced into a
project workspace.

Each lane produces one report. The parent records the combined decision in the
run artifact using this human-readable shape:

```markdown
# Verdict: APPROVED | CHANGES_REQUESTED | FAILED

## Summary

## Blockers

## Evidence

## Convoy Notes
```

The individual lanes cover correctness, security, performance, and requirements.
Their reports are evidence rather than independent votes: the parent evaluates
severity, code citations, tests, and requirement coverage before producing one
verdict.

---

## Removed layers and accepted tradeoffs

The simplified flow intentionally drops several former mechanisms. This table
makes the protections no longer provided by the pipeline explicit.

| Removed layer | Protection given up | Accepted tradeoff |
| --- | --- | --- |
| Shared-discovery parent phase | A preliminary shared investigation and inherited reviewer context | Four independent reviewers can repeat small amounts of context reading, but dispatch is direct and failure handling is simpler. |
| Parent-session forks and prompt-cache headers | Parent-context reuse and cache-hit telemetry | Review cost may increase, but there is no fork lifecycle, cache-key coupling, or cache-miss monitor to operate. |
| Selective lane reruns and carried-forward reports | Reusing an unchanged lane's prior report | Every full review gets a complete, current evidence set rather than mixing reports from different commits. |
| Per-reviewer verdict state | A machine-readable lane-by-lane verdict ledger | Lane reports remain durable evidence while synthesis remains the only review decision. |
| Re-review scope configuration and command | Operator-selected subsets of the convoy | Full review semantics are uniform: all four lanes run. |
| Background sibling-branch invalidation | Automatic conflict and CI discovery after another branch merges | The work agent or operator explicitly runs `pan sync-main <id>` and follows ordinary rework and review gates. |
| Sweeper action and un-parking events | Autonomous repair of parked pipeline rows | The sweeper reports evidence and a recommendation only, so it cannot damage completed work through a false positive. |

**Verdict forgery is a non-threat in this deployment.** The deployment trust model
does not treat a hostile local actor as an adversary, and artifacts still cannot
write a verdict: only the parent's own PR-review call does that, so an ordinary
stale or misplaced report file cannot pass or fail anything on its own.

---

## Review convergence

The PR's own review thread is the convergence record: each request-changes
round's comments stay visible alongside the next round's. A loop does not
converge when a blocker comes back that the author was told about before
(PAN-7298). The author still gets the verdict, the Flywheel one line, and
Overdeck starts no further round by itself; see "Review Convergence Gate" in
[PIPELINE-GATES.md](PIPELINE-GATES.md).

This cross-cycle judgment is separate from a single review parent's assessment
of which findings matter in one convoy.

---

## Related files

- `src/lib/cloister/review-agent.ts` — dispatches the parent and full convoy.
- `src/lib/cloister/review-route.ts` — the rules that explain a mode, the policy version, and the words for a record.
- `src/lib/cloister/review-route-records.ts` — writes and reads the route records.
- `src/lib/overdeck/review-records-schema.ts` — the tables of the review records.
- `evals/compare-review-routes.ts` and `evals/lib/review-route-comparison.ts` — quick and full review compared offline.
- `roles/review.md` and `roles/review-*.md` — parent and lane instructions.
- `docs/ROLES.md` — role and harness taxonomy.
