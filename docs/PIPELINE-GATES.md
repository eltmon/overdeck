# Pipeline Gates: Verification, Verdict Routing, Convergence, Auto-Resume

## Verification Gate (PAN-174)

A review request (`pan done`, `pan review request`, the PR webhook) starts a
verification run before the review convoy. The run executes the quality gates
the project declares under `quality_gates` in `projects.yaml`, in declaration
order (or `DEFAULT_GATES` in `cloister/validation.ts` when the project declares
none), plus the diff and plan checks listed below. If any check fails, feedback
goes to the work agent and review does not start, so the agent can fix and
retry. There is no separate stuck counter stored on a record — a run that keeps
failing is visible directly in the PR's check history.

- [What a verification run does](#what-a-verification-run-does)
- [Why verification is slow](#why-verification-is-slow)
- [Choosing a project's local gates](#choosing-a-projects-local-gates)

### What a verification run does

`runVerificationForIssueInProcess` (`src/lib/cloister/verification-runner.ts`)
runs these steps in order. Each step that fails returns early with the named
`failedCheck`; later steps do not run.

0. Skip the run if the PR already merged. Unless the run sets
   `syncTargetBranch: false`, bring each repo root to its PR head,
   `origin/<feature branch>` (`syncWorkspaceRootsToPrHead`, PAN-4810).
   Commits pushed from elsewhere (a handoff worktree, the merge train, a
   GitHub suggestion) would otherwise be missing from the verified tree:
   - A root at the PR head, or ahead of it, is left alone.
   - A root behind it fast-forwards.
   - A root whose only local-only commits are merges of the target branch
     resets to the PR head.
   - Each move is journaled as `workspace.synced-to-pr-head`.
   - A root with real commits on both sides, or with uncommitted tracked
     changes that a reset would destroy, is not moved. The run then fails
     with `failedCheck: sync-target-branch`, and the agent gets the reason.
   - A root on another branch, or whose branch is not on origin yet, is
     skipped.
   - Every git command runs through the git dir the registered checkout
     records for the root (`workspaceRootGitEnv`, PAN-6772). A root that is no
     worktree of it runs no git and fails the run with
     `failedCheck: sync-target-branch`; so does the merge in step 2.
   Then skip the run if this head already used its `VERIFICATION_MAX_CYCLES`
   (3) attempts (outcome `skipped`, no `failedCheck`).
1. Snapshot the head for the test-skip waiver.
2. Bring in the target branch, unless the run sets `syncTargetBranch: false`
   — `failedCheck: sync-target-branch`. A single-repo project whose CI tests
   the PR merged with its target keeps its PR head when the target merges
   cleanly and the branch is not too far behind (`skipCleanTargetMerge`). See
   [Verifying the PR head](#verifying-the-pr-head-without-a-merge-commit-pan-6113).
   Every other root gets the merge (`syncSingleRepo`), and a conflict fails
   the run.
3. Pick the gates to run: the project's declared `quality_gates`, or
   `DEFAULT_GATES` when it declares none; drop the gate named `test` in `ci`
   tests mode (`selectLocalVerificationGates`).
4. Non-polyrepo only: run the package manager's install (60 s timeout) and
   each `workspace_packages[].build_command` (30 s timeout). Warn-only — a
   failure here is logged, not a `failedCheck`, and does not block the run.
   When the install succeeds, a declared gate named `install` runs without
   queueing for an admission slot in step 7 (PAN-6115). It usually has nothing
   left to install; a command that always installs again, such as `npm ci`,
   costs the same as this step, which does not queue either.
5. Run the test-skip diff check (`evaluateTestSkipGate`) — `failedCheck:
   test-skip`. See [Test-skip gate](#test-skip-gate-pan-3847-pan-3906).
6. If step 5 passed, run the plan-integrity check (`evaluatePlanIntegrityGate`)
   — `failedCheck: plan-integrity`. See
   [Plan-integrity gate](#plan-integrity-gate-pan-1728).
7. Run each declared `pre_push` gate in declaration order (`runQualityGates`);
   the first failing *required* gate stops the loop and its name becomes the
   `failedCheck`. When every gate so far passed and Semgrep is on, the built-in
   `sast` gate runs last — `failedCheck: sast` only in `blocking` mode. See
   [Semgrep sast gate](#semgrep-sast-gate-pan-4590).
8. In `ci` tests mode, if the newest CI test result for this head is red,
   record a failed `test` result — `failedCheck: test` — and stamp the head
   on the artifact as `ciTestHead` (PAN-6178, see
   [A CI test job re-run green](#a-ci-test-job-re-run-green-pan-6178)).
9. A gate that could not run at all (a missing container, Docker down) defers
   the run without counting an attempt against it, rather than failing it.
   A container gate's readiness door (PAN-5809) has already started a
   stopped container. The runner rebuilds the workspace stack only when the
   gate reports it broken (`stackBroken`: the container does not exist, or a
   start definitely failed). A docker read that failed after the start, or a
   start killed at its timeout, is not broken; the next deferral retries it.
   The automatic rebuild keeps named volumes and holds the stack lock, and the
   deferral entry records the decision as `stackRebuild: rebuilding |
   not-needed` (PAN-5950). At the cap, a `rebuilding` deferral's needs-you
   text points the operator at `pan workspace rebuild <id> --wipe-volumes`.
   The runner then writes `verification-latest.json` as
   `skipped` with a `skipReason` (no per-run file, so no cycle is counted),
   and journals `verification.deferred` (`failedCheck`, `reason`, `head`)
   instead of `verification.failed` (PAN-5760). The review doors get outcome
   `deferred`; the merge door (`merge-verify`) still gets `failed`, because the
   auto-merge executor requeues a `deferred` merge every minute with no budget.
   deacon-lite's `recoverStalledReviews` re-requests a review-door deferral
   (see [Deacon-lite](#deacon-lite-eighteen-routines)). The third consecutive
   review-door deferral at the same PR head stops the retries. The count is
   keyed on the PR head on origin (`readPrHeadIdentity`, every member repo in
   a polyrepo), never on the workspace head: a deferred run can merge
   `origin/<target>` without pushing it, so the workspace head can move every
   round. A push, or a run that reaches a verdict, starts the count over.
   The runner only journals the deferral: it runs in the detached
   verification worker, which has no activity store, so anything it
   announced was dropped (PAN-5762). deacon-lite's
   `surfaceVerificationDeferrals` does the telling from the journal: one
   activity entry per deferral, and at the cap a
   `verification.deferral-escalated` entry plus one needs-you activity entry.
   From that entry the issue's derived attention is `needs-you` (Command
   Deck, God View, the dashboard's Needs you list) until a new verification
   run, an abort, a merge or a close. The dashboard's pipeline handler
   schedules a derived-state refresh for every `verification.*` entry and
   `review.aborted` (`refreshOnPipelineJournalEntry` in
   `services/issue-pr-refresh.ts`), so the needs-you
   opens and clears at once rather than on the next tracker or PR event. The
   Flywheel board shows "the stack will not start" (unless an agent question
   or an open `pan ask` is also waiting: that keeps its answer action), and a
   phone push goes out. `GET /api/needs-you` lists the issue in its `issues`
   array: every issue whose derived attention is `needs-you` and whose agent
   has no row in `agents` (a question, a permission prompt or an open
   `pan ask` is answered there). The `list_pending_input` MCP tool passes it
   on.
10. Write the per-run verification artifact and `verification-latest.json`
    (see [Verification artifacts](#verification-artifacts-fr-8)); on a gate
    failure, post a failed check run and send feedback to the work agent.
11. Run the acceptance-criteria check on the xBRIEF (`getXBriefACStatus`) —
    `failedCheck: vbrief-conflicts` or `vbrief-ac`.
12. Run the plan checklist check (`checkIncompletePlanItems`) —
    `failedCheck: incomplete-plan-items`. It is skipped (`skipPlanChecklist`)
    for a strike merge, and for an adopted PR workspace whose journal has
    `workspace.adopted` or `workspace.adoption-failed` when no xBRIEF resolves
    for the issue (PAN-4786, PAN-4810). Only adoption writes either entry, so
    both mean the PR came from outside the pipeline. `runVerificationForIssue`
    decides this from workspace state on every run, so retries and merge
    verification get the same answer. The worker decides it again at this
    step: a review requested while adoption was still creating the workspace
    is dispatched before `workspace.adopted` is journaled. A feedback-only
    `.pan/continues/<id>.xbrief.json` written by a failed run is not a plan
    (`findPlan` reads specs and drafts only). An adopted workspace whose issue
    has an xBRIEF still runs the check.
13. Run the empty-changeset guard, which catches a changeset that touched only
    `.pan/` task state — `failedCheck: empty-changeset`.
14. On a full pass: post a success check run, lift any verification-stuck
    pause, journal `verification.passed`, deliver the pass to the work agent
    (`deliverVerificationPass`), and report `overdeck/test` as success.

**How a failure reaches the operator (PAN-5766).** The gate runs in the
detached verification worker (`OVERDECK_VERIFICATION_WORKER=1`), which has no
activity store, so an activity entry it emits is dropped. The runner announces
nothing. Every failing step (sync, a gate, `vbrief-conflicts`, `vbrief-ac`,
`incomplete-plan-items`, `empty-changeset`) journals one `verification.failed`
entry with what the announcement needs: `summary` (capped at
`JOURNAL_SUMMARY_MAX_CHARS`, 2000; the artifact holds the rest), `stuck` (the
pause reason, when the failure escalated) and `undelivered` (why the feedback
did not reach the work agent; the runner passes its own `surfaceNeedsYou` to
`deliverVerificationFeedback`). `escalateVerificationStuck` pauses the agent
and returns the reason; it announces nothing itself. deacon-lite's routine 12
(`surfaceVerificationFailures`) announces each entry once. This covers every
door that runs the gate (the review route, the request-review pipeline,
merge-verify), because they all reach the worker through
`runVerificationForIssue`, and none of them announces a failure itself (the
review route no longer appends `pipeline.verification-failed`, which the
Detailed stream used to mirror as a second row). Swarm slots verify through their own path
(`deacon-swarm.ts`), not this runner. An `error` outcome (an exception in the
worker, a worker that died, a spawn failure) has no journal entry; the
supervisor announces it once per run in the dashboard
(`runSupervisedVerification`), however many doors share the run. A red CI
test job is announced by `ci-failure-feedback.ts`, which runs in the dashboard:
one entry per red head, with the stuck reason in it when it escalated, and,
for a stuck failure, the reason its notice was not delivered. A non-stuck
failure that reached nobody belongs to deacon-lite's routine 18
(`watchUndeliveredFeedback`), wherever it was found.

After a pass, `createRequestReviewPipeline`
(`src/lib/cloister/request-review-pipeline.ts`) pushes the branch
(`pushBranch`) and dispatches the review convoy (`dispatchReview`).

Verification starts from two doors: `startRequestReviewPipeline`
(`src/dashboard/server/routes/workspaces/review-pipeline.ts`), reached by
`pan done`, `pan review request`, the PR webhook, and deacon-lite; and
`triggerMerge` (`src/dashboard/server/routes/workspaces/merge-ops.ts`, log
prefix `merge-verify`), which runs the same checks again at merge time with no
target-branch sync, skipped when CI is already green on the exact tip commit
(PAN-2487). So one issue's gates can run twice. The merge door merges only
on an explicit `passed`. `error`, `skipped` and unknown outcomes stop the
merge before it stamps any success commit status (PAN-5771; see
[MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)).

### Why verification is slow

- **One machine-wide slot.** `acquireQualityGateAdmission`
  (`src/lib/cloister/quality-gate-admission.ts`) lets one gate attempt run at a
  time across every issue and every agent shell on the host, served FIFO.
  Each gate re-queues for admission separately, and `retry: N` means up to
  N + 1 separate waits for that one gate — seven concurrent runs with three
  gates each wait behind roughly 21 admissions.
- **The pressure rule.** A gate that would run beside another one starts only
  while the host's CPU is unpressured. The host is pressured when CPU
  utilization is at or above `0.75`, or when utilization is at or above `0.5`
  and PSI `some avg10` is at or above `resources.quality_gate_psi_start_avg10`
  (default `25`) — or, only when PSI is unavailable, when 1-minute load per
  core is at or above `1`. Below 50 % utilization PSI and load are ignored,
  because a workload pinned to a few cores raises them while the other cores
  sit idle (PAN-5589). If not pressured, the gate writes the holder record,
  waits 1.5 seconds, and samples again; if the host is pressured on that second
  look, it gives the slot back and keeps waiting. Pressure never stops the
  queue: one gate always runs, and one known to be short may run beside it
  (PAN-7382). The head waits at most
  `resources.quality_gate_cpu_bypass_minutes` (default 10, PAN-5520) for the
  CPU and then starts beside the running gates. A gate with a memory footprint
  also waits while starting it would push MemAvailable below
  `resources.governor_soft_reserve_gb`, with a 5-minute bound that counts per
  queue (PAN-7146); see [CPU and memory
  admission](#cpu-and-memory-admission-pan-4311-pan-4546-pan-5248-pan-5285-pan-5520-pan-5621-pan-5623-pan-6448).
- **Agent shells share the queue.** Both `vitest.config.ts` and
  `src/dashboard/frontend/vitest.config.ts` load
  `tests/vitest-cpu-admission.ts` as `globalSetup`, which calls
  `acquireQualityGateAdmission` for a gate named `vitest` unless the process
  already has `OVERDECK_GATE_ADMITTED=1` or `OVERDECK_GATE_ADMISSION=0`, or
  `CI` is set. An agent's own `npx vitest run <files>` therefore competes with
  every verification run for the same single slot. `npm run typecheck` and
  `npm run lint:effect-diagnostics` each take one admission for their whole
  chain through `scripts/gate-admitted.mjs <footprint-key> -- <command>` and
  run their lanes in series inside that slot with `OVERDECK_GATE_ADMITTED=1`
  (PAN-5617); a `typecheck:*` lane run on its own, and each `tsc` call of
  `bash scripts/lint-effect-diagnostics.sh` run directly, still takes its own
  admission through `scripts/tsc-admitted.mjs`. A hand-typed `npx tsc …` or
  `node_modules/.bin/tsc …` is not admitted; run
  `node scripts/tsc-admitted.mjs <tsc args…>` instead. A local
  `npx playwright test …` run against `src/dashboard/frontend/playwright.config.ts`
  joins the same queue through `tests/playwright-gate-admission.ts`, with the
  same three bypass variables; `--ui`, `--ui-host`, `--ui-port`, `--debug`,
  `PWDEBUG` and the editor extension's `test-server` sessions skip the queue,
  because a person paces them (PAN-7024).
- **Typecheck lanes reuse earlier results (PAN-6116).**
  `scripts/tsc-admitted.mjs` runs each local `--noEmit` lane with
  `--incremental` and keeps one build-info file for each lane in `.cache/tsc/`
  of the worktree, so a rerun checks only what changed. CI and the Effect
  diagnostics lanes always check from scratch (tsc keeps stored plugin findings
  when only the plugin's options change). A line that starts with
  `[tsc-cache]` means that the file cannot be written; that lane then checks
  from scratch and its result is still valid. To start over, delete
  `.cache/tsc`. A lane checks everything again when a declaration file that it
  imports changes, so the `@overdeck/contracts` build, which `pretypecheck`
  runs each time, uses `stableTypeOrdering` to write the same file for the same
  source.
- **Gates yield CPU.** Local host gates run as `nice -n 19`, and the whole
  verification worker runs under a systemd user scope with `CPUWeight=20`
  (default), so gates run slower when the dashboard or other agents are busy.
- **Logged times include the queue wait.** `runQualityGates` records the
  start time before calling `acquireQualityGateAdmission`, so both the
  `✓ "<name>" passed (<N>ms)` log line and the artifact's `durationMs` cover
  queue time plus every retry, not just the command's own run time.
- **Limits.** Each gate attempt has a 20-minute timeout, with a process-group
  watchdog 30 seconds after that. The whole verification worker has a
  65-minute budget counted from its first admission, not from launch — time
  spent queued before that first admission does not use the budget. A holder
  record older than 25 minutes, or one whose process has died, is cleared
  automatically.
- **Other time in the run.** The install and `workspace_packages` build steps
  (see [What a verification run does](#what-a-verification-run-does), step 4)
  are not admission-gated but still take wall-clock time; and the gates can
  run a second time at merge, adding another pass through the queue.
- **Changes to admission.** PAN-4546 allows two concurrent admission slots;
  PAN-4531 stops a run whose outcome is already decided before its next gate.
  Each change documents itself where it lands.

**Reading the logs.** Each worker writes
`~/.overdeck/verification-workers/<issue>/worker-<runId>.log` (issue id
lowercased):

```text
[quality-gate] Queued for CPU admission: PAN-1234 gate="typecheck" attempt=1/1 workspace=/…/workspaces/feature-pan-1234
[quality-gate] Admitted: PAN-1234 gate="typecheck" attempt=1/1 workspace=/…
[quality-gate] ✓ "typecheck" passed (912345ms)
```

The gap between `Queued` and `Admitted` is queue wait; the gap between
`Admitted` and `passed` is close to the command's own run time. The sibling
`state.json` carries `phase` (`queued` or `running`), `admittedAt`,
`currentGate`, and `currentAttempt`. The admission directory itself,
`~/.overdeck/verification-workers/admission/`, holds `owner.json` for the
current holder and one `waiter-*.json` per queued attempt.

### Choosing a project's local gates

When CI already runs a check as a required PR check, a local gate for that
same check only repeats it under the single machine-wide admission slot (see
[Why verification is slow](#why-verification-is-slow)) — it adds queue time
without catching anything CI would not catch anyway. Keep locally what CI
does not run, or what must fail before review ever starts.

The configuration the Overdeck maintainers run (per-machine
`~/.overdeck/projects.yaml`, not tracked in this repo) is an example of
applying that rule:

```yaml
overdeck:
  quality_gates:
    install:
      command: bun install --frozen-lockfile
      required: true
    typecheck:
      command: npm run typecheck
      required: true
    test:
      # Changed-file Vitest, root + frontend; deferred to CI in `ci` tests mode.
      command: >
        OVERDECK_VERIFICATION=1 npx vitest run --changed {{CHANGED_BASE}} &
        r=$!; (cd src/dashboard/frontend && OVERDECK_VERIFICATION=1 npx vitest
        run --changed {{CHANGED_BASE}}) & f=$!; rc=0; wait $r || rc=1; wait $f
        || rc=1; exit $rc
      retry: 1
```

`lint`, `build`, the frontend's strict typecheck, and the server bundle build
were dropped from that list, not because they do not matter, but because CI
already runs the equivalent of each one as a required check: `npm run build`
already runs `build:dashboard:server:bundle` and the frontend's strict `tsc`,
and `npm run typecheck` already runs `typecheck:frontend` — though
`typecheck:frontend` is a baseline ratchet (the error count may not grow), not
the strict zero-error check `build:dashboard:frontend`'s `tsc` runs, so the two
are not the same check. CI's `build` and `lint` jobs run both.

**A project without `quality_gates` (PAN-8059).** Verification then runs
`DEFAULT_GATES`, which cannot pass in every project:

- `typecheck` and `lint` run `npm run typecheck` and `npm run lint`, so they fail
  when `package.json` has no such script or does not exist.
- `test` also runs Overdeck's own dashboard tests, so it passes only in Overdeck.
  In `ci` tests mode verification drops this gate, and it does no harm.

Registration checks this once (`findProjectSetupGaps` in
`src/lib/projects/setup-gaps.ts`) and offers the gates that fit: one
`npm run <name>` gate for each of the scripts `typecheck`, `lint` and `test` that
`package.json` has. The test script that `npm init` writes does not count. A person
accepts the offer with `pan project finish-setup <key> --script-gates` or in the
last step of the Add-project dialog. Existing `quality_gates` never change. When no
script fits, set `quality_gates` in `projects.yaml` by hand. A multi-repo project
gets no offer.

An `install` gate such as `bun install --frozen-lockfile` is worth keeping
even though the runner always installs dependencies on its own: that built-in
install is warn-only (see
[What a verification run does](#what-a-verification-run-does), step 4), so an
explicit `install` gate is what turns a stale or broken lockfile into a real
failure instead of a log warning.

A host gate whose whole command is a plain install (`npm install`, `pnpm i`,
`bun install`) runs as the install that Overdeck itself runs, so it writes no new
lock file either (PAN-8058, see
[`package_manager`](WORKSPACE-DEPENDENCIES.md#package_manager)). The run log
names the command that ran. Every other text (`npm ci`, a command with flags,
`cd web && npm install`) runs as written, and so do container and remote gates.

A gate with a `path` also runs as written when its folder has no lock file and a
folder above it, up to the repository root, has one. That lock file can apply to
the folder, as in a workspace package. Two cases can then still get a new lock
file: a separate package without its own lock file below a root that has one, and
a Yarn workspace, where `npm install` adds `package-lock.json`.

Wherever a command runs as written and the project has no lock file, use a form
that writes none (for example `npm install --no-package-lock`), or the new lock
file blocks `pan done`.

The tradeoff: dropping a local `lint` or `build` gate means a lint or build
failure no longer blocks review from starting. It instead shows up after
review has already begun, as a red CI check — delivered to a live work agent
as a plain "CI FAILED" message, not counted against the verification attempt
budget. The merge gate still requires that check to go green before the PR
can merge, so nothing merges broken; it only changes when in the pipeline the
failure surfaces.

### Which lint runs where (PAN-6447)

| When | Command | What it covers |
| --- | --- | --- |
| Once, before `pan done` (work agent) | `npm run lint:changed` | ESLint on changed `src/` files (the whole tree if an ESLint config changed) plus every `lint:*` step except the three excluded ones below. |
| Before `pan done` (optional) | `npm run lint` | Every step. |
| `pan done` | the contract gates whose paths match | This includes `slash-command-manifest` and `hook-bundles`. |
| Verification gate | the project's `quality_gates` | The Overdeck maintainers' configuration has no lint gate; `DEFAULT_GATES` does. |
| CI | `lint-group` (`core`, `effect`) | Runs every step of `scripts.lint` on the PR head, the prompt trailer check among them; the required `lint` check needs both groups. |

Until PAN-7333 the changed-file lint ran after every item, 12.9 times per issue on average.

`lint:changed` excludes exactly three steps — `lint:effect-diagnostics`, `lint:skills`
and `lint:slash-commands` — because each one dominates the wall clock of a local run
on its own: a full tsc pass, and per-file grep spawns over every skill and every
slash-command. A failure in one of them still reaches the agent, but through the CI-failure
relay (`ci-failure-feedback.ts`, PAN-1801) as a red CI check, not as a
verification failure; unlike a red test job, it is not counted against the
verification attempt budget. `npm run lint:changed -- --list` prints the plan (which steps
run, which it skips and why) without running anything.

Every work agent runs these guards before `pan done`, so a guard must not start a program for
each file or each match (PAN-7178: `lint:changed` started more than 14,800 programs, and
starts about 180 now; keep it under 200). Count with `strace -f -c -e trace=execve`
(calls minus errors); lines of a plain `strace` log can be split and are easy to miss. Pass the whole file list to one `grep`, `rg`, `perl` or `node`, and read
file contents at a commit with one `git cat-file --batch`.
`tests/unit/scripts/guard-process-count.test.ts` fails when one of the guards it lists
starts more programs for 40 files than for 5; add a new per-file guard to that list.
`lint:changed` runs each step's command from `package.json` directly, without `npm run`,
unless the step has a `pre` or `post` script.

The verification pass status (the `overdeck/test` commit status) names the quality
gates that actually ran, instead of always naming the same two fixed gates — see
[verification-status-text.ts](../src/lib/cloister/verification-status-text.ts) and
the passages below.

### One full-suite run per push, on CI (PAN-3965)

For a project with CI, the verification gate runs **the project's non-test
quality gates only** (`DEFAULT_GATES`: typecheck and lint) on the host (plus
any other non-`test` gate the project declares, and the local test-skip diff
check below). The quality gate named `test` is not run; the **CI test job on
the PR head is the test gate**:

- Merge readiness requires the CI test job to have **passed on the PR head**,
  not just every present check to be green (#4021, see
  [The merge gate](#the-merge-gate-4016-4021-4036)): at least one check the
  test matcher recognizes (the `test` aggregate, `test-shard (N/4)`,
  `test-browser`, …) must have concluded `SUCCESS`. No test check, or a test job
  that only `SKIPPED` (a path filter, a job-level `if:`, a renamed or deleted
  job), blocks the merge. `PrFacts.testChecks` is the verdict over just the
  test job; `PrFacts.testJobSucceeded` is the positive evidence. The matcher
  also recognizes commit-status CI (PAN-4589, `isCiTestRollupCheck`): a
  `status` whose `context` it names directly, or a Dagger Cloud status whose
  check path has a test segment — see
  [Dagger Cloud checks](#dagger-cloud-checks-pan-4589).
- A red CI test job reaches the work agent through
  `src/lib/cloister/ci-failure-feedback.ts` (fired by the `check_run`,
  `check_suite` and `status` webhooks). The webhook route runs the handlers
  detached after the 200 response and logs a failed dispatch as
  `[webhook] Dispatch failed for <event>` (until PAN-4432 an interrupted
  `Effect.forkChild` meant no handler ran). When a `check_run` or failing
  `check_suite` payload lists no pull requests, the handler resolves the PR
  from the head branch and accepts it only when the forge reports it open at
  the same head SHA. A check that ran on another commit than the head of the
  pull request in the event starts no relay: a push cancels the checks of the
  commit before it, and their events name the new head (PAN-7509). Relays of one
  head that wait for each other share a read of the pull request and of its
  failures, but only one that began after their event came in
  (`cloister/reads-after-events.ts`). An answer that only says that the read
  failed is not shared: the next relay reads for itself. For a CI-mode project the relay reads
  the PR's checks, and when the test job is red on the head the webhook
  reported, it records the failure once per head as a per-run verification
  artifact (`via: 'ci'`), appends
  `verification.failed { failedCheck: 'test', cycleCount, via: 'ci' }` to the
  pipeline journal, and delivers `VERIFICATION FAILED … Failed check: test`
  through the same feedback door as the local gate
  (`cloister/verification-escalation.ts`: rework owed, slot resolution,
  resurrection, needs-you when nothing is reachable). On the plain CI FAILED
  path, a message the work agent does not accept raises a needs-you row.
  Every relay decision not to deliver logs one `[ci-failure-feedback]` line
  with its reason. A webhook missed while the dashboard is down is not
  replayed; nothing polls for it.
- **What the CI failure feedback contains (PAN-4534).** The relay reads the
  failing checks (conclusion `failure` or `timed_out`) from the PR head's
  **check runs**
  (`GET /repos/{owner}/{repo}/commits/{sha}/check-runs`,
  `cloister/ci-check-run-failures.ts`), which conclude per job, so the failing
  shard is found while its workflow run is still in progress. It reads every
  page of check runs. An aggregate job (the `test` job that only echoes
  `test-shard: failure`) is dropped only when its own log reports a failing
  same-prefix job as `<job>: failure`; a same-prefix check that failed on its
  own is kept. For each failing GitHub Actions job the feedback
  file has a section with the check name, its job-log command, its details
  URL, and an excerpt of the job log
  (`GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`): from the first
  Vitest `FAIL` line through the `❯ file:line` frames to the
  `Test Files … failed` summary, about 2000 characters, or the log's tail when
  it has no Vitest failure. A log GitHub has not published yet is re-read with
  backoff for about two minutes per job (the jobs are read one after another);
  if it never appears, the section still names
  the check and its URL. Only when no check run reports a failure does the
  relay fall back to the completed failed workflow runs (`gh run list`). If
  that finds nothing either, the feedback still names the failed check the
  `check_run` webhook fired on, with its link and job-log command, when that
  check ran on the PR head and failed or timed out. A cancelled check (a push
  cancels the previous commit's in-progress jobs, and GitHub reports them with
  the PR's new head) is not reported, so no feedback is written. A failing
  job whose check also fails on main is marked inherited from main.
- **A setup that failed at the network (PAN-7556).** When a download or a
  checkout fails at GitHub, no test ran and the agent has nothing to repair
  (`cloister/ci-setup-failure.ts`). A failed job is a *setup failure* when both
  are true: its step `setup failed: network` ran, and the output of the setup
  step that failed names a network error. A job whose first failed step is `The
  jobs it needs passed` only collects other jobs. The relay reads the steps
  (`actions/jobs/{id}`) only when a job log on the head has the line. When
  every failed job on the head is one of these two, and at least one is a setup
  failure, the relay does one of three things:
  - **Holds** until the check suite has finished, because GitHub does not run a
    run again while it still runs. Nothing is written, sent or counted.
  - **Runs again**, when the check suite of a setup failure has finished and
    its run is on attempt 1: `rerun-failed-jobs`, with up to three tries. It
    reads `run_attempt` from GitHub before each request, so a second event or a
    lost answer starts no second rerun. Nobody is told. The relay remembers
    every failed job of that suite, also `test` and `lint`, and ignores a late
    event about one, or one that GitHub still lists.
  - **Reports**, when a job is on attempt 2 or later, or GitHub refused the
    rerun three times. The work agent gets one message for each run, not for
    each job, that no test ran and that its code is not at fault. It is not a failure of the test gate and uses no
    attempt.

  Any other failure on the head, a failed setup step without a network error
  (a missing ref, a lockfile error), or a cancelled job in the same suite is
  reported and counted as before, and nothing runs again. The end of the suite
  comes from the `check_suite` webhook; if that event is lost, the pull request
  stays red without a message. Another project gets this behavior when its
  workflow uses the same two step names; `.github/workflows/ci.yml` and
  [BUILD.md](BUILD.md), "Downloads and checkouts in CI", show how. A red `main`
  is a different path (`services/red-main.ts`).
- **Semgrep checks (PAN-4592).** A failing check whose name
  `isSemgrepCheckName` accepts (`semgrep`, `Semgrep OSS`, `semgrep / scan`;
  not `semgrepx` or `run-semgrep`) gets the Semgrep findings excerpt instead
  (`extractSemgrepFindingsExcerpt`: from the `N Code Finding(s)` line through
  the `Ran N rules on M files` line, about 2000 characters), followed by
  instructions to fix each finding, rescan with the managed Semgrep CLI, and
  suppress only a confirmed false positive with
  `nosemgrep: <rule-id> -- <reason>`. In blocking mode a scanner error (a
  non-1 exit, or a failed `git merge-base`) also fails the check; the
  instructions tell the agent that an excerpt with no `Code Finding` block is
  such a failure, with nothing to suppress. A Semgrep check is never the CI
  test gate.
- **A later failure on the same head (PAN-4625).** The relay records, per
  issue, the head it last delivered feedback for and the failed check names
  that feedback named. A later relay for the same head (a `test-shard (4/4)`
  that fails after `lint` already relayed) reads the failing checks again and
  writes a new feedback file that names only the checks not yet delivered,
  with one line naming the earlier ones that are still failing. The agent gets
  a new CI FAILED message for it. A relay that finds no undelivered check, or
  whose triggering check was already delivered, sends nothing. The record is
  in memory only, so a dashboard restart forgets it. In a
  `verification.tests: ci` project, a counted test-gate failure on a head
  replaces this rule: its feedback names every failing check, and a later
  relay for that head is a replay that is not delivered.
- **Attempt budget.** A CI test failure counts against the local gate's budget
  (`VERIFICATION_MAX_CYCLES` = 3, `cloister/verification-cycles.ts`), read
  from the same per-run artifacts. The local count is per head — every commit
  resets it — and CI runs once per head, so CI failures are also counted
  across heads: `readCiTestFailureStreak` counts consecutive heads whose CI
  test job failed, back to the last head whose test job passed. Since PAN-6338
  each red CI record lists its failing test checks (`ciFailedChecks`: the
  counted FAILURE/ERROR checks, without an aggregate check such as `test` when
  a job it needs failed with it). The count also stops at the first earlier
  red head that shares no failing check with the current one, so an agent that
  fixes one failure and meets a different one starts again at attempt 1. A
  record with no check names (no per-check detail, or written before PAN-6338)
  counts as the same failure. The attempt number is the larger of the two
  counts. The stuck pause (`escalateVerificationStuck`) fires on the third
  consecutive red head failing on the same check, or by the local rule on
  the per-head count (a second failure of the same check at one head). The
  stuck notice itself never lifts that pause (#4019): while the whole-issue
  agent holds it, the verification feedback door (local gate
  and CI test gate) skips the resurrection ladder, a still-live pane gets the
  notice queued to its mail (a paused agent is never resumed to receive a
  message), and a needs-you says the agent is waiting for the operator. The
  ladder re-reads the pause when it reaches the agent, so a stuck pause that
  the other gate set while this delivery was resolving its target is kept too.
  Further verification failures keep holding it. Exactly four things lift
  the stuck pause: a local verification pass, a CI test-gate pass on the PR
  head (`recordCiTestGatePass`; both through `liftVerificationStuckPause`),
  `pan unpause`, and an operator start that clears the start gates
  (`pan start --force`). Review and UAT feedback still go through the
  resurrection ladder, which lifts any `needs-you:` pause (PAN-2461), this
  one included. A green CI test job (a `check_run` success for the test job,
  or a `status` success for a test status, confirmed against the PR checks)
  records a passed CI artifact — the reset. A green run after a red one on
  the same head is the newest result for that head, so it re-opens the
  verdict the red run failed (PAN-6178, next section).
  What is not counted (review of #3993): a red test job on a `strike/` or
  `bypass/` PR (it is not the work agent's branch; the relay falls back to the
  plain CI FAILED message, which reaches only a live work agent); a test job
  whose failing checks all ended `CANCELLED`, `TIMED_OUT`, `STARTUP_FAILURE`,
  `STALE` or `ACTION_REQUIRED` (only `FAILURE`/`ERROR` are verdicts on the
  code); an aggregate test check that failed only because the test jobs it
  needs were cancelled (PAN-6178); a test job whose failing checks are all failing on the default
  branch too (inherited from a red `main`); and a failure while the default
  branch's test verdict is unknown. The default branch's verdict is its newest
  commit (of the last 10) whose test checks all finished decisively: main's CI
  is often still running on HEAD, a bookkeeping commit carries no test checks
  at all, and a cancelled run says nothing (PAN-4618,
  `cloister/ci-default-branch-tests.ts`). It reads both check runs and commit
  statuses (PAN-4589) — a Dagger Cloud status is mapped to a check run
  (`commitStatusAsCheckRun`) before the verdict is judged. When no such commit exists, or the
  forge cannot be read, the failure is not counted; the plain CI FAILED
  message still reaches a live work agent. Relays for one issue
  run one at a time, so concurrent webhooks for one red head (the shards of a
  matrix, the aggregate job, `check_suite`) count it once. A report for a head
  already recorded (a duplicate webhook, a replay after a restart) is never
  re-delivered: the per-run record is the idempotency key, so a replay cannot
  re-open rework past the budget or lift a stuck pause. The record is written
  only once the feedback file exists (review of #4017): if that write fails,
  the head stays unrecorded (the next report retries it) and a needs-you row
  says so; a delivery door that throws after the record also surfaces
  needs-you. CI results are per-run
  records only; `verification-latest.json` stays the local gate run's record.
  Re-requesting review on a head whose CI test job is already red fails the
  `test` gate again instead of passing on the non-test gates alone. The runner
  looks the CI verdict up under the eight-character PR head the relay
  recorded it for. In a polyrepo workspace that is the primary member repo's
  head (the first required repo in `workspace.repos`), never the wrapper
  repo's HEAD, which no PR points at (PAN-4624, `ciVerdictHead8` in
  `cloister/verified-head.ts`). This holds for the launch head and for a head
  an agent commit moved to during the run. A standalone workspace reads the
  verdict for its own HEAD, as before.
- The verification artifact lists only the gates that ran on the host and
  names the handed-off gate in `deferredToCi: ["test"]`. The `overdeck/test`
  status still posts (branch protection requires the context) with a
  description that lists the gates that ran, followed by "; tests run on CI".

`projects.yaml` chooses per project:

```yaml
verification:
  tests: ci      # or: local
```

### Bookkeeping commits skip CI and superseded runs are cancelled (PAN-4618)

Most commits on `main` are bookkeeping pushes that touch only `.pan/**`
(plan/task/continue state) or `.overdeck/memory/**` (curated facts), with no
code to verify. CI's `push` trigger (`.github/workflows/ci.yml`) carries
`paths-ignore: ['.pan/**', '.overdeck/memory/**']`, so a pure bookkeeping push
starts no `CI` workflow run at all. GitHub evaluates path filters against the
*whole push*, not per commit: a push that mixes a bookkeeping commit with a
code commit still runs CI once, at the pushed tip. The `no-planning-on-main`
guard workflow has no path filter and always runs, so every push to `main`
still gets at least one check.

`ci.yml` also carries a workflow-level `concurrency` group
(`ci-${{ github.event.pull_request.number || github.ref }}`). PR and `uat/**`
batch pushes use `cancel-in-progress: true`: a newer push's run cancels
whatever run was still in flight for the same ref, so a burst of PR updates
leaves only the last push's run to finish.

`main` pushes share one group, `ci-refs/heads/main`, with
`cancel-in-progress: false` (PAN-6765). A running main run is never
cancelled, so main always reaches a verdict however fast PRs merge — the
problem PAN-6630 fixed, when every main push cancelled the run before it and
main went hours with no verdict. While a main run is in progress, a newer
push waits as the group's one *pending* run. GitHub's concurrency queue
("Control the concurrency of workflows and jobs", docs.github.com) replaces
a pending run when a newer one joins the group, and marks the replaced run
`cancelled`. So during a merge burst only the oldest push (already running)
and the newest push (pending) run in full; each commit between them is
covered by the newer run, whose commit contains it.

PAN-6630 first gave each main push its own group (`github.sha`) so that no
main run was ever replaced. That made every merge run the full suite (~115
runner-minutes) even though only the newest result decides anything, and it
queued about 85 minutes of runs behind a merge burst on GitHub's free-tier
concurrency (PAN-6765). The shared group keeps PAN-6630's guarantee (the
running run finishes) and drops only runs that a newer run supersedes.

Both rules mean a commit — including the newest one — commonly has no
decisive CI run: the bookkeeping path filter starts none, and a superseded
pending run ends `cancelled`. Neither is a signal the forge is
unreachable or that the code is broken. The newest main run is never a
superseded one (the run that replaced it is newer), so a `cancelled` newest
run still means an operator or a runner failure cancelled it. Readers of
main's CI treat a commit without a decisive run as "keep looking," not
"unknown":

- **The default-branch test verdict**
  (`cloister/ci-default-branch-tests.ts`) scans up to 100 commits, skipping a
  commit with no test checks (`no-tests`) or an indecisive one (`cancelled`,
  `stale`, …) for free, and gives up only after 10 commits whose test checks
  are genuinely still running. A full 100-commit page with no test checks at
  all returns `null` (unknown); fewer than 100 with no test checks returns an
  empty set (the branch runs no test checks).
- **DoD row 6's later-green fallback**
  (`lifecycle/dod-later-green.ts`, `findLaterGreenDefaultBranchRun`) scans up
  to 50 commits on `main`'s history that descend from the merge
  (`--ancestry-path`, second parents included), skipping a candidate for
  free that carries no CI run this run's `MainVerifyRule` can judge, and
  spends its 5-candidate probe budget only on commits that actually carry
  one. In named mode a candidate missing any required check is skipped; with
  no list (all-checks mode) a candidate on which no check ran at all, or
  which lacks any check that ran on the merge commit, is skipped. A green
  candidate off `main`'s first-parent line counts only when GitHub Actions
  ran a `push` build of it on `main`.
- **The Command Deck CI chip** reads `resolveCiHead`
  (`ci/project-ci-github.ts`): the `head_sha` of the newest `push` run of
  `.github/workflows/ci.yml` from the Actions workflow-runs endpoint, not the
  branch head. It falls back to the branch head when the project has no such
  workflow. Both the REST fill (`overdeck/project-ci-fill.ts`) and the
  `check_suite` webhook (`webhook-handlers.ts`) verify against this CI head.
  The fill asks once per commit whether the workflow is missing. After a
  restart the record is empty until the first fill, 2 minutes after the start.
  The fill puts back what was kept while the local GitHub state still names the
  same commit and the same result, and reads only the projects where it does
  not (PAN-7437, [GITHUB-STATE.md](GITHUB-STATE.md)).
- **The Flywheel** reads main's CI by the same rule: the red-main verdict is
  the newest run that concluded `success` or `failure` (skipping queued,
  in-progress and `cancelled` runs), and the deploy rule is
  `pan reload --green`: deploy the newest commit on `main` whose CI passed,
  never wait for the verdict's tip to turn green (PAN-7036). The Flywheel page's
  health strip (`flywheel/health.ts`) shows the same verdict: the newest of
  the last 20 completed main runs that concluded `success` or `failure`, so a
  superseded `cancelled` run never replaces it (PAN-6765).
- **DoD row 6 provenance** (`lifecycle/dod-main-provenance.ts`) counts any
  `push` run of a commit on `main`, whatever its conclusion; it only proves
  where a candidate was built, and the green check itself is judged
  separately.

#### CI job layout and runner cost (PAN-6765, PAN-7199, PAN-7336)

At most 40 jobs run at once (measured on 2026-12-24; macOS has its own limit). A
full `CI` run has about 29 jobs and takes about 190 runner minutes, so two runs
at a time fill the limit and every further job waits. A run works in
two stages:

1. **`dist` builds once.** It runs `npm run build` without the frontend's type
   check (`SKIP_FRONTEND_TYPECHECK=1`; `build (22)` checks the same tsconfig, and
   `clean-install` runs the full build), uploads every file the
   build wrote as the `build-output` artifact, and does nothing else, because
   most jobs wait for it. The jobs that install the packed package pack it
   themselves (`.github/actions/bare-host-subject`). `integrations` runs beside
   it. It is also the path check of the run (below), so `mobile-android` and
   `clean-install` start after it.
2. **Every other job needs `dist`** and unpacks its output with
   `.github/actions/restore-build` instead of building again. Add a job that
   needs built files the same way. `clean-install` builds by itself, because
   the clean build is what it tests. The action decompresses the archive to a
   file before `tar` reads it: macOS `tar` runs `zstd` through a pipe that it
   closes early, and `zstd` then failed at random (PAN-8266).

`build (22)` is a required check on main. It keeps the type check and the CLI
smoke, and it runs (and fails) when `dist` failed, so it never disappears as a
skipped job. The bare-host jobs need only `dist`, so they do not wait for the
type check (PAN-6111).

**Jobs that a pull request can skip (PAN-7336).** The first step of `integrations`
says which paths changed. On a pull request `mobile-android` runs when the phone
app or something it bundles changed (the dashboard frontend, `packages/`, a few
files of `src/lib`), and `clean-install` when a manifest, the lockfile, a build
configuration or a script changed. A change in `.github/` runs both. They run
without a clear "false" from the path check too. On `main` and the batch branches
they always run. The non-blocking flake lane runs only there.

`test` needs every job that runs tests, directly, so it waits for a runner only
once. It accepts the skipped `mobile-android` only on a pull request whose path
check passed and said "false"; any other skip is red.
`tests/unit/ci-workflow.test.ts` runs that script, fails for a new job that
`test` does not need, and computes what the phone app imports. `test-browser` runs
the browser specs and the Anywhere AC-1 two-machine test. `test-frontend (N/3)` runs every
frontend test file except those in `scripts/frontend-test-exclusions.txt`, in
three shards; the first also runs the desktop suite and the resource-discovery
benchmark. See [TESTING.md](TESTING.md), "Frontend unit tests in CI".

`test-e2e-shard` runs the frontend Playwright specs in six parts. Its matrix is
the only place with the number. Measure the specs again when a part takes more
than 12 minutes; the limit of a part is 30 minutes (look at it again when a good
run on `main` passes 22 minutes). See
[TESTING.md](TESTING.md), "Frontend Playwright specs in CI".

More jobs are not always faster: jobs over the limit wait for a free runner.
Before you split a job, look for work it repeats.

The longest path is `dist`, then `bare-host-linux` (about 11 minutes). That
smoke waits through about 5.5 minutes of measuring and settling windows, which
are calibrated and must not be shortened (PAN-5836).

The `CI time budget` workflow runs daily (`scripts/ci/job-budget.mjs`). It
compares each job's median time over the last 8 successful main runs with its
budget (8 minutes, 9 for `bare-host-linux`) and names the jobs over it in one
open issue, "CI: jobs over their time budget".

Jobs that feed the `lint` or `test` aggregator are never skipped on `main` by
a path filter or an `if:` condition; only a failed `dist` skips them. There the
aggregator requires each one to conclude `success`, so a skipped job fails it, and
DoD row 6 requires both names on main. The workflow-level `paths-ignore` must equal
`BOOKKEEPING_PATH_GLOBS` in `cloister/bookkeeping-paths.ts`, so docs-only pushes
are not added to it; contract tests also read docs, so a docs-only change
can still turn `test` red.

#### Dagger Cloud checks (PAN-4589)

A Dagger Cloud project reports its checks as commit statuses, not GitHub
Actions check runs: the GitHub Statuses API has no `name`, `status` or
`conclusion` field, only a `context` (the check path, e.g.
`golang/packages/tests/test`) and a `target_url` pointing at
`https://dagger.cloud/...`. `isCiTestRollupCheck` recognizes one when any
`/`-separated segment of its `context` matches the test-check matcher and its
`target_url` is `https://dagger.cloud/...` or an `https://*.dagger.cloud/...`
subdomain:

- Test checks: `go-client/test`, `golang/packages/tests/test`,
  `test-split/test-llm`.
- Not test checks: `python-client/format`, `helm/lint`,
  `engine-lab/wcprof-report-test`.

Detection only reads `.github/workflows` files, so it cannot see commit-status
CI on its own — a Dagger Cloud project must set the mode explicitly:

```yaml
verification:
  tests: ci
```

Until it does, the mode-detection reason names the gap: a project root with
`dagger.toml` and no qualifying workflow gets the reason `no GitHub Actions
workflows; dagger.toml present; set verification.tests: ci if Dagger Cloud
checks are on` instead of the plain `no GitHub Actions workflows`.

A failing Dagger Cloud test status is named in CI failure feedback with its
own `## Failing test checks reported as commit statuses` section: the check's
name, its conclusion, its `target_url` under `Details:`, and a
`` `dagger check dag://<check path>` `` line to rerun just that check.

Unset, the mode is `ci` only when the project has a `github_repo` and a
GitHub Actions workflow (in the project root or a polyrepo member) that runs on
`pull_request`/`pull_request_target` (or on `push` for feature branches) and
defines a job whose check name the test matcher recognizes (`test`, `tests`,
`test-*`, `test (…)`, or a reusable workflow's `test / <inner job>`: its
`name:`, else its id). A `pull_request` `branches`/`branches-ignore` filter is
read against the project's PR base branch (`pr_target`, else
`default_branch`, else `main`), and a job whose `if:` plainly cannot run on a
PR (it tests `github.event_name` without `pull_request`, or pins `github.ref`)
is skipped. `paths` filters, other `if:` expressions and the inside of a
reusable workflow are not evaluated. Otherwise the mode is `local`:
release-only, docs, schedule or dispatch workflows, or a test job named
something the matcher misses, would otherwise drop the local test gate for a
CI job that never runs. `local` keeps the `test` gate on the host exactly as
before. The runner logs the mode with its reason and records both in the
artifact's `testsMode` field. The CI-failure relay is GitHub-webhook-driven, so a GitLab
project that sets `tests: ci` gets the merge gate (a green pipeline) but no
automatic agent feedback for a red test job. GitLab reports one pipeline
verdict, not per-job checks, so there the green pipeline is the whole test
requirement.

Work agents run only the tests they touched (the work prompt names
`npx vitest run <files>` only in a vitest project, and says "the suite runs on
CI" only in a CI-mode project); reviewers never run the suite — they read the
CI result on the head (`gh pr checks <pr>`) where tests run on CI.
Since PAN-7333 a work agent runs an item's tests after it closes the item, in the
background, one run per agent at a time, and runs the touched tests of the whole
issue once more before `pan done`. Where the project has the `related-tests`
contract gate, `pan done` itself runs that last test run, and the agent runs by
hand only what imports cannot show; before `pan review request`, which has no
preflight, it runs `npm run test:related` itself (PAN-7337). A red background
result is rerun once on a clean tree before the agent believes it.
[roles/work.md](../roles/work.md) "Local gates" holds the rule.

### CPU and memory admission (PAN-4311, PAN-4546, PAN-5248, PAN-5285, PAN-5520, PAN-5621, PAN-5623, PAN-6448)

Before each local gate starts, it waits in a machine-wide FIFO queue under
`~/.overdeck/verification-workers/admission/`. Direct local Vitest runs,
local Playwright runs and every `tsc` lane run through
`scripts/tsc-admitted.mjs` or a whole chain run through
`scripts/gate-admitted.mjs` join the same queue. Up to `resources.quality_gate_slots` gates hold admission at
once (default 2; set it in the global `~/.overdeck/config.yaml`, because a
project `.pan.yaml` value is ignored). A gate that would run beside another one
is admitted only when its CPU sample is unpressured both before and 1.5 s after
it takes its slot: utilization below 75 %, and, from 50 % utilization, CPU PSI
`some avg10` below `resources.quality_gate_psi_start_avg10` (default 25), or
load per core below 1 where PSI is unavailable. Under pressure one gate still
runs, a short one may run beside it, and any other waits for a bounded time (see
"Under CPU pressure" below); running gates keep their slots and nothing is
preempted. The file layout and stale-owner
reclaim are described in the CPU-pressure bullet of
[Agent Auto-Resume Gates](#agent-auto-resume-gates).

**Where a check reads the settings (PAN-7471).** The queue parses the global
`config.yaml` itself (`src/lib/cloister/quality-gate-settings.ts`), with the
same rules as the full loader, and reads it again on every full poll: the slot
count, the reserves, the CPU bypass and the starvation bound. That module never
imports `config-yaml/load.js`, `defaults.ts`, `merge.ts`, `effect` or
`@overdeck/*`, and code that runs under Vitest's `globalSetup` must not load the
config modules. That import failed in two ways, and each silently counted 2
slots, which the judge of the queue applied to every waiter:

- It throws inside Vitest's `globalSetup`. `effect` reads the stack of an
  `Error` while it loads, and with `experimental.fsModuleCache: true` Vite's
  stack hook throws `TypeError: code.charCodeAt is not a function`.
- It rejects when the worktree's `@overdeck/contracts` build is older than its
  source, as in a `tsx` check.

Admission also checks memory (PAN-5248). A gate starts only while
`MemAvailable − reservations − footprint ≥ resources.governor_soft_reserve_gb`
(the memory governor's "hold new agents" level, read from the global config).
The estimate and the reserve are re-read on every poll (PAN-5285), so
correcting a footprint file or lowering the reserve reaches gates that are
already queued, without killing them:

- **Footprint.** The gate's estimate is the largest of the last 5 peak RSS
  values recorded for its footprint key, or 2.5 GiB when none exists. The
  estimate is clamped to `memTotal − soft reserve`, so a gate larger than the
  host can hold still starts once memory recovers. Peaks live one file per key
  in `~/.overdeck/verification-workers/admission/footprints/`. A typecheck key
  (`tsc:…`, `chain:typecheck` or `gate:typecheck:…`) also keeps the largest
  peak of the last 7 days among its 5 (PAN-6116): a typecheck that reuses
  earlier results needs much less memory than one from scratch, which one a
  waiter will be is unknown before it starts, and five fast runs in a row must
  not lower the memory reserved for the next full check.
- **Keys.** `tsc:<tsconfig path>` for a typecheck lane,
  `vitest:<cwd relative to the repo root, or .>:<suite|named|heavy>` for a
  local Vitest run, `gate:<name>:<raw gate command>` for a verification gate,
  and `chain:<npm script>` for an admitted chain (`chain:typecheck`,
  `chain:lint:effect-diagnostics`, PAN-5617). A chain's peak is its process
  tree's peak, which is its largest lane's, because its lanes run in series;
  lanes inside a chain record no peaks of their own.
  `playwright:workers-<n>` for a local Playwright run, `<n>` being the workers
  it can keep busy: one per named spec file on the command line, or the full
  worker count when any filter is not an existing spec file (including an
  option value such as `--output <dir>` passed as its own argument), when
  there is no filter, with `--repeat-each`, or when `fullyParallel` is set
  (PAN-7024). Placeholders such as `{{CHANGED_BASE}}` stay literal in the key. A Vitest
  run is `named` when every filter is an existing file (Vitest's
  `<file>:<line>` location form counts), however many there are, because
  `maxWorkers` bounds how many files run at once (PAN-6448). Vitest matches
  filters as path substrings, so anything else counts as `suite`: no filters,
  a directory (`vitest run tests/unit`), or a pattern such as `.test.ts` or
  `admission`. `npm run test:frontend` names no file, only `--exclude` flags,
  so it is a `suite` run. A `named` run is `heavy` when any named file lies under
  `tests/e2e/` or `tests/playwright/` (relative to the repo root) or ends in
  `.slow.test.ts`, because those start a browser or a Vite harness, so a
  multi-GB e2e peak never becomes the estimate for a two-file unit run
  (PAN-6541). The shapes never share peaks, so a full-suite peak from
  `npm test` no longer becomes the estimate for `vitest run <file>`
  (PAN-5285), nor does a heavy run's peak become the estimate for a light
  `named` run (PAN-6541). Peaks stored under the old shapeless `vitest:.` key,
  or under the PAN-6448 `files` shape, are no longer read; the first `named`
  or `heavy` run per cwd uses the 2.5 GiB default.
- **Peaks.** A peak is the largest sum of `VmRSS` over the gate's process tree,
  sampled every 2 s. It is recorded only when the gate's own teardown runs:
  not on a memory-reason timeout or a forced kill (a Playwright hold-limit
  stop, PAN-7024). A signal a gate catches and still shuts down from on its
  own — a plain Ctrl-C included — still runs that teardown and records
  whatever was sampled up to that point. macOS records no peaks and keeps
  the default estimate.
- **Reservations.** Every live owner reserves the part of its footprint it has
  not allocated yet: `footprint − (current tree RSS − RSS baseline)`, floored
  at 0. The baseline is the owner's tree RSS just before it took its slot, so
  the acquiring process's own memory does not count as growth. Container gates
  (`container: true` with `container_name`) reserve their whole footprint until
  they release, because their memory never shows in the host process tree, and
  they record no peak. Owners from older checkouts carry no footprint and
  reserve 0.
- **Re-check after settling.** After the 1.5 s settle, the waiter samples
  memory again against the other live owners and gives its slot back if the
  rule now fails, exactly as it does for CPU.
- **Failure modes.** An unreadable MemAvailable skips the memory rule (slot and
  CPU rules still apply). A memory-reason timeout fails closed:
  `scripts/tsc-admitted.mjs` prints `[gate-admission] refusing to start <key>:
  waited 30 minutes for memory (…)` and exits 75 without running `tsc`, and a
  local Vitest run stops with the same line. Every other admission failure (a
  CPU or queue timeout, a file-system error) runs the command unadmitted with
  `[gate-admission] proceeding without admission: <reason>`, except a local
  Playwright run, which refuses to start on every admission timeout (memory,
  CPU, queue or slots), not only a memory one, because it is much heavier than
  Vitest and the queue is slowest when the host is busiest (PAN-7024).
  `scripts/gate-admitted.mjs` exits 75 the same way on any admission timeout,
  whatever it last waited on (`[gate-admission] refusing to start <key>:
  waited 60 minutes for admission (last waiting on <kind>)`), because a chain
  that timed out behind other gates would otherwise start every lane
  unadmitted. After a setup failure that is not a timeout it runs the chain
  with `OVERDECK_GATE_ADMISSION=0` so its lanes do not each fail again. A
  chain waits up to 60 minutes for admission, a single lane 30, because a
  chain waits once behind holders that keep their slot for a whole chain.
- **Playwright hold limit (PAN-7024).** A local Playwright run is told to stop
  10 minutes after it takes its slot, and the processes of a run that does not
  stop in the following minute are killed before the slot is released, so no
  run holds a slot for longer than about 11 minutes — well under the
  25-minute stale-owner reclaim above, so the queue never loses track of a
  held slot while a run is still within its limit. The process tree for that
  kill is read straight from `/proc` (Linux only), not from a spawned `ps`,
  so a missing or hung `ps` binary cannot stop it from finding and killing a
  leftover process; off Linux, or on the rare host where `/proc` itself
  cannot be read, it falls back to the same `ps`-based reader every other
  gate uses, where a failed read still releases the slot without killing
  anything.
- **Passing a memory-blocked head (PAN-5285).** FIFO yields to memory, and to a
  short gate under CPU pressure (see "Under CPU pressure" below). A waiter may
  pass the waiters ahead of it when every one of them is blocked on memory; each waiter judges the ones ahead from their tickets with the same
  memory reading, so the first waiter that fits starts and the rest keep their
  places. A waiter ahead that fits, or that waits on a slot or on CPU, keeps
  everyone behind it in place. A waiter ahead that is hopeless (memory-blocked
  and unable to start alone even once the running gates finish, see below)
  never keeps anyone in place, and the first waiter behind only hopeless
  waiters takes the head's role: memory clock, run-alone admission and the CPU
  clock (PAN-6448). A waiter that loses the role drops both clocks; the
  queue's memory marker keeps its episode.
- **Admitted alone (PAN-5285).** Later gates may pass the head for 5 minutes,
  counted from the first poll where the head failed the memory rule as head,
  or from the start of the queue's memory episode when that is earlier (see
  the next bullet).
  Time the head spent waiting on a slot or on CPU before that poll does not
  count. Once started, the clock keeps running through later slot or CPU
  waits, and it clears only when the head fits. The head writes that moment into its ticket
  (`memoryBlockedSince`) so the waiters behind it see it. After that the head
  is due to run alone only if it would leave the hard reserve free once the
  running gates finish (PAN-6448). For that check, each running gate's
  observed process-tree RSS is added back to MemAvailable; container gates and
  unreadable trees count nothing, so such a head may be passed while a
  container gate runs and becomes due once the check fits. While it is due,
  nobody passes it, the slots drain, and once none is held the head starts
  even though it fails the soft-reserve rule. A head that would not fit even
  then is passed like any memory-blocked waiter, keeps waiting, and times out
  after its 30 minutes; it is not refused early, because stack reclaim
  (PAN-5623) may still free memory for it. Its timeout counts as a memory
  timeout, so its caller refuses to start it, even when the gates passing it
  hold every slot at that moment. The safety floor is the governor's hard reserve: the head starts alone
  only while `MemAvailable − footprint ≥ resources.governor_hard_reserve_gb`,
  where the footprint is clamped to `memTotal − hard reserve` (not the soft
  reserve, which would under-count a large estimate). After the settle it
  skips the soft-reserve re-check but re-reads memory and both reserves, and
  gives its slot back if the hard-reserve check now fails or another gate
  joined it. A head that would break the hard reserve is
  never forced; smaller gates keep passing it until memory recovers or its
  wait times out. Tickets from checkouts older than PAN-5285 cannot run
  alone, so later gates pass them with no time limit. Such a ticket also froze
  its estimate and reserve at enqueue, so after a reserve change it can look
  as if it fits and still never start; one that has looked that way for 30 s
  with a slot free is treated as blocked on memory.
- **The memory bound counts per queue (PAN-7146).** The first head that fails
  the memory rule writes `memory-blocked-since.json` (`{"since": <ms>}`) in the
  admission root. A blocked head counts its 5 minutes from the earlier of its
  own `memoryBlockedSince` and that marker, and the waiters behind it judge it
  by the same time. So the first head of an episode waits the bound, which lets
  smaller gates pass and gives memory time to recover, and each later head that
  still fits above the hard reserve starts alone as soon as the slots are
  empty: one gate at a time, back to back. The marker shortens only the wait.
  The empty-slots rule, the hard-reserve check before and after the settle, and
  the passing of hopeless heads do not change. The episode ends when the first
  gate in the queue is admitted above the soft reserve, which deletes the
  marker. A gate that passes a memory-blocked waiter keeps it, because the
  waiter it passed is still blocked. So do an admission alone, a release, and
  an admission that had no memory reading or footprint. A marker that outlives
  its episode (nothing was admitted above the soft reserve after memory
  recovered) lets the next episode's first head start alone without the bound,
  still only above the hard reserve. `memoryBlockedSince` in the ticket stays
  the head's own time, because starvation detection counts from it. Gates from
  checkouts older than PAN-7146 neither read nor delete the marker: such a head
  waits its own 5 minutes, and newer waiters judge it by its own clock only
  (tickets say which with `admissionVersion`, 3 or higher reads the marker).
- **Starvation (PAN-5621).** The alone-admission rule above has a floor: a head
  stuck below the hard reserve can never start, even alone. Detection catches
  that case. While no owner holds a slot and the head has been memory-blocked
  for at least `resources.quality_gate_starvation_minutes` (default 15, above
  0 and under 30), and `MemAvailable < resources.governor_hard_reserve_gb` plus
  the head's clamped footprint, the primary dashboard's 30 s poll
  (`gate-starvation-service.ts`) opens a starvation episode: a durable record
  at `~/.overdeck/verification-workers/admission/starvation.json`. The poll
  reads memory only after the cheaper checks (empty queue, running owner,
  head not memory-blocked, under the threshold) all pass, so an idle queue
  costs no memory read; on macOS each read spawns four processes (PAN-5763).
  One episode
  produces one warning and one recovery, never more: a new head hands the
  episode over with refreshed figures instead of re-announcing, and a
  dashboard restart replays an unsettled announcement with the same id rather
  than sending a second one. Every successful admission writes
  `last-admitted.json`, so a gate that starts and finishes between two polls
  still closes the episode even though no owner file was ever seen. The
  episode closes when an owner appears or that marker advances past the
  episode's start ("admitted"), or when the queue is confirmed empty
  ("emptied"); a queue read that fails for any reason other than a missing
  admission root is unknown, never empty, and closes nothing. Both the warning
  and the recovery go through `emitActivityEntryOnce` and retry on the same id
  until they settle, so a crash between writing the record and sending the
  notification cannot lose or duplicate it. The three surfaces are a `pan
  status` line, an activity entry linking to `/flywheel`, and a phone push
  tagged `gate-starvation:<since>` (best-effort: `pushNeedsYouEdge` gives no
  delivery guarantee). Detection never changes an admission decision — it only
  reads the queue `fitsAloneAboveHardReserve` already computes. Freeing the
  memory a starved queue waits on is the stack reclaim below.
- **Stack reclaim (PAN-5623, follow-up PAN-5648).** While a starvation episode
  is open and its head still cannot start alone above the hard reserve, the
  primary dashboard's 30 s poll (`services/stack-reclaim-service.ts`) stops
  the workspace stack containers of one parked issue. Only the services
  `api`, `fe`, `frontend` and `server` are reclaimable; `dev`, databases and
  caches are never stopped, and a container belongs to an issue only through
  its exact `com.docker.compose.project` label. An issue is a candidate only
  when all of these hold: a non-main workspace of a registered project whose
  directory exists; at least one running reclaimable container in its compose
  project; no gate-queue owner or waiter for the issue or its workspace path;
  no active verification worker and no owed verification dispatch; not
  already reclaimed in this episode, and any open reclaim from an earlier
  episode has every container it named running again — one still naming a
  stopped container is not a candidate, so an overlapping reclaim can never
  stop containers a still-open reclaim is tracking and lose them; every live
  pane of the issue (review panes ignored) is a known-idle `work` pane at a
  turn boundary (`idle`, `done` or `exited` — not `idle` alone, since Herdr
  reports a parked agent as `done`); no merge run in progress: the issue
  does not hold its project's merge slot and has no `merge.attempted` under
  2 hours old without a later `merge.completed`/`merge.failed` (PAN-5834,
  re-checked under the stack lock before the stop); and
  the issue is parked, meaning an unresolved `blocked.declared` or a merge
  gate that answers `ready` (approval alone is not enough: green checks,
  mergeability and the UAT policy must also pass). The poll ranks every
  candidate by container memory (ties by issue id) and picks the first that
  is parked: a pending blocker declaration is free to check and selects
  immediately for any ranked candidate, but the merge gate itself — a network
  call — is asked for at most the three largest candidates without one per
  poll, so a blocked candidate ranked below that budget is never starved by
  candidates ahead of it that were never parked. The poll stops at most one
  issue, and at most once per issue per episode. Inside the per-workspace
  stack lock (`<workspace>/.overdeck/stack-reclaim.lock`) it re-checks every
  fact from fresh reads, journals `stack.reclaimed` naming the containers and
  their ids, reads the entry back, and only then runs `docker stop <id>`, so a
  crash never leaves stopped containers with no record. While a holder runs
  inside the lock it re-touches the lock file every 60 s, so a reclaim or
  restore that runs close to the lock's 5-minute stale threshold is never
  mistaken for a crashed holder and reclaimed out from under it; release
  removes the lock file only when its content still matches the token this
  acquisition wrote, so a holder whose lock was already reclaimed as stale
  never deletes a lock another process now owns. The stack starts again
  (`restoreReclaimedStack`, `workspace/stack-restore.ts`) when the issue next
  needs it, through one of three triggers (`turn`, `spawn`, `verification`):
  a `work`, `strike`, `test` or `uat` pane of the issue is working or mid-turn (the 5 s restore poll; a plan, review, worker, conversation or role-less pane never triggers it, PAN-5864),
  an agent is spawned for it (the spawn gate and the dashboard spawn route,
  before their health reads), or its verification starts. A failed
  `docker start` journals nothing, and the turn trigger retries it no sooner
  than 60 s after that failed attempt itself returns (not 60 s after the poll
  that triggered it, so a slow attempt cannot be retried early). `pan status`
  prints "stopped to free memory" for such a stack instead of STACK BROKEN
  while gating health reads stay strict, and when no agent runs for the
  issue it lists the stack under a "Stacks Stopped To Free Memory" section
  instead of leaving it out of both that section and Broken Workspace Stacks.
  A stack that held a network from Docker's pool gives it back with this stop
  and loses its containers; the restore then creates the stack again (PAN-8174,
  [The networks of workspace stacks](WORKSPACES-AND-PROJECTS.md#the-networks-of-workspace-stacks-pan-8174)).
  To start one by hand: `docker start <names>`, or `pan workspace up <issue>`
  when the network was given back (the activity entry prints the exact command).
- **Under CPU pressure (PAN-5520, PAN-7382).** CPU contention slows a gate down
  but does not break it, so pressure limits how many gates run and never stops
  the queue. A gate is *short* when at least 3 of the last 5 runs of its
  footprint key have a known run time and each of these took under 30 s; every
  other gate is *long*. `recordPeak` writes the run time (`ranMs`) beside the
  peak in `footprints/`, and a run from an older checkout has none and does not
  count. Under pressure one long and one short gate may run:
  - A gate starts without a CPU sample when no gate of its kind holds a slot. Of
    two that take a slot in the same moment, the one that took it first stays;
    the other gives its slot back if the host is still pressured after the
    settle.
  - A short gate may pass long waiters that fit the memory rule, because the
    running long gate holds them. It samples the CPU first: without pressure it
    keeps its place, since the first of them then starts by itself. It never
    passes a head that is past its CPU bound or due to run alone for memory, a
    short gate that fits, or a ticket from an older checkout
    (`admissionVersion` below 4), and it needs the normal soft-reserve verdict.
    When the long gate ends, the long head starts at its next poll, also while a
    short gate runs, so short gates cannot starve it.
  - Any further gate waits. The head records its first pressured sample as head
    in its ticket (`cpuBlockedSince`); a later low sample does not reset it, so
    a flapping sample cannot hold the head forever. Once that is longer ago than
    `resources.quality_gate_cpu_bypass_minutes` (default 10, under 30 so the
    head starts before the wrappers' 30-minute wait ends), it starts beside the
    running gates without another sample. The bound counts per gate: under
    lasting pressure it adds at most one gate per bound, up to the slot count.

  The memory rule applies to every one of these starts. Both CPU settings are
  read from the global config on every poll, so a change reaches gates that are
  already queued. A checkout from before PAN-7382 keeps its old rule: at the
  head of the queue it waits for the bound with empty slots, and holds the
  waiters behind it.
- **Pinned workloads are not pressure (PAN-5589).** PSI `some avg10` and load
  average are system-wide: they count every task waiting for a CPU, including
  tasks whose affinity mask (`taskset`) or cgroup quota confines them to a few
  cores. A new gate is not confined by that mask, so that stall does not apply
  to it. Admission therefore counts PSI (or load per core without PSI) as
  contention only while whole-machine utilization is at least 50 %
  (`QUALITY_GATE_CONTENDED_UTILIZATION_FLOOR` in
  `src/lib/cloister/quality-gate-cpu.ts`); 75 % utilization is pressure on its
  own. Seven encodes pinned to 4 of 24 cores read PSI 35 at 44 % utilization,
  which no longer holds gates.
- **Logs.** A waiting gate says why. The wrapper and a local Vitest run print
  `[gate-admission] <key> waiting for memory: available X GiB, reserved Y GiB,
  needs Z GiB, soft reserve W GiB`, `… waiting in the admission queue at
  position N behind <gate> (<issue>) in <workspace>`, `… waiting for a free
  admission slot` or `… waiting for CPU pressure to clear`. The verification
  worker logs `[quality-gate] Waiting for memory: <identity> available …` and
  `[quality-gate] <reason>: <identity>` for the other reasons, and sends them
  to the run log. A changed reason is printed at most once a minute. A gate
  admitted alone prints `[gate-admission] <key> admitted alone after waiting
  past the bypass bound: needs X GiB, …`, and a gate admitted past CPU
  pressure prints `[gate-admission] <key> admitted beside a running gate: it
  has waited on CPU past the bypass bound, …`.
  A check that cannot read the queue settings prints, once per distinct error
  (PAN-7471), `[gate-admission] cannot read the queue settings in <path>
  (<error>): counting <n> slots, the last number read; will try again`; with no
  number read before, `counting 2 slots, the default`. It reads the file again
  on every poll, and until a read succeeds it counts, in this order: the slot
  count of a fresh queue board that another judge read from the file
  (`slotsRead`), the last number this process read, `slots` in
  `last-admitted.json`, then 2. A missing `config.yaml` gives the defaults
  without a message.
- **Status readers.** Each waiter writes its current reason and the time it
  began into its `waiter-*.json` ticket (`wait: { since, reason }`).
  The read-only snapshot `readQualityGateQueue()` in
  `quality-gate-admission.ts`, which the Flywheel page reads (PAN-5283),
  carries it on each waiter entry as `wait`, along with `ticketId`,
  `footprintKey` and `memoryBlockedSince` (PAN-5621). The snapshot itself
  carries `readError` (set when the queue could not be read, rather than
  reporting it as empty) and `lastAdmittedAt` (from `last-admitted.json`). To
  relieve a stall, free memory or lower `resources.governor_soft_reserve_gb`;
  queued gates pick up the new value on their next poll.

#### The gate log (PAN-7338)

Each admission leaves one line in `gate-log-<YYYY-MM-DD>.jsonl` (UTC day of the release), next to the
tickets in `~/.overdeck/verification-workers/admission/`
(`src/lib/cloister/gate-admission-log.ts`):

```json
{"releasedAt":1797760810000,"gate":"vitest","workspace":"/path/to/feature-pan-1","issueId":"PAN-1","waitedMs":4000,"ranMs":6000,"key":"vitest:.:named","waits":{"queue":1000,"cpu":3000},"slots":[6]}
```

The gate ran for `ranMs` before `releasedAt` and waited for `waitedMs` before that; the 1.5 s settle time
counts as running. `issueId` is there only when the caller gave it. `key` is the footprint key. `waits`
(PAN-7382) splits `waitedMs` by what the gate waited for: `cpu`, `memory`, `slots` (every slot held) and
`queue` (its place behind another waiter); it is absent when the gate never had to wait. `slots` (PAN-7471) lists
the slot counts the gate used while it queued, in order: `[6]` as a rule, `[2,6]` when the setting changed from 2 to 6
during the wait. A gate that gave up waiting leaves a
line with `ranMs: 0`; a killed gate leaves none. `gate-log-started.json` (`{"since": <epoch ms>}`) keeps
when the log began, so an earlier time without a line is unknown, not zero. The dashboard deletes files
older than 30 days when it starts. Time before the oldest kept day is therefore unknown too, whatever
`gate-log-started.json` says.

The line is written after the slot is given back, and a failed write is ignored, so the log never delays
or refuses a gate. The admission queue never reads it; it feeds **Where the time goes** in Work → Analytics
([Delivery metrics in Work](DASHBOARD-ARCHITECTURE.md#delivery-metrics-in-work-pan-6519)).

### Verifying the PR head without a merge commit (PAN-6113)

A push to the PR starts CI. Verification used to merge `origin/<target>` into
the branch on every run, and the push before review sent that merge commit to
the PR. The push cancelled the CI run in flight (`cancel-in-progress`) and
started another, although CI on `pull_request` already tests the PR merged
with its target (`refs/pull/<n>/merge`).

The runner now leaves the branch at its PR head when all of these hold. The
verified head, the review anchor and the head CI is testing are then the same
commit, and the push before review has nothing new to send.

- The project is a single repository and its tests mode is `ci`.
- CI tests the merged tree (`targetMergeSkipLimit` in
  `cloister/verification-tests-mode.ts`): a GitHub Actions workflow in the
  project root runs the test job on `pull_request`, without a `paths` or
  `paths-ignore` filter, and no `actions/checkout` step in it sets `ref`. A
  `pull_request_target` or push-only workflow does not count, nor does GitLab
  or commit-status CI.
- The branch is at most `verification.max_commits_behind` commits behind the
  target (default 50; `0` merges whenever the branch is behind).
- `git merge-tree` merges the target cleanly. It changes no HEAD, index or
  file. GitHub's `mergeable` is not used, because it is null right after a push.

Otherwise, and on any git error in these checks, the runner merges the target
as before. The local gates then run on the PR head, and CI covers the merged
tree. `{{CHANGED_BASE}}` is the merge base instead of `origin/<target>`, so a
gate that diffs two-dot does not see the target's newer commits.

CI tests the merge with the target as it was when the run started. The merge
door merges a PR that GitHub reports as clean directly, without a rebase, even
when the branch is behind; commits that reached the target after that CI run
are not tested with the PR before it lands. See
[Merge-executor escalation](MERGE-WORKFLOW.md#merge-executor-escalation).

### Same head: joining or restarting a live worker (PAN-4527)

Verification runs in a detached worker process
(`cloister/verification-worker-supervisor.ts`) inside the agent's own
workspace, so the workspace HEAD can move while it runs. One rule,
`cloister/verification-head.ts`, decides whether a later head is still the
head the worker launched on:

- **same** — the head has not moved.
- **synced** — the head is the worker's own target-branch sync, when the run
  made one ([PAN-6113](#verifying-the-pr-head-without-a-merge-commit-pan-6113)): a merge commit whose first parent is the launch head and whose second parent is on
  `origin/<target>`, or a fast-forward of the launch head onto it. This still
  counts as the launch head.
- **moved** — anything else, such as an agent commit since launch. An
  unreadable head counts as moved, and so does a polyrepo anchor that is
  missing a member repo whose HEAD could not be read.

When a review request arrives while a worker for the issue is alive and has
no result yet, the supervisor **joins** it (waits for its result) only when
the requested head is the same or synced head. When the agent has committed
since the worker launched, the supervisor kills that worker and starts a
fresh one on the new head, so a re-review after a fix push never gets the old
head's verdict. Merge verification never syncs, so it joins only on the
exact launch head.

The same rule picks the head the CI test verdict is read for in `ci` tests
mode: the launch head while HEAD is the same or synced head (CI never sees the
worker's local sync merge commit), otherwise the workspace's current head.

### A decided run stops before its next gate (PAN-4531)

Heavy local gates take the single machine-wide CPU admission slot one at a
time (`cloister/quality-gate-admission.ts`), so a run whose outcome is
already known must not keep queueing for it. The runner checks three decided
conditions, in this order, before the first local gate (dependency install,
test-skip and plan-integrity included), before each quality gate requests
admission (`runQualityGates`' `shouldStop`), again once the gate is admitted
(the slot is released without running the command), before each `retry`
attempt, and once after the last gate, including a gate that failed:

1. **The PR merged.** The run ends with the existing merged skip
   (`skipMergedVerification`).
2. **The agent committed past the head under verification** (review
   verification only, using the same-head rule above). The worker returns a
   `deferred` result marked `superseded`; the supervisor starts a fresh worker
   on the new head and gives the waiting door that run's verdict, so a review
   request answered "already running" still gets the head it pushed. After 3
   restarts in a row the door gets a plain `deferred`. A superseded run counts
   no attempt and journals nothing beyond its `verification.started`.
3. **In `ci` tests mode, the CI test job for the verified head is red** — a
   known-red CI head short-circuits the local gates. The run fails at `test`
   with the usual message ("The CI test job already failed on this head …"),
   counts against the attempt budget as before, and the artifact lists the
   `pre_push` gates it did not start in `notRun`. Red CI does not replace a
   local gate failure: that failure stays the verdict.

With CI passed or unknown, every gate runs as before.

The stop is sticky, but the verdict is not: at the end of the run the newest
CI test result for the verified head decides (`ciTestGateVerdict`). If the
failed job was re-run green after the stop and every local gate still ran
(`notRun` is empty), the run drops the CI failure and goes on to its other
checks. If gates were skipped, nothing proved them, so the run ends as
`superseded` on the same head and the supervisor starts a fresh run, which
reads the green result and runs every gate.

### A CI test job re-run green (PAN-6178)

GitHub keeps the newest check run per check name, so a failed job re-run
green on the same head turns the PR green. Verification follows the same
rule: the newest completed CI test result per head wins.

- **The record.** A green test check on the head writes a passed per-run CI
  artifact, which is now the newest result for that head
  (`readLatestCiTestResult`). It also drops the relay's in-process memo of the
  red head, so a later red run on the same head is recorded and counted again.
- **The verdict.** When the latest verification verdict failed at `test`
  with `ciTestHead` equal to that head, and the PR is still open,
  `recordCiTestGatePass` re-requests verification through the guarded review
  door (`cloister/ci-test-reverify.ts`, source `webhook`). The new run reads
  the green result, runs its gates and journals its own
  `verification.passed` or `verification.failed`. The door refuses a run
  already in flight; the next green test-check webhook for the head asks
  again.
- **Close-out.** DoD row 3 reads the PR's newest test checks for a verdict
  failed this way; see "Close-out's DoD row 3" in
  [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md). A row that passes this way never
  ran the acceptance-criteria or checklist checks, which follow the gates;
  the review and the merge are the evidence for those.

A cancelled workflow run is not a red test job. Its jobs end `CANCELLED`,
but the aggregate `test` job, which needs the test shards, runs anyway and
concludes `FAILURE`. The relay does not count that failure when every
same-prefix test check that failed with it (`test-…`, `test (…)`,
`test / …`) ended without a verdict (PAN-6178). This is what failed PAN-6151:
its first CI run was cancelled at 01:46, the aggregate `test` failed, and the
re-run went green.

A job that reaches its `timeout-minutes` ends `CANCELLED` too, so it gives no
verdict on the code. After a red result, `test` says which job that was
(`scripts/ci/cut-off-jobs.mjs`, PAN-8304): in its log, as an error annotation and
in the summary of the run, for example
`test-e2e-shard (3/6): cut off after 30 minutes, 340 of 347 tests had passed, no
test had failed`. A job without a readable test total, such as `test-shard`, gets
the sentence up to the minutes. The annotation of GitHub tells a limit from a
newer push, so `test` says nothing about a job that a newer push cancelled. The
step does not change the result of `test`.

### Verification survives a dashboard restart (PAN-4532)

The worker outlives a dashboard restart, but the request-review continuation
that waits for its result (push the verified branch, dispatch review) lived in
the old process. These mechanisms carry it over, and none re-runs a gate the
worker already ran:

- **Results are adopted, not re-run.** The worker state
  (`~/.overdeck/verification-workers/<issue>/state.json`) records the door
  that launched it (`logPrefix`), its options, and `resultConsumedAt` once a
  waiter takes its result. When a request arrives and the latest worker has
  finished with a result nobody consumed, the supervisor returns that result
  instead of starting a fresh worker, provided the head is the same or synced
  head (above), the options match, and the outcome is not `error`. A result is
  consumed at most once, so once its review is dispatched (below), a second
  request on the same head is a real re-run and still counts against the
  attempt budget. A live worker is joined
  under the same rule: same head and same options. A live worker running with
  other options (for example `skipPlanChecklist`, PAN-4786) is stopped and a
  fresh worker starts.
- **Boot re-attaches.** On boot the primary dashboard
  (`cloister/verification-boot-adoption.ts`) re-enters the review-request door,
  with source `verification-adoption`, for every `request-review` worker that
  is still running or holds an unconsumed result. The door's verify step joins
  the live worker or adopts its result, then pushes and dispatches review as
  the original request would have. A `review` (`/trigger`) or `merge-verify`
  worker is not re-attached; its door owns the retry.
- **An owed dispatch is kept until review spawns (PAN-4622).** When a
  `request-review` waiter takes a `passed` result, the same atomic write that
  records `resultConsumedAt` records `dispatchOwed: { head, takenAt }`. `head`
  is the workspace head when the pass is taken, after the worker's own sync
  merge, so it is the head the door pushes. The marker is written only when
  that head is the one the worker journalled in its `verification.passed`
  (primary head8); an agent commit that landed between the pass and the take
  gets no marker, because nothing verified it. The door clears the marker first
  thing after the review role spawns; a gated or failed spawn keeps it. While
  the marker is set, a `request-review` request on that exact head with the
  same options gets the pass back with no new worker, whoever sends it (boot
  adoption, deacon-lite, the agent). A head that moved is a new request: the
  marker is cleared and the gates run. So "consumed at most once" means a
  second request on the same head re-runs the gates only after review was
  dispatched for the first. The marker is cache state about one run, not
  pipeline status; the pipeline journal stays the record. Before either
  reuse, the supervisor moves a workspace whose worker has finished to the
  PR head (PAN-5619), so "this head" is always the PR head, never a stale
  local one; a workspace it cannot move reuses nothing.
- **A resumed request skips the dirty-tree refusal.** Boot adoption also
  re-enters the door for a consumed pass whose dispatch is still owed, and it
  passes `resume`, so the door does not refuse a dirty tree at the start. A
  worker that is installing dependencies at boot can leave a tracked file
  modified for a moment. Instead, after the pass and before the push,
  `cloister/verification-resume-dispatch.ts` checks that the head still equals
  `dispatchOwed.head` and that the tree is clean (an unreadable tree counts as
  dirty). Since PAN-5925 this check judges each `git status --porcelain` path
  and skips exactly one file: the issue's own continue file,
  `.pan/continues/<ISSUE>.xbrief.json` (`overdeckContinueFilePath` in
  `cloister/bookkeeping-paths.ts`). Overdeck writes it itself — `resumeAgent`
  appends a `resume` entry when it resumes the work agent (since PAN-6062 a
  reviewer or other specialist resume no longer writes it) — and no
  reviewer reads it: the review manifest, reviewer prompts and plan lookups read
  `.pan/specs`, never `.pan/continues`. The one reader is the test agent, whose
  prompt (`test-agent-queue.ts`) points it at this file for checklist state.
  That is harmless: the file is review-free bookkeeping the agent could commit
  as it is anyway, so leaving it uncommitted grants nothing. Every other path still declines,
  including other `.pan/` files, because reviewers do not read only committed
  HEAD: `review-context.ts` reads the spec from the working tree. A conflict
  entry or a line that cannot be parsed declines too. For a polyrepo issue the tree check runs in every member repo root
  (`resolveWorkspaceRepoRoots`), never in the wrapper directory, which is not a
  git repository; the manual door's dirty check does the same (PAN-5881). A pass with no marker has no head to compare, so only the tree is
  checked, as the door did before. Last, the ticket must be known to be open
  (`askIssueState`, PAN-8523): the dashboard may have been down while it was
  closed. A closed ticket and a tracker that gives no answer decline like a
  dirty tree. If a check fails, nothing is pushed or dispatched, the reason (for the tree, naming
  the dirty or unreadable member path) is journalled as `review.resume-declined` (with the verified primary head8 in
  `data.head`, or the current one when there is no marker), and `recoverUndispatchedReviews` treats that tail like an
  undispatched `verification.passed`: it re-requests the review through the
  normal door once the entry is 5 minutes old and the head still matches. It
  skips a closed ticket, and while the tracker is silent it waits for the next
  pass ("Closed tickets" below). The
  marker stays, so that request dispatches without re-running the gates.
- **Only Overdeck's own requests skip the continue file (PAN-5925).** The
  door's dirty check stays strict for every request an agent or a person makes
  (`pan review request`, `pan done`, the webhook, the API): `.pan/` is tracked
  content the agent commits itself (PAN-3917). It skips the issue's own
  continue file only for the resumed dispatch above (in process) and for
  deacon-lite's re-request, which must carry the internal token; the body's
  `source` alone grants nothing. Overdeck wrote that file, and the agent may
  not be running to commit it. Before this, the same continue-file entry that
  declined the resumed dispatch also refused every deacon-lite re-request, so
  the review never ran. Because no reviewer reads the skipped file, and the
  test agent's read of it sees nothing the agent could not commit, a request
  that wrongly qualifies changes nothing about what is reviewed or tested.
- **A dispatch skipped as merged is recorded once (PAN-5851).** The review
  dispatch refuses a branch whose PR is merged (`shouldSkipDispatchAsMerged`
  in `cloister/merge-verification.ts`) unless the same branch carries an open
  follow-up PR whose head is not the merged PR's head; that follow-up is
  reviewed, with no need to reopen the issue. The guarded review request
  (`requestReviewGuarded`, behind `pan review request`) applies the same rule:
  when the derived state says `merged`, it asks the forge, because the cached
  PR listing can predate the follow-up, and it refuses unless the forge reports
  an open follow-up PR. A follow-up goes on `feature/<issue>`; one on a
  different branch (for example `feature/pan-5698-followup`) is never reviewed
  (PAN-5868). For that case `refuseMergedReview`
  (`cloister/merged-review-refusal.ts`) reads the project's open PR listing and
  the refusal names the PR, its branch and the steps that move it to
  `feature/<issue>`. It matches a PR by the issue id in its branch name, not its
  title, and it only chooses the refusal's text. With no such PR the refusal
  says to reopen the issue. When a PR read fails, the request answers 503 with
  the reason (`follow-up-unreadable`), never "no follow-up". When the dispatch
  guard refuses, the door
  (`cloister/review-merged-skip.ts`) clears `dispatchOwed` and journals
  `review.skipped-merged`. Boot adoption then has nothing owed to re-adopt, and
  the tail is terminal, so neither deacon-lite routine re-requests it. Before
  this, the owed marker survived the skip and every dashboard restart
  re-adopted and re-skipped the same pass.

When none of these mechanisms applies, the old recovery still runs, and it
re-runs the gates. A result whose consumption cannot be written to the state
file is never used: adoption skips it, and a waiter returns an `error` outcome
instead, so one result never dispatches twice. A worker started by a dashboard
older than PAN-4532 has no `logPrefix` or `options`, so it is neither
re-attached nor adopted. A pass taken before PAN-4622 deployed has no
`dispatchOwed` marker, so its owed dispatch is not resumed on that restart.
deacon-lite still recovers it: `recoverUndispatchedReviews` for a
`verification.passed` tail, and `recoverStalledReviews` for a
`review.requested` tail, whose fallback re-requests it through the guarded
review route ([PAN-4623](https://github.com/eltmon/overdeck/issues/4623)).

### Review dispatch touches neither the stack nor tracked files (PAN-4690)

After verification passes, review dispatch keeps the window in which a
dashboard restart can strand it short, and it leaves the workspace in a state
from which `recoverUndispatchedReviews` can re-request the review:

- **No stack gate for review.** `assertWorkspaceStackHealthyForSpawn`
  (`agents/spawn-prep.ts`) returns at once for the `review` role, after the
  missing-workspace check. Review reads only the committed diff, so it never
  checks stack health, never rebuilds the stack, and runs on the host. Before
  this, review dispatch could tear the stack down and run `docker compose up -d
  --build` before spawning. A restart in that window killed the rebuild and the
  spawn together, and left the containers in `Created`. Other non-`work` roles
  keep the bounded rebuild with host fallback.
- **No uncommitted tracked writes.** Dispatch clears only the gitignored
  feedback mirror, never the continue file's `feedback[]`, and a no-op
  continue-file update writes nothing (see [XBRIEF.md](XBRIEF.md)). Before
  PAN-5925 that dirt refused the dispatched review and every deacon-lite
  re-request of it. Both now skip the issue's own continue file and nothing
  else; an agent's own request still refuses it.

### Issues that span registered projects (PAN-6944)

For a members-layout issue, verification runs each member project's own
checks: its own `quality_gates` and test mode, its own environment, in its
own worktree, against its own base `origin/<target>`
(`src/lib/cloister/verification-member.ts`). Results are keyed by issue,
project, check and head and stored on that member's merge-set row. One
summary, one feedback file and one cycle increment cover the whole issue,
and each failure line is prefixed `<key>@<head8>`. One member's waiver or
green CI never covers another member, and a missing member worktree fails
the run with no pass recorded. Review sees every member's diff with paths
prefixed by project key, and an approval is pinned to the complete ordered
key-to-head map, so a new head in any member invalidates it.

**Release waits at the start door.** `assertBookStartAllowed`
(`src/lib/orders/release-prereqs.ts`) runs for every plan and work start
(`pan start`, `POST /api/agents`, the autonomous dispatch and `spawnRun`).
When an active order book holds the issue, it recomputes that book's
eligibility from fresh issue states and fresh release evidence and refuses
an unmet ordinary prerequisite, an unverified release tag ("Waiting for
library tag v2.4.0") or a paused book, with no `--force` override. A book
release wait is pinned in the consumer's receipt at the first work start, and
a tag that moves afterwards refuses. A task-level wait (an xBRIEF item's
`releasePrereqs`) still permits planning; claiming, completing or dispatching
that task, and `pan done`, refuse until the tag is verified.

## The review beside verification (PAN-7335)

The review no longer waits for the slow gates. The verification worker signals
(`onQuickChecksPassed`, `reviewableAt` in its state file) once the PR-head and
target-branch syncs, the test-skip gate and the plan-integrity gate have passed.
The request door then pushes the head, which is new when the sync merged the
target branch, and starts the reviewer (`cloister/early-review.ts`). Before that
point the head can still change, so an earlier start would review the wrong
commit. Measurements: [#7335](https://github.com/eltmon/overdeck/issues/7335).

**No reviewer starts without a pull request (PAN-7593).** A verdict is a review on
it. When Overdeck knows no open one, the door opens it after the push, for every
local workspace, whoever asked. A branch that merged while verification ran gets none.
If there can be none, it starts no reviewer and
says what to do; an operator-push project opens its own. The dashboard's Review
button does the same, and its run is in the same queue as the door's.

**A verdict still counts only for a commit whose verification passed.** The merge
gate checks approval, CI and mergeability, not verification, so the verdict waits
instead. `pan admin specialists done review` asks `admitVerdict`:

| Verification of the commit | The verdict |
| --- | --- |
| passed | is recorded at once |
| running, could not finish, or failed | is saved as `review.verdict-held`, and the reviewer is done. It is recorded only if verification of that commit passes |

The answer comes from the worker's result under `<home>/verification-workers/`,
never from the workspace journal, which the work agent can write. The operator's
own verdict is never held. When verification passes, the door records the held
verdict through the same command under the original caller
(`cloister/held-review-verdict.ts`), so every guard runs then and the journal keeps
its order: `verification.passed`, then `review.verdict`. If the dashboard died in
between, `recoverUndispatchedReviews` records it. A claim file beside the worker
state lets only one side record it.

| Verification ends | The early reviewer |
| --- | --- |
| passed | keeps running, or its held verdict is recorded; no second dispatch |
| failed, also because CI turned red while it ran | is stopped at once, also when it waited for this retry and when the retry had merged the target branch |
| deferred or error | keeps running; its verdict stays held for the retry |
| a new commit restarted it | is replaced by one for the new commit |

A CI test that turns red after verification passed does not stop a reviewer, so
the author gets both in one round.

- **An early review belongs to one verification.** `early-review.json` beside the worker
  state names its run and head, so a restarted dashboard finds it. When Overdeck
  itself retries a verification that decided nothing (deferred, error), the retry
  takes the working reviewer over. Whoever asks for a review again gets a new one,
  also while the old reviewer's pane is open: a pane stays open after the turn, so it
  does not say that a review is going on. Only a held verdict is always kept, because
  the pass records it.
- **A stop never hits a newer review (PAN-7428).** The reviewer is stopped only while the
  server's newest dispatch and the reviewer's own state both name the early run. At the same
  commit, a missing answer still stops it; when the commit moved, it stops nothing. The stop
  holds the review guard of the issue, so no review can start meanwhile in the dashboard. The
  deacon process has a guard of its own, so the question is asked again before each close.
- **When the early start fails** (push refused, spawn failed, reviewer died), the
  review starts after verification, as it did before.
- **After verification, as before:** the dashboard's `POST /api/review/:id/trigger`
  and rerun doors, a request boot adoption resumes, and remote workspaces.
- **The pass can hide a step of the review**: an operator's abort, a pause's halt, a
  convoy's dispatch, a verdict the forge did not take. The recoveries judge the last
  step, so for a `verification.passed` tail they read the last step of the early
  review instead (`reviewStepBehindPass`), as if the pass had come first. An abort
  stays an abort, and dead convoy lanes are relaunched.
- **Three journal types are no step** (`isPipelineStepEntry`): `review.started`,
  `review.verdict-held` and `review.reminded`. Readers of the last step see the
  verification entry around them.

**A verdict never waits for CI either.** The merge gate checks CI on the same commit.
A reviewer that ended its turn 5 minutes ago without a verdict gets one reminder per
dispatch from deacon-lite's `remindReviewersWithoutVerdict`
(`cloister/reviewer-reminder.ts`). PAN-7177's reviewer had waited 50 minutes for a
cancelled CI run. Not reminded: a convoy parent whose lanes have not all reported, an
open `pan ask`, a paused issue, a pane that waits on a person, and a reviewer whose
connection to Claude broke ([A broken connection](#a-broken-connection-to-claude-pan-7651)).

## Verification artifacts (FR-8)

Each verification run writes an immutable artifact named by run time and
workspace head: `<workspace>/.overdeck/verification/<ranAt>-<head8>.json`.
The runner also copies it to `.overdeck/verification-latest.json`, the
dashboard's read path, and reports the same result as a GitHub check run
where the App is installed. Failure feedback references the per-run file,
so the evidence a later run cannot overwrite is what the agent reads.
Per-run files older than 30 days are pruned by host-hygiene's scheduled
sweep (the idle-stack reaper, at most once an hour since PAN-6441). No `verificationStatus` field is written anywhere — the artifact and
the check run are the whole answer.

## Test-skip gate (PAN-3847, PAN-3906)

Before the quality gates run, the verification runner diffs the workspace
against `origin/<target>` and fails a required `test-skip` gate on two
independent rules.

**Added `.skip`/`.only`/`xit`/`xdescribe`/`xtest` in a test file** is always a
violation, one per line. Disabling a test is never balanced by writing another
one, and it is never waivable. `allowOnly: false` in both vitest configs makes
`.only` fail every gate run outright.

**Removed `it(`/`test(` calls are balanced across the whole diff**, not per
file (PAN-3906). The gate sums removed and added test calls over every test
file in the diff and fails only when the total removed exceeds the total
added. Per-file lines are still emitted as gate evidence, marked
`(evidence only — not a gate failure)` when the total absorbs them.

Two escapes exist for a genuine net removal:

- **Deleted-subject exemption (structural).** A test file deleted whole
  (`deleted file mode` in the diff) whose subject module is deleted in the
  same diff is not a violation, and its counts stay out of the whole-diff
  total. The subject is resolved by stripping a `__tests__/` segment and the
  `.test`/`.spec` infix, then matching `.ts`/`.tsx`/`.js`/`.jsx` among the
  diff's deleted files.
- **Operator waiver (judgment).** Grant with `pan review waive-test-removal <id>
  --reason "…"`, or from the dashboard Test/Lint panel's waiver control when the
  `test-skip` gate has failed (reason required; the control shows the head it
  pins to and refuses a head that moved since the page loaded). The waiver is
  stored untracked at `<workspace>/.overdeck/test-removal-waiver.json` (sha,
  reason, at, by), so granting one never dirties the tree or moves the branch.
  The gate demotes `removed-test` to evidence only when the stored sha equals
  the head under verification, and prints the waiver as gate evidence. It
  expires the moment the branch head moves, it never waives an added
  `.skip`/`.only`, and both doors are operator-only — the CLI refuses any agent
  identity (including the Flywheel), and the route requires a trusted Origin. A
  work agent still has filesystem access to its own workspace and could write
  the file directly; that limit is not solved, which is why the evidence line
  names who granted it. After granting, run `pan review request <id>` to
  re-run verification with no new commit.

The test-skip gate stays local in both modes: it is a diff check, not a test
run. CI runs vitest on every push; the `overdeck/test` commit status records
only that the verification gate passed for the tested sha (the description
lists the quality gates that ran; in `ci` mode it adds "tests run on CI").

## Plan-integrity gate (PAN-1728)

The canonical spec (`.pan/specs/<date>-<ISSUE>-<slug>.xbrief.json`) is
immutable after planning. A work agent records item and AC completion in the
continue file through `pan task done`, never in the spec. The required
`plan-integrity` check enforces this. It runs after test-skip passes and before
the quality gates. When it fails, the quality gates do not run, the gate
results are one `plan-integrity` row, and the runner emits
`verification.failed { failedCheck: 'plan-integrity' }`.

**What it compares.** The gate reads the issue's spec files at HEAD and at a
reference commit, then diffs them with `diffPlanDocuments`
(`src/lib/cloister/plan-integrity-gate.ts`). Five fields are ignored, because
lifecycle writers change them after planning: top-level `status`,
`plan.status`, `plan.updated`, `plan.sequence`, and `xBRIEFInfo.updated`. Every
other change is a violation: one per added, removed, or changed item id
(nested acceptance criteria included), one per changed non-item path such as
`plan.narratives` or `plan.edges`, and one per added, removed, or renamed spec
file for the issue. Key order does not count, and a legacy `vBRIEFInfo`
envelope equals the same `xBRIEFInfo` content.

**The `Plan-Finalized` trailer.** Planning finalize
(`commitCompletePlanningWorkspaceGit`) writes `Plan-Finalized: <sha256>` on the
commit that holds the finalized spec. The value is the SHA-256 of the spec
file's exact bytes (`src/lib/xbrief/plan-finalized.ts`). For a polyrepo project
with `pan_records.repo`, the spec lives in that nested sub-repo: the wrapper
commit stays as before, and a second commit in the spec repo carries the
trailer. The gate runs in `resolvePlanHome(workspacePath)`.

**Reference chain.** `resolvePlanReference`
(`src/lib/cloister/plan-integrity-run.ts`) looks at commits in
`mergeBase..HEAD` of the plan home, newest first, and takes the first match:

1. **`trailer`** — a commit whose `Plan-Finalized` value equals the SHA-256 of
   one of the issue's spec blobs at that commit. A trailer that does not match
   is ignored and recorded as `hash mismatch` evidence. A later valid trailer
   (re-planning) becomes the new reference.
2. **`legacy-finalize`** — a `chore(plan): complete planning for <ISSUE>`
   commit that touches the issue's spec, written before the trailer existed.
3. **`merge-base`** — the spec as it exists at the merge base with
   `origin/<target>`.
4. **`first-add`** — the first branch commit that added a spec for the issue,
   which covers `pan start --auto` specs that never get a finalize commit.

Nothing is stored: the reference is derived from git on every run.

**Threat model.** The gate catches misguided edits, such as the PAN-1700 commit
`chore: mark … acceptance criteria complete`. It does not stop deliberate
forgery, because an agent can compute a hash and write the trailer itself. The
work role forbids both editing `.pan/specs/` and writing the trailer.

**Pass with evidence.** The gate passes, and says why, when the plan home is not
the root of a git work tree, when no spec exists for the issue, or when the
HEAD spec has merge-conflict markers. The `vbrief-conflicts` check owns
conflict markers and its resolution instructions still fire.

**Fail closed.** A git command that fails inside a valid plan-home work tree
fails the gate with the git diagnostic, as does a plan home that cannot be
resolved (for example, a `pan_records.repo` missing from `workspace.repos`).
This mirrors test-skip (PR #3872 finding 4).

**Remediation.** The generic failure feedback says to fix the code, so the gate
evidence ends with the exact fix:

```bash
git restore --source=<reference sha> --staged --worktree -- <spec path(s)>
```

Then commit, and record completion with `pan task done`. The same command also
removes an added spec file. If the plan itself is wrong, stop and ask for
re-planning (`pan plan <ISSUE>`). Never use `git checkout` in a workspace.

## Protected scenario references at finalize (PAN-6512)

An acceptance criterion may name a protected user scenario with
`metadata.scenario: "<id>"`. The scenarios live in `.pan/scenarios.json` in
the plan home, and Overdeck reads that file only at the base revision: the
commit `origin/<base branch>` names, or the local `<base branch>` when that
ref is missing. The base branch is the plan-home repo's own `default_branch`
(its `workspace.repos[]` entry in a polyrepo project), then
`workspace.default_branch` from `projects.yaml`, then `main`. The working tree and the candidate branch's own
copy are never read, so a candidate cannot change the expected result, owner,
criticality, environment or runner path its criteria are judged by.

**Where it runs.** `pan plan finalize` runs `checkPlanScenarios`
(`src/lib/xbrief/factory-cases-load.ts`) after the quality lint and before the
plan critic, and exits `3` with `xBRIEF scenario check failed`. The
complete-planning route runs it after its quality lint and answers 422 with
the same body shape (`qualityIssues`). `completePlanningArtifacts` runs it
again, throws `PlanQualityLintError` on issues and otherwise writes the pinned
document to `.pan/specs/` and back to the workspace draft, so a later
completion compares against the pin instead of pinning again. Finalize also
refuses (exit `3`) if the plan's scenario references changed between the check
and the stamp. `--no-quality-lint` does not skip it.

**Disabled behavior.** A plan with no scenario references returns before any
work: no plan-home lookup, no git command, no file write. Finalize and
promotion behave exactly as they did before PAN-6512.

**What it reads.** At most four read-only git commands: `rev-parse` (origin,
then local), `ls-tree` of `.pan/scenarios.json`, `cat-file -s` and `cat-file
blob`. It never runs `git fetch`. A symlink or submodule entry, a blob over
1 MiB, invalid JSON, `version` other than `1`, a duplicate or malformed ID, a
missing required field, a bad criticality or an untrusted runner path makes
the manifest invalid.

**Rules** (all errors; manifest-level ones are reported once with no item):

| Rule | Cause |
| --- | --- |
| `scenario-ref-invalid` | `metadata.scenario` is not a scenario ID (for example a path) |
| `scenario-ref-duplicate` | two acceptance criteria under one item share the ID of a referencing criterion, so its pin would be ambiguous |
| `scenario-manifest-missing` | the base revision has no `.pan/scenarios.json` |
| `scenario-manifest-unavailable` | no base ref, a bad base-branch name, an unresolvable plan home, or a git failure |
| `scenario-manifest-invalid` | the manifest failed validation; the message lists every error |
| `scenario-unknown` | the ID is not in the manifest |
| `scenario-owner-missing` | the scenario's owner is missing or blank |
| `scenario-changed` | the pinned `scenarioDigest` differs from the current digest |

Resolution has no pass state: a reference resolves `pinned` or `unknown`, and
`unknown` is never a pass. Finalize stamps `metadata.scenarioDigest`
(`sha256:` over the entry's canonical JSON) on every resolved reference that
has no pin, and never overwrites a pin. Pins are written before the spec's
`Plan-Finalized` commit, so they are part of the reference the plan-integrity
gate compares against. `planDigest` ignores them, as it ignores the other
finalize stamps, so a recorded plan critique still matches after pinning.

**Recovery.** Fix the manifest on the base branch through a normal PR, or
remove the reference, or delete a stale `scenarioDigest` so finalize re-pins
it, then run `pan plan finalize` again.

**Limitations.** No fetch, so the base is only as fresh as the local
`origin/<base>` ref. The check protects against candidate-branch edits, not
against rewriting refs; PAN-6513 and PAN-6514 anchor evidence on the recorded
base commit SHA. A plan-home repo without its base branch reports
`no-base-ref`. Finalize runs no scenario; the
[independent acceptance checks](#independent-acceptance-checks-pan-6513) run
them after verification.

## Independent acceptance checks (PAN-6513)

A project can opt in to running every protected scenario its plan references
against the candidate revision, with a separate evaluator, and keeping the
result as an immutable receipt with redacted evidence. The merge gate reads
the receipts as described in
[Acceptance evidence at merge](#acceptance-evidence-at-merge-pan-6514), and the
Work UI shows them as described in
[Acceptance results in Work](DASHBOARD-ARCHITECTURE.md#acceptance-results-in-work-pan-6515)
(PAN-6515); this section only records them.

**Opt in.** Off by default, per project in `projects.yaml`:

```yaml
verification:
  acceptance:
    enabled: true          # default false
    timeout_seconds: 300   # per evaluation; default 300, clamped to 10-1800
```

**Disabled behavior.** With `enabled` unset or `false`, nothing runs: the hook
returns before it reads the plan, runs git or touches the receipt store, and
`pan acceptance run` prints the opt-in hint and exits `1`. A plan with
scenario references in a disabled project gets no receipts. Verification,
review and merge behave exactly as before.

**When it runs.** In the verification worker
(`src/lib/cloister/verification-worker.ts`), after it writes a `passed`
result, merge-verify runs included. It never runs after `failed`,
`deferred`, `skipped` or `error`. Because the result file already exists, the
supervisor treats the worker as finished: review dispatch is not delayed, and
the 65-minute worker deadline cannot turn the pass into an error. For
verification and review, results are **observe-only**: a `fail` or `unknown`
receipt never changes the verification outcome, never blocks review and never
throws into the worker. Only the merge gate can enforce them, and only when the
project sets `verification.acceptance.merge: enforce`. Each result is
logged as `[<logPrefix>] acceptance <item>/<criterion> <outcome> (<reason>) <evaluationId>`.
`runAcceptanceEvaluations` (`src/lib/cloister/factory-verification.ts`) reads
the plan, collects the scenario references in document order, resolves each
against the trusted manifest at the base commit (a reference without
`scenarioDigest` becomes `unknown`/`not-pinned`) and evaluates them one at a
time at the primary repo's `HEAD`.

**The evaluator.** A deterministic child process, never a model or an agent
session (`evaluateScenario`, `src/lib/cloister/factory-runner.ts`). The
interpreter comes from the runner file's extension, never from the plan or
the candidate:

| Extension | Command |
| --- | --- |
| `.mjs`, `.js`, `.cjs` | the Node that runs Overdeck, with the runner file |
| `.sh` | `bash` with the runner file |
| anything else | no process; `unknown`, reason `unsupported-runner` |

The process runs in its own process group, holds one quality-gate admission
slot (`gateName: 'acceptance'`), is killed with its group at the timeout, and
its output is capped at 64 MiB. The process never runs longer than 24 minutes
(`ACCEPTANCE_MAX_PROCESS_MS`), whatever `timeout_seconds` says, because the
admission queue reclaims a slot after 25 minutes even from a live owner. Its environment is exactly this allowlist;
nothing else from the parent environment reaches it (no provider keys, no
tokens, no `OVERDECK_HOME`):

| Variable | Value |
| --- | --- |
| `PATH` | the parent's `PATH` |
| `LANG`, `TZ`, `NODE_ENV`, `CI` | `C.UTF-8`, `UTC`, `test`, `1` |
| `HOME`, `TMPDIR` | empty directories inside the work directory |
| `OVERDECK_ACCEPTANCE_EVALUATION_ID` | the evaluation ID |
| `OVERDECK_ACCEPTANCE_CANDIDATE_DIR` | the disposable candidate (also the working directory) |
| `OVERDECK_ACCEPTANCE_BUNDLE_DIR` | the read-only trusted bundle |
| `OVERDECK_ACCEPTANCE_FIXTURES_DIR` | `success.json`, `retry.json`, `offline-reconnect.json`, `wrong-actor.json` |
| `OVERDECK_ACCEPTANCE_OUTPUT_DIR` | writable; the runner writes `result.json` here |
| `OVERDECK_ACCEPTANCE_SCENARIO_ID`, `OVERDECK_ACCEPTANCE_EXPECTED`, `OVERDECK_ACCEPTANCE_ENVIRONMENT` | from the trusted scenario |
| `OVERDECK_PROVIDER_MODE` | `synthetic` |

The runner writes `result.json`:
`{ "outcome": "pass" | "fail", "observations": [{ "name", "expected", "actual", "passed" }] }`.
`classifyEvaluation` maps the run to an outcome; the first matching row wins:

| # | Condition | Outcome | Reason |
| --- | --- | --- | --- |
| 1 | process could not start, or its output overflowed | `unknown` | `evaluator-unavailable` |
| 2 | timed out | `unknown` | `timeout` |
| 3 | no `result.json` | `unknown` | `no-result` |
| 4 | `result.json` over 1 MiB or not a regular file (not read), invalid JSON, `outcome` not `pass`/`fail`, malformed observations, or more than 50 | `unknown` | `invalid-result` |
| 5 | `outcome: "fail"` or any observation with `passed: false` | `fail` | `assertion-failed` |
| 6 | said pass but exited non-zero | `unknown` | `inconsistent-result` |
| 7 | pass with zero observations | `unknown` | `invalid-result` |
| 8 | otherwise | `pass` | — |

Other `unknown` reasons are recorded without running anything: the scenario
resolution's own reason (`changed`, `not-found`, `missing-owner`,
`no-manifest`, ...), `not-pinned`, `runner-missing` (the runner path is not a
regular file at the base commit), `unsupported-runner`, and
`budget-exhausted`. `unknown` is never a pass.

**Trusted bundle and disposable candidate.** The runner file must be a regular
blob (mode `100644` or `100755`) at the manifest's base commit; its blob ID is
recorded as `evaluator.runnerBlob`. The bundle is the runner's directory
exported from the base commit with `git archive`, so a candidate branch
cannot change the runner. The bundle is then made read-only (files `0o444`,
directories `0o555`). The modes stop accidental writes only: the evaluator
runs as the same OS user without a filesystem sandbox, so a runner, or
candidate code it imports, could `chmod` the files and write them. The trust
comes from where the runner was exported from, not from the modes. The candidate is a bare `git archive`
export of the exact candidate commit: no `node_modules`, no build output, and
uncommitted changes are never evaluated. Both live in
`<OVERDECK_HOME>/acceptance/work/<evaluationId>/`, never under
`<OVERDECK_HOME>/tmp` (agent-writable under isolation), and are removed on
every path. A work directory left by a killed process is swept once it is
older than 2 hours.

**Synthetic fixtures.** Built only from the scenario ID
(`src/lib/cloister/factory-fixtures.ts`); no real provider is contacted. They
are serialized once: those bytes are written read-only for the runner and the
same bytes are stored as evidence, so the receipt's fixture digest always
matches its stored fixtures. If a fixture file differs after the run, the
receipt is `unknown`/`invalid-result`.

| Kind | Deliveries | Expect |
| --- | --- | --- |
| `success` | one authorized delivery of one event | 1 run, 0 rejected |
| `retry` | the same event twice, with different delivery IDs | 1 run, 0 rejected |
| `offline-reconnect` | event 0, event 0 again after a reconnect, then event 1 | 2 runs, 0 rejected |
| `wrong-actor` | one event from an unauthorized actor with an invalid signature | 0 runs, 1 rejected |

**Receipt store.** `<OVERDECK_HOME>/acceptance/receipts/<projectKey>/<ISSUE-ID>/<evaluationId>/`
holds `receipt.json` and `evidence/` (`src/lib/cloister/factory-receipts.ts`).
The issue directory is the upper-cased tracker ID, any form project
resolution accepts (`PAN-12`, Rally's `F29698`, a custom `issue_pattern`) as
long as it is one safe path segment.
It is outside every workspace, so close-out and the closed-issue reaper never
delete it. A receipt is keyed by project, issue, criterion, commit, scenario
digest and environment, and is **write-once**: the evaluation directory is
created without `recursive`, evidence files are made read-only, and
`receipt.json` is hard-linked into place, which fails if it exists. Receipts
store only an evidence URI, `overdeck-evidence://<projectKey>/<ISSUE-ID>/<evaluationId>`,
never an absolute path. Readers use `listReceipts`, `latestReceipts`,
`readReceipt` and `resolveEvidenceUri`.

**Redaction.** Every stored text goes through `redactSensitiveText`.
`evaluator.log` keeps the last 64 KiB of stdout and stderr. Observation
strings are cut to 2,000 characters and details to 500. From the output
directory only `.json`, `.log`, `.txt` and `.md` files of at most 1 MiB each
and 5 MiB together are copied, under `evidence/artifacts/`; every other file
is named in `evidence.dropped` and not stored. Fixtures are stored unchanged.

**Single-flight and retry.** Before any process starts, the evaluation takes a
lock file for its receipt key. While a lock younger than the timeout plus one
minute exists, a second evaluation of the same key returns `in-flight` and
runs nothing. The holder refreshes the lock's mtime every third of that
window for the whole evaluation (preparation, admission wait, run and
publication), so only a lock whose holder died goes stale and is taken over.
Takeover and release both run under a `<lock>.takeover` guard file, so two
contenders cannot take one stale lock and a holder never deletes its
successor's lock. A retry after completion
writes a new receipt with a new evaluation ID; earlier receipts never change.

**Bounds.** Each evaluation has its timeout. One verification run spends at
most 20 minutes (`ACCEPTANCE_RUN_BUDGET_MS`) on evaluations: the run's
deadline bounds each evaluation's admission wait and process timeout, and a
criterion reached after it, or whose admission wait outlasts it, gets an
`unknown`/`budget-exhausted` receipt.

**CLI.**

- `pan acceptance run <id>` — evaluate the issue's references at the
  workspace `HEAD` now.
- `pan acceptance list <id> [--json]` — receipts, newest first.
- `pan acceptance replay <id> <evaluationId>` — run a stored evaluation again
  from its receipt: the same scenario snapshot, base commit, candidate commit
  and stored fixture files. It gets a new evaluation ID and records
  `replayOf`. It uses the project's main checkout, so it works after the
  workspace is reaped, and refuses (`not-replayable`, nothing written) when a
  commit is gone, the receipt never ran the evaluator, or a stored fixture no
  longer matches its digest.
- `pan acceptance follow-up <id> <evaluationId> [--to <agent>] [--send --after <n>]`
  shows who owns a failed result and the message to it, and with `--send` sends it.
- `pan acceptance answer <id> <number> (--file <path>|--stdin) [--status done|blocked|failed]`
  stores the owner's answer. Only the agent the follow-up went to, or an
  operator shell, may answer.

**Follow-ups (PAN-7865).** A failed result can go back to the agent that owns
its item (`src/lib/cloister/acceptance-follow-up.ts`; the store is
`acceptance-follow-up-store.ts`). A follow-up and its answer never change a
criterion's status, the plan, a receipt, the merge gate or the pipeline
journal.

*Owner.* The candidates are the item's `claimedBy` and each registered worker
of the issue that is named after the item. One candidate is the owner, several
are `ambiguous`, none is `unclaimed`. Another agent gets the message only when
the sender names it. `claimedBy` sits in a file agents can write, so it
suggests a target and grants no right.

*Sender.* The operator, an operator conversation, or an agent of the same
issue. An agent may write only to registered agents of its issue.

*Store.* `<OVERDECK_HOME>/acceptance/followups/<projectKey>/<ISSUE-ID>/`, with
numbers that count per issue. Every file is created once and never rewritten.

| File | Holds |
| --- | --- |
| `<NNNN>.json` | The follow-up: result, commit, failed values, target, sender and message. Written before delivery. |
| `<NNNN>.outcome.json` | What delivery said. |
| `<NNNN>.answer-<seq>.json` | One answer, at most 64 KiB, with the issue's head at that time. |

| Delivery state | Meaning |
| --- | --- |
| `delivered` | The agent's session took the message. |
| `queued` | The target went on hold during the send. The message is in its mail folder, and the next resume of the agent delivers it ([saved messages](MONITOR-TRANSPORT.md#saved-messages)). |
| `not-sent` | Nothing arrived; `reason` says why. |
| `unknown` | No outcome is recorded: the message may have arrived. |

*Repeats.* All follow-ups of one criterion with one scenario digest are a
series, at any commit. A send takes a lock for its series and names in `after`
the newest number it saw. An old number for the same result returns the
existing follow-up; for another result it is refused as `changed`. When the
newest follow-up of the series is anything but `not-sent`, only the operator
may send the next one.

| Refusal | Cause |
| --- | --- |
| `sender-not-allowed` | The sender is not of this issue, or an agent wrote to a conversation. |
| `self` | The sender is the target. |
| `disabled` | The project has no acceptance checks. |
| `unknown-result` | No result has this evaluation ID. |
| `not-available` | The project, plan, criterion or current head cannot be read. |
| `not-failed` | The criterion passes now, or the evaluation gave no answer. |
| `stale` | The head or the scenario changed after the result. |
| `superseded` | A newer result decides the criterion. |
| `unclaimed`, `ambiguous` | There is no owner, or more than one, and no target is named. |
| `unmanaged` | The item was claimed from a shell. |
| `missing` | The agent, its workspace or its conversation is gone. |
| `other-issue` | The target works on another issue. |
| `remote` | The target runs on another machine. |
| `on-hold` | The target is paused, or stopped behind a resume gate. |
| `repeat-stopped` | A message may have arrived already, and the sender is not the operator. |
| `in-flight` | Another send of this series runs now. |
| `changed` | The series has a newer follow-up than `after`. |

An answer is refused as `unknown-follow-up`, `not-target`, `empty` or
`too-large`.

**Recovery.** A missing receipt after a passed run: run
`pan acceptance run <id>`. To check whether a result is stable, run
`pan acceptance replay <id> <evaluationId>`. `in-flight` clears when the
running evaluation finishes, or once its lock is stale.

**Limitations.**

- Only a single-repo layout whose plan home is the primary repo is supported;
  polyrepo projects and a separate plan-home repo are skipped
  (`unsupported-layout`), and remote workspaces are skipped
  (`remote-unsupported`).
- The candidate is a bare export with no dependencies: a runner that needs
  them installs them itself in `OVERDECK_ACCEPTANCE_CANDIDATE_DIR`, within its
  timeout.
- The bundle holds only the runner's directory, so runner helpers must sit
  beside the runner.
- Overdeck cannot block the evaluator's outbound network without agent
  isolation; the no-real-provider rule holds by construction (synthetic
  fixtures, no credentials in the environment, an empty `HOME`).
- Receipts are tamper-resistant against a work agent only when agent
  isolation is on. With isolation off (the default) the agent runs as the
  same OS user and could write the store.
- No pruning: receipts accumulate.
- Replay needs both commits to still exist in the project's main checkout.

## Acceptance evidence at merge (PAN-6514)

A project can require fresh passing acceptance receipts before an issue's PR
merges. The decision reads receipts only: it never runs an evaluation, never
waits for one in flight, and never writes a receipt, journal entry or status.
The pure judgement is `src/lib/cloister/factory-proof.ts`; the loader and the
door helper are `src/lib/cloister/factory-proof-load.ts`.

**Opt in.** `verification.acceptance.merge` in `projects.yaml`:

```yaml
verification:
  acceptance:
    enabled: true     # records receipts (PAN-6513)
    merge: enforce    # or observe; unset = observe when enabled, otherwise disabled
```

| Mode | When | What the merge gate does |
| --- | --- | --- |
| `disabled` | `merge` unset and `enabled` not `true` | Nothing. No file read, no git command, no receipt-store access. The gate answers exactly as before. |
| `observe` | `merge: observe`, or `merge` unset with `enabled: true` | Assesses and reports (the `acceptance` field and a log line); never refuses. |
| `enforce` | `merge: enforce`, or any other present value | Refuses unless every required criterion passed at the reviewed head. An invalid value adds `verification.acceptance.merge has the invalid value "<v>"; treated as enforce`; `enforce` with `enabled` not `true` adds `acceptance checks are off (verification.acceptance.enabled is not true), so no receipt is being recorded`. |

**Policy source.** The required criteria are the scenario references of the
issue's finalized spec at the plan-integrity reference commit
(`resolvePlanReference(planHome, issueId, 'origin/<targetBranch>')`, then
`git show <reference>:<specPath>`), never the workspace copy, which the work
agent can edit. No spec on the branch means nothing is required. Each
reference is resolved against the trusted manifest at the base branch now
(`loadTrustedScenarioManifest`); a receipt counts only when its
`scenarioDigest` and `environment` equal that resolution. The threat model is
the plan-integrity gate's: a work agent cannot remove a requirement by editing
its plan.

**Head rule.** Evidence must be at the reviewed head: the automatic merge's
approved head (`expectedHeadSha`), else the PR head the merge gate approved;
for a polyrepo merge set, the reviewed head of each repo. It is never the
server's post-rebase commit, because merge-verify's acceptance hook runs after
the rebase and is not awaited, so no receipt for that commit can exist yet. That
is why an `enforce` merge does not give its merge slot back to wait for CI on
such a commit (PAN-7238, [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)). The
server's own rebase of a reviewed head is accepted under the same rule the
approval uses (#3983). A head the agent pushed after approval has no approval
and its older receipts are `stale`.

**Per-criterion status** (first rule wins; only receipts of the issue's own
project and issue count, and the newest matching receipt by `finishedAt`
decides, so a retry's newer receipt always wins):

| Status | Meaning | Reason |
| --- | --- | --- |
| `passed` | The newest receipt at the reviewed head for the trusted scenario version passed. | - |
| `missing` | No receipt exists for the criterion. | `no-receipt` |
| `stale` | Receipts exist, but none at the reviewed head for the trusted scenario version. | `other-head` or `other-scenario-version` |
| `unknown` | The reference did not resolve, or the newest matching receipt is `unknown`. | `scenario-<reason>` (for example `scenario-changed`, `scenario-not-pinned`), else the receipt's reason (for example `evaluator-unavailable`) |
| `failed` | The newest matching receipt failed. | The receipt's reason, else `assertion-failed` |

The assessment is `satisfied` when nothing is required or every criterion
`passed`, `unsatisfied` otherwise, and `unavailable` when the policy cannot be
read or no reviewed head is known:

| Unavailable reason | Cause |
| --- | --- |
| `no-workspace` | The merge's workspace (`workspaces/feature-<id>`, or `feature-<id>-strike` for a strike) does not exist here, for example a remote or reaped workspace. |
| `unsupported-layout` | A polyrepo project or a separate plan-home repo with required scenarios: PAN-6513 records no receipts there. |
| `plan-unreadable` | A git read, the spec parse or the receipt read failed. |
| `manifest-unavailable` | The trusted manifest loader threw. |
| `no-head` | Every reviewed head is unknown. |

`enforce` refuses `unsatisfied` and `unavailable`; `observe` reports both.

**Doors.** The common merge gate `evaluateIssueMergeGate` asks the decision
last, only for an otherwise-ready PR (so polling callers pay nothing for PRs
that are not ready). That covers the merge-ready set, the Merge button and the
auto-merge executor, the per-project merge queue, the merge train, approval
refresh, stack reclaim and the UAT batch promote, which reads the gate for
every member right before it promotes. `evaluateMergeSetGate` asks it with
every reviewed repo head for automatic polyrepo merges. `triggerMerge`
re-checks right before the forge merge, after verification: on the
single-repo path after the head-moved check, on the polyrepo path before any
member is armed. The operator `forge-merge` route, which skips the merge gate,
checks after its repo guards. The door refusals carry `refused: true`, so a
refused automatic merge is `blocked` and re-arms once newer receipts satisfy
the gate.

**Reporting.** The gate result carries `acceptance` (the decision) whenever the
mode is not `disabled`. The door re-checks log one line when the assessment is
not satisfied: `[merge] <ISSUE> acceptance evidence (<mode>): <summary>`.

**Refusal text.** `Cannot merge: acceptance evidence is <unsatisfied|unavailable> at <head12>: `
then up to five `<item>/<criterion> <status> (<reason>)` joined with `; `,
then `; and N more`, then the mode suffixes. An unavailable assessment prints
`<reason> (<detail>)` instead of the criteria. For example:

```
Cannot merge: acceptance evidence is unsatisfied at e4b7c19a3f20: intake/intake.ac1 stale (other-head)
```

**Recovery.**
- A `missing` or `stale` criterion: run `pan acceptance run <id>` while the
  workspace `HEAD` is the reviewed head, then merge again. The gate re-reads
  receipts on every call.
- `unknown (scenario-changed)` or `scenario-not-pinned`: re-pin the plan with
  `pan plan finalize`, which needs a new review.
- A project that cannot produce receipts (remote workspaces, polyrepo, a
  separate plan home): set `merge: observe`.

**Limitations.** Polyrepo projects and separate plan-home repos stay
`unavailable` while they have required scenarios (no multi-repo evaluator
yet). The PAN-5995 resume of a partially promoted UAT batch and the explorer
PR editor do not check evidence. Strikes are covered: a planless strike
requires nothing. Receipts are tamper-resistant against a work agent only with
agent isolation on (see above).

## Workflow templates at finalize and work start (PAN-6516)

A plan can pin a workflow in `plan.metadata.workflow` (`{ id, version }`, plus
`owner` when required). Five built-ins ship in code (`fix`, `feature`,
`upgrade`, `migration`, `incident`, each at version 1) and a project can add
its own workflows and a policy in `.pan/workflows.json`, read only at the base
revision through `readBaseRevisionBlob` (shared with `.pan/scenarios.json`).
The pure module is `src/lib/xbrief/factory-recipes.ts` (resolution, pin
read, lint, stamp, the start decision); the loader and planning-time checks
are `src/lib/xbrief/factory-recipes-load.ts`. A plan without a pin calls no
dependency anywhere: no manifest read, no git command, no change.

**Finalize (three sites).** `checkPlanWorkflow` runs before the PAN-6512
scenario check in `planFinalizeCommand` (`pan plan finalize`, exit 3,
`xBRIEF workflow check failed`), and `checkPlanFactoryPolicy` (the workflow
check, then `checkPlanScenarios` on the stamped document) runs in
`completePlanningArtifacts` and the complete-planning route (HTTP 422 with
`error` naming the failed check). `--no-quality-lint` never skips it. A clean
check stamps `digest` (sha256 over the raw `extends` chain) and `resolved`
(the effective workflow, no commit or time) onto the pin. A pin that already
carries both is compared, and any difference is `workflow-changed`.
`planDigest` strips both stamps, so a critic's recorded digest still matches.

**Snapshot rule.** After finalize nothing re-resolves a pinned plan: the start
gate, the cancel guard and PAN-6517's budgets read `plan.metadata.workflow.resolved`.
A new version, an edited project workflow or a tightened policy never changes
a finalized plan. The plan-integrity gate protects the snapshot after work
starts, because it strips only lifecycle fields.

**Work start.** `workflowStartRefusal(doc, { issueId, startedBy, priorStartedBy })`
allows a start when the plan has no pin, the snapshot says
`operatorStartRequired: false`, `startedBy` satisfies `isOperatorStartedBy`, or
`priorStartedBy` (the existing `agent-<issue>` state) does. Only an operator
start satisfies an approval; the `released` label is never read. A pin with a
missing or malformed snapshot fails closed. Two call sites:

- `spawnIssueAgentForRoute` (`routes/agents/spawn-issue.ts`), right after the
  empty-plan check and before any side effect, answers HTTP 403 with
  `code: 'workflow-approval-required'`, `workflow`, `approvals`, `error` and
  `hint`.
- `spawnClaimedAgent` (`lib/agents/spawn.ts`), reached by `pan start` and the
  reactive lifecycle dispatch, calls `assertWorkStartAllowed`
  (`lib/agents/workflow-start-gate.ts`). It keeps the existing missing-plan
  check and message and throws `WorkflowApprovalRequiredError`. Slot spawns
  and the `strike` and `knowledge` roles are not gated.

The post-planning auto-start maps that 403 to skip reason
`approval-required`: the hand-off stands down (`handoff.abandoned`, outcome
`stood-down`, reason `operator approval required: …`), with no retry and no
`planning.failed`, and the issue stays Planned.

**Cancel guard.** `pan task cancel` refuses (exit 1, nothing written) an item
whose `metadata.stage` is a plan-item stage of the snapshot, or any non-empty
`metadata.stage` when the pin has no readable snapshot
(`workflowStageOfItem`). Other verbs are unchanged.

**Limitations.** Budgets are enforced at launch only when `[budgets] enforce` is on (see
[Budget holds at launch and retry](#budget-holds-at-launch-and-retry-pan-6517)).
Finalize never fetches. No setting forces every plan to pin a workflow. Hand
edits of the continue file are not prevented. A process that runs `pan start`
with operator provenance counts as an operator.

## Budget holds at launch and retry (PAN-6517)

Opt-in hard limits on spend (`max_usd`), elapsed minutes (`max_minutes`) and
retries (`max_retries`) for three scopes: the run (`run:<ISSUE>`, limits from
the pinned workflow budget `plan.metadata.workflow.resolved.budget`), the
project (`project:<key>:<periodStart>`, the `budget:` block in
`projects.yaml`, period `day`, `week` or `month` in UTC, no minutes) and the
running order book that lists the issue (`book:<key>:<bookId>`,
`settings.budget`). With `[budgets] enforce` unset or false in
`cloister.toml`, every check returns `allowed` before any other read, and the
warning-only `[cost_limits]` alerts (`checkCostLimits`) are unchanged. The pure
contract is `lib/cloister/factory-limits.ts`; the ledger is
`factory-limits-store.ts`; the gate is `factory-limits-gate.ts`.

**Launch sites.** Every work-agent launch that is not a swarm slot is an
attempt and is checked before the site stops an agent or writes a launcher, a
pane or agent state:

- `spawnClaimedAgent` (`lib/agents/spawn.ts`) calls `admitWorkLaunch` right
  after the model is selected; a refusal rejects the spawn.
- `resumeAgent` (`lib/agents/resume.ts`) returns `{ success: false, error }`
  before the launcher write and `beginAgentLaunch`.
- `restartAgent` (`lib/agents/recovery.ts`) checks after the model resolves
  and before the restart warning and the stop, so a refused restart leaves the
  running agent untouched.
- `recoverAgent` throws `BudgetPausedError` before closing the dead pane.
- `performHandoff` (`lib/cloister/handoff.ts`) calls `preflightWorkLaunch`
  before it waits, stops or respawns; the replacement spawn reserves.
- The start route (`POST /api/agents`, `spawn-issue.ts`) runs
  `budgetPreflightResponse` after the workflow approval check. It may record a
  hold but never an attempt, because its detached `pan start` reserves in
  `spawnClaimedAgent`. A pause answers HTTP **409**
  `{ success: false, code: 'budget-paused', budgetPaused: true, holdIds, reasons, error, hint }`
  (never 403, which unattended callers read as unauthorized); an unavailable
  ledger answers 503 `code: 'budget-ledger-unavailable'`.

A refusal never calls `recordAgentFailure`, so it never raises
`consecutiveFailures` or marks an agent troubled. The `messageAgent` relaunch
fallback is not gated: it is unreachable while
`ALLOW_SESSION_ROTATION_ON_RESUME` is false.

**Reservation.** `reserveRun` runs in one `BEGIN IMMEDIATE` transaction, so
the dashboard and a detached `pan start` serialize:

1. An unresolved hold on any of the launch's scope keys pauses it (the issue
   gets its own hold row with the same reason).
2. Settlements are computed: the run's own earlier open attempt always (the
   new launch supersedes it), another run's open attempt only when its agent is
   neither running nor starting and it is older than `LAUNCH_GRACE_MS` (5
   minutes). A settled attempt records the cost its agent recorded since it was
   reserved.
3. Each scope is evaluated against its effective limits: per field the smaller
   of the stored limits (set at the first reservation, only ever lowered by later
   reservations) and the file's current
   value, plus the scope's grants. An unparsable input yields
   `limits-unreadable`. A retry beyond `max_retries` yields
   `retries-exhausted`; `now − anchor ≥ max_minutes` yields `time-exhausted`;
   settled plus in-flight spend at or over `max_usd`, or a positive estimate
   that would take it over, yields `spend-exhausted`. A model with no price
   under any `max_usd`, without an `unpriced` grant, yields `pricing-unknown`.
4. Any reason inserts one hold per failing scope (deduplicated on scope, issue
   and reason) and returns `paused`: no attempt, no estimate, no settlement.
   Otherwise the settlements are written and the attempt
   (`run:<ISSUE>#<n>`, estimate `budgets.reserve_usd`) is inserted.

Settled spend is always the sum of `cost_events` in the scope's window; in
flight is, per open attempt and per open delegated launch, its estimate less the
cost its own agent recorded since it was reserved.

**Workers and specialists (PAN-7866).** Launches of role `worker`, `review`,
`test`, `ship` and `knowledge` reserve in `budget_launches`
(`budget-launches.ts`), never in `budget_attempts`: they count toward no
`max_retries` and never settle the work agent. Swarm slots, `pan spawn` panes
and the strike, plan and flywheel roles are not checked.

- `admitAgentRelaunch` admits one agent that starts now, by its role. The pane
  launches in `spawn.ts`, `resumeAgent`, `restartAgent` and `recoverAgent` call
  it, so every specialist launch passes it.
- `admitDelegatedGroup` reserves members that start together, all or none.
  `startWorker` (`lib/agents/worker/start.ts`) reserves before it creates a
  worktree. The review door and its recoveries go through `review-budget.ts`,
  with the review run id as the group.
- `releaseUnlaunched` settles members that are confirmed dead after a launch
  that failed.
- Refused worker routes (`/api/workers`, `/api/fleet/workers`,
  `/api/self/workers` and the machine work route) answer the same 409 and 503
  bodies as the start route, through `budgetRefusalResponse`.

One agent has at most one open row. A launch in the same group reuses it, and
the part its agent has not spent moves from "in flight" to what the group needs.
A member that is reserved but not launched yet, or was launched less than
`LAUNCH_GRACE_MS` ago, is admitted without evaluating limits, so a group is never
refused half way; the price check still runs.

**`reservation-short`.** When recorded spend is below `max_usd` but a delegated
launch does not fit, its hold gets this reason. It refuses that launch only:
step 1 ignores it. A repeated refusal that needs at least as much replaces its
detail, but a waiting review stays named in `launchRole`. It resolves when a group of the same issue with at least that estimate is
admitted (`system:reserved`), when the sweep finds that it fits (`system:fits`),
or by an operator's grant. Once recorded spend has reached `max_usd` the reason
is `spend-exhausted` and pauses the scope.

**Settlement.** `reconcileBudgetLaunches` (`budget-reconcile.ts`) runs on every
deacon-lite tick and before each delegated admission. `settle_reason` is one of:

| Reason | Evidence |
| --- | --- |
| `reported` | a worker report, or a report file of the review run, written since the agent's last launch |
| `finished` | another role had no work activity for 10 minutes |
| `died` | confirmed death, once the launch is older than `LAUNCH_GRACE_MS` |
| `launch-failed` | confirmed death of a member that was reserved but never launched, or whose launch failed |
| `superseded` | the agent was reserved again in another group |

`reported` and `finished` wait for late cost: 60 seconds when the agent has
recorded cost, else 10 minutes. An indeterminate probe settles nothing.

**Deadline.** `requestBudgetCheckpoints` (`budget-checkpoint.ts`) asks each live
worker once when `max_minutes` of its run or book, with granted minutes, has
passed. The request is stored on the row (`checkpoint_for`, `checkpoint_at`)
before it is sent, so a restart does not repeat it; a failed delivery is tried
three times in all. A worker that already reported is not asked. Nothing is
stopped.

**Tables** (`overdeck.db`, created lazily): `budget_scopes` (anchor and stored
limits of runs and books), `budget_attempts`, `budget_launches` (one row per
worker or specialist launch: group, agent, role, estimate, reserved, launched
and settled times, `settle_reason`, checkpoint request), `budget_holds` and
`budget_grants`. Rows are never deleted. A hold is resolved once; until then only
the detail of a `reservation-short` hold is replaced.

**Stand-down.** `classifySpawnSkip` maps the 409 to skip reason
`budget-paused`, which is in deacon-lite's `STAND_DOWN_SKIP_REASONS`: the
deferred hand-off retry journals `handoff.abandoned` (outcome `stood-down`)
instead of retrying for two hours. The post-planning auto-start maps it to
`approval-required` and stands down without `planning.failed`.

**Resume door.** `GET /api/budgets/holds` lists open holds (project holds of
an ended period are left out). With `?reservations=1` it adds `reservations`: open
delegated reservations and those settled in the last 24 hours
(`budget-reservations.ts`), which probes each of their agents. `POST /api/budgets/holds/:id/resume` with
`{ add?: { usd?, minutes?, retries? }, allowUnpriced?, reason }` answers 404
for an unknown hold, 409 for a resolved one, 400 for a malformed body or a
missing matching field (`add-required`). It appends one `budget.resumed` line
to `<OVERDECK_HOME>/logs/budget-audit.jsonl` first (500 and no change if that
fails), then inserts the grants and resolves every open hold of the scope in
one transaction. Both routes admit only the internal token or the root
session; their route-scope rows are `admin`. Resuming never starts an agent; the
answer's `next` says what follows.
The CLI forms are `pan cost holds`, `pan cost reservations` and `pan cost resume`, which refuses inside
an agent session; the dashboard form is the Needs you budget hold card.

## Deployed revision verification (PAN-6518)

Opt-in per project with `verification.release` in `projects.yaml` (see
[CONFIGURATION.md](CONFIGURATION.md#release-verification-verificationrelease)).
Off, nothing runs and nothing is stored. It is separate from the
`release.components` engine (`runRelease`, `pan rollout status|retry`):
neither reads the other, a `runRelease` result never counts as `verified`, and
this capability never runs a rollback.

**Event source (D-1, D-2).** A `deployment_status` delivery on the signed
`POST /api/webhooks/github` route is only a wake-up: `handleDeploymentStatus`
([`factory-release.ts`](../src/dashboard/server/services/factory-release.ts))
takes `repository.full_name` and `deployment.id`, then `verifyRelease` reads
the deployment and all its statuses from GitHub with `runGh`. No webhook value
is stored. The freshness window reads `deployment_status.updated_at` and
`created_at`. `check_suite`, `check_run`, `status` and merges never create or
change a release record. `pan rollout sync <project>` reads the newest 10
deployments of each configured environment when no webhook arrives: it records
them oldest first without side effects, then verifies only the newest finished
one, so an old failure followed by a newer success places no hold.

**Correlation (D-5).** In the project's main checkout:
`git fetch origin <base>`, then `git merge-base --is-ancestor <sha> origin/<base>`
decides whether the deployed commit is on the base branch. A failed fetch
leaves it unresolved (never "no"), so the next call recomputes it. The changes
are the first-parent commits since the previous current deployment, at most 50.
Git runs through async `execFile` with the repo-exec guard, so repository hooks
never run.

**Deployment state (D-9), first match wins:**

| State | Reason | When |
|---|---|---|
| `unknown` | `revision-unresolved` | Ancestry could not be decided. |
| `unknown` | `not-on-base-branch` | The deployed commit is not on `origin/<base>`. |
| `failed` | `deployment-failed` | The newest status is `failure` or `error`. |
| `pending` | `not-deployed` | No `success` status yet. |
| newest check run | its reason | `verified`, `failed` or `unknown` from the last check run. |
| `deployed` | `no-checks` / `checks-pending` | No check run (yet). |

**Release status of an issue (D-10):** `failed` when the newest finished
deployment failed and contains the PR's merge commit; else the current
deployment's state when it contains it; else `merged`. `unknown` with
`disabled`, `no-merge-commit` or `revision-unresolved` otherwise.

**Checks (D-6, D-7)** ([`factory-release-checks.ts`](../src/lib/cloister/factory-release-checks.ts)).
Checks run one at a time for the current deployment only, after
`settle_seconds`. Each is a `GET` or `HEAD` to the configured URL with
`redirect: 'manual'`, no credentials and a 64 KiB body cap; the deadline is an
`AbortController` plus the injected timer, raced against the request. One check
run spends at most 5 minutes; the rest are `unknown`/`budget-exhausted`.
Classification, first match wins: deadline → `unknown`/`timeout`; other error
→ `unknown`/`unreachable`; `revision_header` missing → `unknown`/`revision-missing`;
a header naming another commit → `unknown`/`revision-mismatch`; another status
(a 3xx included) → `fail`/`status-mismatch`; missing `expect_body` →
`fail`/`body-mismatch`; otherwise `pass`. A response from another revision is
never green and never a regression of this one. Body excerpts and URLs are
redacted.

**Side effects (D-11 to D-14).** Only for the newest finished deployment of the
environment, and only when the derived state differs from the snapshot's
`effects.state`, so a duplicate event or a recheck that fails again notifies
nobody twice. `failed`: place the project hold (when `hold` is true), write the
regression draft once, and emit one `release-failed:<project>:<id>` activity
(error, desktop). `unknown` and `verified`: one `release-unknown` /
`release-verified` entry each. A deployment lock (`wx`, stale after 20 minutes
or a dead pid) makes verification single-flight; a status that arrives while
the lock is held is applied by one re-read before the lock is released.

**Store (D-8)** ([`factory-release-store.ts`](../src/lib/cloister/factory-release-store.ts)),
under `<OVERDECK_HOME>/release/`: `deployments/<project>/<id>/deployment.json`
(statuses merged by ID, rewritten by temp file and rename),
`checks/<checkRunId>.json` and `regression-draft.json` (written once),
`holds/<project>.json`, the append-only `hold-log/<project>.jsonl`, and
`locks/`. It is outside every workspace and outside the paths an isolated agent
can write. PAN-6519 reads it through `listReleaseRecords`, `readReleaseRecord`,
`listReleaseHolds` and `readReleaseHold`.

**Hold doors (D-15, D-16).** The auto-merge executor checks the hold after the
Deft hold; a held row stays `pending` and merges on the first tick after the
hold is cleared. Batch auto-promote reports `action: 'held'`,
`detail: 'release-hold'`. Manual merges and the merge gate are unchanged, so a
fix can land. Only `pan rollout clear-hold <project> --reason "…"` clears a
hold; it logs the reason and the OS user. By default a hold stays after a
later check passes, because that does not prove that the cause is gone. A rollback
from here is not built yet.

**Deploy chip (D-18).** `withReleaseHolds` in
[`deploy-progress.ts`](../src/dashboard/server/services/deploy-progress.ts)
shows each held project as a `failed` deploy with trigger
`release verification · <environment>` and the hold summary as its error; a
reload of the same project wins.

**Limitations.** GitHub deployments only; single-repository projects with
`github_repo` only. No authenticated probes, no polling loop (run
`pan rollout sync` from a schedule), and no resume of a check run a dashboard
restart interrupted (`pan rollout sync` runs it).

## Semgrep sast gate (PAN-4590)

The built-in `sast` gate scans the lines a branch adds with the managed Semgrep
CLI (`~/.overdeck/bin/semgrep`). It runs only when `security.semgrep.enabled`
is `true` in `~/.overdeck/config.yaml`; with Semgrep off it runs no process and
adds no row to the artifact. The pure logic is `src/lib/cloister/sast-gate.ts`;
the process side is `src/lib/cloister/sast-run.ts`.

**Mode.** `security.semgrep.gate` sets it for every project: `off`, `advisory`
(the default) or `blocking`. The operator-owned `verification.sast` key in
`projects.yaml` overrides it for one project. It cannot turn Semgrep on, and an
invalid value is ignored with a warning, never read as `blocking`. A repo's
`.pan.yaml` cannot set either key.

**Policy tier (PAN-4593).** `security.semgrep.tier` is `local` by default. The
two tiers keep the same diff scope, severity filter, gate mode and skipped
failure behavior, but run different scanner commands:

| Tier | Command and cwd | Credential environment |
| --- | --- | --- |
| Local | `semgrep scan --config <config> ... --json --metrics off --error -- <changed-path> ...` in the live repo root | `SEMGREP_APP_TOKEN` and `SEMGREP_RULES` removed |
| Platform | `semgrep ci --oss-only --json --no-suppress-errors --baseline-commit <base> --include=/<changed-path> ...` in a disposable independent clone | resolved token/app URL plus explicit repository, branch, head commit and open PR/MR metadata; inherited `SEMGREP_*` and CI-detector variables removed |

Platform policy comes from the authenticated Semgrep deployment, so it does
not add `security.semgrep.configs` to argv. Every `--include` is root-anchored
and escapes `\`, `[`, `]`, `*`, and `?`, which preserves the exact changed-file
boundary instead of treating a path as a Semgrep glob. `--oss-only` prevents
Secrets and proprietary-engine downloads.

| Situation | Gate row | Run outcome |
| --- | --- | --- |
| Off, or Semgrep disabled | none | unchanged |
| Advisory, no findings | `passed: true, required: false` | passes |
| Advisory, findings | `passed: false, required: false`, findings in `output` | passes |
| Blocking, no findings | `passed: true, required: true` | passes |
| Blocking, findings | `passed: false, required: true` | `failedCheck: sast` |
| No findings, and a repo could not be scanned (binary missing, scanner error, registry unreachable, timeout, unreadable output, git error) | `passed: true, required: false, skipped: true`, reason in `error` | passes |

A finding from a repo that was scanned counts even when another repo could not
be scanned. A skipped gate is never a silent pass. The artifact keeps its
`output`, `error` and `skipped: true`, the Command Deck Test/Lint transcript
prints `SKIPPED: <reason>`, and the review context names the unscanned repos.
A passing row that lists suppressions or notes sets `keepOutput`, so the
artifact keeps that output too.

**Scope.** For each repo root: `base = git merge-base origin/<target> HEAD`.
The targets are `git diff --name-only --diff-filter=AMR <base>` (working tree,
existing files only), passed explicitly after `--`. A finding counts only when
its line range overlaps a line added in `git diff -U0 <base>` and its severity
is at or above `security.semgrep.severity` (default `ERROR`). Semgrep severities
map as `CRITICAL`/`HIGH`/`ERROR` → `ERROR`, `MEDIUM`/`WARNING` → `WARNING`,
`LOW`/`INFO` → `INFO`, anything else → `WARNING`. A finding on unchanged lines
that the change caused (a deleted sanitizer) is missed; the security review
lane covers that. Untracked files are not scanned. A root with no changed files
runs no scan.

**Baseline mode only in the disposable clone.** Local's explicit targets touch
no git state. Platform first makes a `git clone --no-local --no-checkout` under
`~/.overdeck/tmp/semgrep-platform/`, checks out the captured head detached,
restores the source repo's origin URL, and copies the current changed-file
contents into the clone. It passes the merge base as `--baseline-commit`, so
Semgrep records a diff scan instead of treating omitted paths as fixed by a
full scan. `semgrep ci` may reset its cwd or create baseline worktrees, so the
disposable clone protects both the live issue workspace and its shared git
metadata. Cleanup runs after every outcome.

**Exit codes and JSON errors.** Local's `semgrep scan --json --metrics off
--error` and Platform's command both classify exit `0` as clean and `1` as
findings. Any other code skips the repo with a redacted stdout/stderr tail as
the reason. Platform exit 13 is named specifically as an invalid token, with
the recovery to replace `api_keys.semgrep` or `SEMGREP_APP_TOKEN`. A Platform
JSON report whose top-level `errors` array is non-empty also skips that repo;
findings from an incomplete report are never counted as a successful scan.
Scanner, registry and authentication failures remain skipped, non-required
gate results in advisory and blocking mode.

**Process.** Each scan takes a slot in the quality-gate admission queue
(`gateName: sast`, no memory footprint key) and releases it in `finally`. The
worker's admission phase moves to queued and back to running around it, so the
verification worker's run deadline is not spent waiting in the queue. It runs in its own process
group and the whole group is killed at `security.semgrep.timeout_seconds`
(default 300). The child env sets `SEMGREP_ENABLE_VERSION_CHECK=0`,
`SEMGREP_SEND_METRICS=off` and `OVERDECK_GATE_ADMITTED=1`, keeps Semgrep state
in `~/.overdeck/tools/semgrep/`, and removes `SEMGREP_RULES`. The sanitized
Local environment removes `SEMGREP_APP_TOKEN`; Platform adds the resolved
token and app URL only to its scanner child. It also sets `SEMGREP_REPO_NAME`,
`SEMGREP_REPO_URL`, `SEMGREP_BRANCH`, `SEMGREP_COMMIT`, and, when an open review
artifact exists, `SEMGREP_PR_ID` and `SEMGREP_JOB_URL`. The repository name is
derived from origin, with the repo-root basename as a fallback. All inherited
`SEMGREP_*` metadata/behavior keys and Semgrep's CI-detector keys are removed
before these values are added. No agent pane receives the token. Nothing in the
gate throws into the runner: any failure is a skipped result.

**Suppression surfacing (FR-10).** The gate reads the same `-U0` diff for added
`nosemgrep` comments (except in prose files such as `.md`, `.mdx` and `.txt`,
which Semgrep never scans), edits to any `.semgrepignore`, and changes under a
repo-local rule path (a `configs` entry that is not a registry id, plus
`.semgrep.yml`, `.semgrep.yaml` and `.semgrep/`). It lists them in the gate
output even when the scan is skipped. They never fail the gate; the security
review lane judges each one.

**Review context (FR-4).** The run writes `<workspace>/.overdeck/sast-latest.json`
with the selected `tier` and each repo's head. `buildReviewContext` adds `semgrepFindings` to the
manifest: `fresh` with the findings and suppressions when every reviewed head
matches, `stale` when any head moved, `absent` when there is no record. Review
never runs Semgrep itself. `formatTier1Summary` lists up to 10 findings and 10
suppressions, and `roles/review-security.md` tells the security lane to confirm
or dismiss each finding and to check each suppression.

**CI check (PAN-4592).** `pan semgrep ci-setup` adds a GitHub Actions workflow
whose `semgrep` job carries the gate mode in its `OVERDECK_SEMGREP_GATE` env
line, written once from this gate's mode (`off` is written as `advisory`). In
`blocking` mode a pull request that adds a finding fails the `semgrep` check,
which the CI failure relay delivers like any other red check. In `advisory`
mode the job always concludes green and only prints a warning, so no
merge-verdict reader needs an advisory rule for it: `ADVISORY_CHECK_NAMES`
(`src/lib/advisory-checks.ts`) is unchanged, and a green advisory run is never
relayed. The workflow does not follow later changes to `security.semgrep.gate`
or `verification.sast`; the operator edits the env line. See
`configuration/semgrep.mdx`, "CI workflow".

## Verdict feedback routing

A review `request changes` or a failing test/UAT run returns work to the work
agent as PR review comments and/or a `pan tell` nudge. Delivery is confirmed
against the agent's transcript; an unconfirmed delivery surfaces a
needs-you escalation instead of reporting success (PAN-3846). The PR thread
and the transcript are the evidence of what the agent was told; the pipeline
journal records only that a delivery happened (#4035).

Review and UAT feedback are relayed from `pan admin specialists done`, a
fresh CLI process per verdict, so "already delivered" cannot live in process
memory: Herdr, which prompts the agent directly, remembers message ids only
for its own process. After a fresh delivery the relay appends
`feedback.delivered { kind, dedupKey, agentId }` to the pipeline journal,
and a later relay with the same key skips target resolution and delivery on
every backend (`cloister/feedback-delivery-record.ts`). The key names the
verdict episode: the review run id, or the head plus the count of passing
verdicts of that kind journaled so far (`review.verdict APPROVED`,
`uat.verdict passed`). Two failures on one head with no pass between share a
key and deliver once; fail, pass, fail on one head delivers twice, and the
keyed tmux/PTY-supervisor stores see the new key too. With no pass
journaled the key is the pre-#4035 key. A delivery that did not land is
journaled as `feedback.undelivered { kind, dedupKey?, reason }` instead
(PAN-6190), so the Flywheel board shows "review feedback not delivered"; the
skip check reads only `feedback.delivered`, so the next verdict run retries
it. The entry is also the only report of an undelivered delivery: deacon-lite's
routine 18 (`watchUndeliveredFeedback`, PAN-7274) reads it, tells the Flywheel,
raises Needs-you after 10 minutes and clears the row when the case is settled.
Report one through `reportUndeliveredFeedback` (`cloister/undelivered-feedback.ts`),
never with a needs-you row of your own: nothing would clear it. Only an issue
with no workspace, which has no journal, still gets its row at once.
The review relay records `feedback.undelivered` on every branch that
leaves the agent untold: no live target, a failed or unconfirmed nudge, a feedback file that could not be written, a
forge that does not show the rejection yet, and a delivery that hit the
`specialists done` deadline. A repeated verdict is skipped
before its target is resolved, so it no longer revives a stopped agent; the
feedback file written for the verdict stays in the workspace as the durable
record the agent reads on its next start. The relay's needs-you
announcements (`surfaceIssueFeedbackNeedsYou`) go through
`emitActivityEntryOncePortable`, because the CLI process has no activity
store; with no store the entry is posted to the dashboard's
`/api/internal/events/append-once` route. The `specialists done` deadline
branches journal `feedback.undelivered` (PAN-7274). A call without an `id`
gets a fresh key, so no later row can clear it; pass one when the condition
can end. A
failed settled append falls back to the queued `emitActivityEntry` path with
the same id (PAN-6687).

**Feedback that waits for memory (PAN-8472).** The resolver
(`resolveIssueFeedbackTarget`) starts or resumes no agent while the memory
governor says no (`cloister/start-memory.ts`: band `ok`, or a trigger that is
only CPU with the warning amount of memory free; an unknown amount is no). A
live agent gets its message at any memory level, and an operator pause is
judged first. The resolver then answers `waitsForMemory`. The review, UAT,
CodeRabbit, verification, CI and merge-conflict relays journal
`feedback.waiting { kind, dedupKey, message, reason }` and raise no "needs
you" row. Deacon-lite's `deliverWaitingFeedback`
(`cloister/waiting-feedback.ts`) reads those entries every minute, oldest
first. It makes at most one delivery attempt in a pass, and so starts at most
one agent. It drops an entry that the pipeline overtook, or whose pull request
is merged, closed, replaced or has a newer commit; a draft ends nothing. A
delivery journals `feedback.delivered` (a conflict message:
`conflict.repair-requested`), and a failure `feedback.undelivered`. The
journal is the only record, so a restart loses nothing. `pan show` and the
Flywheel board say "feedback waits until memory is free".

**Keyed nudges to Codex app-server agents fall back to unkeyed (PAN-6190).**
The relays send their nudge with a dedup key, and the keyed delivery cascade
(`deliverKeyedAgentMessage`, `lib/agents/delivery.ts`) uses only tiers that
enforce the key: the PTY supervisor and tmux markers. A Codex agent launched
on the app-server host has neither, so the keyed cascade refuses it with "the
Codex app-server tier cannot enforce a dedup key", the same refusal ACP and
Channels targets get. Every keyed relay (review, UAT, CodeRabbit, conflict
repair, blocker wake) retries that refusal once unkeyed, and the unkeyed
cascade delivers through the app-server socket. The review relay's
`feedback.delivered` journal entry still deduplicates across processes.
Before this, the keyed cascade fell through to a tmux paste into a pane that
does not exist ("no current target"), and every review verdict on a Codex
work agent stayed unread until someone relayed it with `pan tell`. Both `pan admin specialists done`
and the dashboard verdict route (`POST /api/specialists/done`) journal the
verdicts they record. Each skip is journaled as `feedback.skipped`; the
review relay's repeated-delivery detector counts those since the key's last
delivery and surfaces a needs-you on the second skip, across processes
(without a workspace it falls back to an in-process count). A journal line
torn by a crash is closed off before the next append, so it cannot swallow
the entry after it.

**Recording retries transient forge failures (PAN-4263).** `pan admin
specialists done` finds the PR through `discoverArtifact` (`lib/forge.ts`),
which retries a rate-limit, network or 502/503/504 failure twice, after 2 s
and 8 s (`lib/forge-transient.ts`). A 502/503/504 counts in any of gh's
wordings (`HTTP 502`, `failed: 502`, `non-200 OK status code: 502`), and so
does GitHub's GraphQL `Something went wrong while executing your query`
(PAN-5015). A 500 does not. A lookup that still fails is reported as
`Couldn't reach <forge> to find the review artifact for <branch>: <reason>`,
never as "No open review artifact": only gh's own "no pull requests found"
answer (or an empty `glab mr list`) means there is no PR, and a closed PR on
the branch reads as none. The command checks the caller's identity before it
calls the forge. A review verdict whose lookup or post still fails for a
transient reason is journaled as `review.verdict-deferred` (status, run id,
notes capped at 100 000 bytes, the caller's agent id or `null` for an
operator, and the reason), and the command exits 1. deacon-lite's
`recoverStalledReviews` replays it while that entry is the journal's last,
once it is at least 10 minutes old, by running
`pan admin specialists done review` again under the original caller, so every
guard runs again (`cloister/deferred-verdict-replay.ts`). Another transient
failure journals a fresh deferral, which is the next cooldown. The replay
stops with `review.verdict-replay-gave-up`: `superseded` when the review
parent's run id has moved on, `cap` after 7 deferrals of one run (about an
hour, with an activity warning for the operator), `failed` when the replay
failed for another reason. Test and UAT verdicts are not deferred; they get
the same honest error and exit 1.

A failed browser UAT is observed where the test agent records it:
`pan admin specialists done test <id> --uat-status failed` (or the `uat`
role). After posting the verdict comment, that command relays the UAT notes
through `relayUatFailureFeedback` (`cloister/uat-failure-feedback.ts`)
to the work agent, or to a needs-you when no agent can be reached. Delivery
is keyed on the tested commit (`--tested-sha`, else the PR head) within the
current UAT pass episode, as above; the command journals every UAT verdict
as `uat.verdict`, and a passing one starts the next episode (PAN-4030,
#4035). A repeated failure under an already-delivered key is normally caught
before a feedback file is written, and is journaled as `feedback.skipped`; the second skip of one
key surfaces a single needs-you ("UAT is not converging") instead of
relaying again, so identical failures on one head reach the agent once and
the operator once (PAN-3580). The key does not hash the UAT notes: they are
free text that varies run to run, and a notes-keyed delivery would re-tell
the agent on every re-run of an unchanged head.

**CodeRabbit findings reach the work agent (PAN-4773, PAN-6464).** CodeRabbit
is advisory. No merge gate reads its status (`lint:no-coderabbit-merge-gate`).
The reviewer works in parallel with CodeRabbit. Only the review agent's
approval command can wait for CodeRabbit to finish reviewing the current
commit on a GitHub feature PR.

While the status is `pending`, `holdApprovalForCodeRabbit` checks it
at intervals of at least 15 seconds. Each command budgets 60 seconds,
including GitHub reads. Exit 75 with
`Verdict not recorded yet` tells the reviewer to follow the message and
retry. The total wait is at most 10 minutes per review attempt. A recovered
attempt keeps its start time. A new dispatch on the same commit gets a new
clock. When CodeRabbit finishes, the command gives the reviewer any threads
missing from the review context and previous retries in `coderabbit-findings.txt`.
It exits 75 so the reviewer can check the evidence, update the report and
retry with the appropriate verdict. Each thread appears once per attempt.

An absent, skipped, rate-limited or unreadable status never delays approval.
A failed read or write also lets the verdict proceed. Blocked or failed
verdicts, operator decisions, strikes, polyrepo and GitLab issues, missing
run IDs and deferred verdict replays bypass the wait.

The `pull_request_review` webhook passes submitted, non-dismissed reviews
from `coderabbitai[bot]` on `feature/<issue>` branches to
`relayCodeRabbitReview` (`cloister/coderabbit-feedback.ts`). It needs a
pipeline workspace and at least one top-level inline thread. The relay
checks these stages in order.

1. **Approved.** An approval on the current commit takes precedence over
   an active run. If GitHub cannot confirm the status, the newest journal
   verdict must be an approval whose commit matches the webhook head
   (at least seven characters). The relay tells a live agent to reply to
   rejected or trivial findings and leave worthwhile threads unanswered for
   follow-up. Do not push unless merging would break users, lose data or
   open a security hole. Delivery never restarts a stopped agent, clears an
   operator stop or raises Needs-you.
2. **Held.** During verification or review the relay records `feedback.held`
   once per review and confirms that it can read the saved threads. If the
   write fails, Needs-you shows the review link and warns against pushing.
   The relay also holds findings if approval is unknown or the journal
   changes during the lookup. A blocked or failed verdict tries to release
   the findings as rework after sending the rejection. Otherwise
   [deacon-lite](#deacon-lite-eighteen-routines) releases them after the run.
3. **Rework.** Once GitHub confirms the commit is unapproved and no run
   is active, the agent fixes accepted findings and replies on the threads
   it rejects. It finishes before
   requesting another review and avoids pushes during verification or review.
   After a change, it names the thread IDs in
   `pan review request <id> -m "CodeRabbit <thread ids>: …"`.

Delivery uses the review ID to prevent duplicates. The feedback file lists
each thread's ID, path, line, severity, title and link. Rework can revive a
stopped work agent. For an adopted PR with no work-agent state and no live
slot, a live handoff conversation linked to the issue can receive feedback
(PAN-5271). The relay never starts a conversation. If delivery fails, it
records `feedback.undelivered`; routine 18 acts on it only for rework.

The relay runs on the webhook only, so a review posted while the dashboard is
down is not routed later. The reviewer context still lists CodeRabbit findings
as advisory (`cloister/review-context.ts`).

**Unsettled findings become a follow-up issue after merge (PAN-5218).** A merge
can land minutes after CodeRabbit posts, before the work agent answers. So after
the merge, `fileAdvisoryFollowups` (`cloister/advisory-followup.ts`) reads the
latest journal entry for each CodeRabbit review, including `feedback.held`
when the PR merged before release. It files one follow-up issue per review
with unsettled threads. This happens only after the forge confirms the merge.

- Two triggers run the same filer. The post-merge kick starts it right after
  `merge.completed` and never awaits it (`cloister/merge-agent.ts`). The
  deacon-lite patrol (`recoverAdvisoryFollowups` in
  `cloister/advisory-followup-patrol.ts`) re-runs it for a merged issue whose
  journal still holds a pending delivery, once `merge.completed` is at least
  10 minutes old and the delivery at least 2 minutes old. That covers a
  restart mid-filing and a relay that journals after the merge. Close-out and
  the closed-issue reaper file any pending delivery before they delete the
  workspace, because the journal goes with it.
- A reply by anyone other than CodeRabbit settles its thread. For held
  findings and undelivered findings on an approved head, only a reply counts.
  For other findings, a later single-parent PR commit to the file (by author
  date) or a later `review.requested` note naming the exact thread ID in a
  `CodeRabbit <ids>:` segment also counts. A read that GitHub answered with an
  error provides no evidence. When GitHub did not answer (no connection, a pause),
  nothing is decided, journaled or asked, and the patrol tries again (PAN-7422).
- One issue per delivery key, created through the GitHub App, so its bot is the
  author, with `eltmon` as assignee. Before creating, the filer searches the tracker repo for a
  `CodeRabbit follow-up for` issue whose body holds the delivery key. A hit
  repairs the journal instead of filing again, and a failed search files
  nothing. Each filing is journaled as `feedback.followup_filed`. The body lists
  every unsettled thread.
- When filing fails (a tracker that is not GitHub, no App configured, a failed
  duplicate search, a forge error other than no answer, or the App lacking the **Issues: Read and
  write** permission), the filer raises Needs-you with every unsettled finding
  and journals `feedback.followup_failed`. Either entry closes the key for good,
  and so does `feedback.followup_settled`.
  The App needs that permission granted in its GitHub App settings and accepted
  on the installation before any follow-up can be filed.
- A delivery whose threads are all settled is journaled as
  `feedback.followup_settled`, so a restart does not ask GitHub about it again
  (PAN-7517). One that was journaled before this change (no `threads`) needs no
  read.
- Each follow-up is assigned to `eltmon`. The Flywheel's author gate is
  unchanged: it accepts the bot-authored issue through its assignee rule, and
  the issue still waits for the operator's `released` label before any pickup.

The UAT verdict comment ends with a machine marker carrying the outcome and
the commit UAT exercised, `<!-- overdeck-uat: failed sha=<commit> -->` (the
`--tested-sha`, else the PR head when the verdict was posted). Merge
readiness reads it back from the PR; see the next section.

## The merge gate (#4016, #4021, #4036)

One function decides whether an issue's PR may merge:
`evaluateIssueMergeGate` (`cloister/merge-gate.ts`) reads the PR facts from
the forge (`cloister/pr-facts.ts`) and judges them with
`evaluateMergeReadiness`. Every merge door asks it: the merge-ready set
(`getMergeReadyIssues`, which feeds the Flywheel merge order and the merge
train), the dashboard Merge button, the auto-merge executor and the merge
train's merge-next (all through `triggerMerge`), the per-project merge
queue, and the auto-merge scheduler (#3983,
`dashboard/server/services/auto-merge-scheduler.ts`), which asks it before it
schedules a ready, opted-in PR on the merge-train reconciler tick. When the
gate refuses a GitHub PR whose approval is stale (GitHub still says approved,
but no approval names the current head, because the author pushed after the
review), the scheduler asks the guarded review door once for that head
(PAN-4772, `stale-approval-rereview.ts`; journal entry
`review.stale-approval-rerequested`). Only a door answer that started a review,
or found one running, latches the head; any other answer (a refusal,
`already-passed`, `tests-requeued`) is asked again on the next tick. It asks
nothing while a review is already running. Every completed pass keeps each candidate's skip reason
(`auto-merge-skip-reasons.ts`), served as `notScheduled` on
`GET /api/merge-train/auto-merge/pending` and shown on the Flywheel page's
Pending auto-merges card as "Not scheduled: <reason>". A reason is logged only
when it changes.
PAN-7164: a pass that is still running after 5 minutes is abandoned, and the
operator sees it. The project the pass was reading and every project after it
get a project-wide skip entry ("the auto-merge pass was given up after 300 s
while it read <project>"), which the merge-train board shows as a notice, and
the activity feed gets one row when a streak of abandoned passes starts and one
when a pass completes again.
PAN-5036: the scheduler never schedules nothing silently. When the project's
PR listing read fails (`readOpenRepoPullRequests` answers `null` — PAN-5042:
the scheduler reads the open-only listing, since every candidate is an open
PR), the project gets one skip entry, "PR listing unavailable", with
`scope: 'project'` and the project key as `issueId`; it logs once when it
appears and once when it clears. Every failed PR listing read (open or
closed, any caller) logs `[pr-cache] <repo>: <open|closed> PR listing failed:
<reason>` once per distinct reason per repo, plus a `[pr-cache] <repo>:
<open|closed> PR listing recovered` line once a later read succeeds
(`describePrListingFailure`, `src/lib/overdeck/pr-listing.ts`).
An open `feature/<id>` PR that the cached listing rules out (checks not green, or
conflicting) passes through the free checks (policy, Deft hold, latest row)
and is then skipped with a reason naming the head it judged, for example
"checks pending in the PR listing at 697a05f8". A journaled `review.verdict`
APPROVED drops that repo's cached listing (`invalidatePullRequestListingOnApproval`
in `issue-pr-refresh.ts`), or every GitHub member repo's for a polyrepo project
(PAN-6816), so the next pass reads fresh checks.
Auto-merge eligibility applies the same rule. Nothing is stored; each input is
read when the question is asked. The PR is merge-ready when, in order:

1. it exists, is open, is not a draft, has no changes requested, and is
   **approved on its exact head commit** (#3983, `approvalProvenAtHead` in
   `cloister/approval-at-head.ts`): a trusted `overdeck-verdict: APPROVED`
   marker whose `sha=` is the PR head (`approvedAtHead`), or a trusted
   reviewer's standing GitHub review whose `commit.oid` is the PR head
   (`forgeApprovalAtHead`, read only when no marker already proves it). A
   review counts only from an author the marker rule trusts (below), and each
   author's latest review stands: a later `CHANGES_REQUESTED` or a dismissal
   withdraws that author's approval, and any trusted author's standing
   `CHANGES_REQUESTED` leaves the head unapproved. `reviewDecision` alone
   never counts, and neither does a marker without `sha=` or one naming
   another commit. This holds for every door, the Merge button included. A
   GitLab MR is approved only when `/merge_requests/:iid/approvals` names an
   approver in `approved_by` (what `glab mr approve` records); a `mergeable`
   merge status, or GitLab's own `approved` with zero approvals required, is
   not an approval. GitLab ties no approval to a commit, so a push after the
   approval is caught only by GitLab's own approval-reset setting. If the
   reviews, or the Overdeck identity a review needs, cannot be read, the
   approval is unproven, never judged with fewer trusted authors (PAN-6694);
2. its checks on the head are all green (`none` and `pending` are not green;
   a GitLab pipeline that `skipped` is green, as the board reads it). Project
   registration warns when a GitHub repository has no CI, because its PRs
   would only ever report `none` (PAN-6689);
3. **the CI test job passed on the head** when the project runs
   `verification.tests: ci` (resolved from `projects.yaml` or detected, as
   above, and cached per project until `projects.yaml` or a workflow file
   changes). GitHub only: a GitLab pipeline is judged by its one verdict;
4. **no required UAT failed at the head**;
5. the forge reports it `mergeable`. For GitLab, `mergeable` is read from
   `detailed_merge_status` by `cloister/gitlab-merge-status.ts` (PAN-5825):
   only `mergeable` and legacy `can_be_merged` count as mergeable;
   `not_approved` (GitLab's own approval rules unmet) refuses like any other
   blocker. A blocked or unrecognised status refuses with `GitLab blocks the
   merge (state=<status>)`, and a status GitLab has not computed yet
   (`unchecked`, `checking`, `preparing`, `approvals_syncing`) refuses as not
   yet computed.

A refusal names the first failing condition, e.g. `Cannot merge: browser UAT
failed on PR HEAD <sha>`. `triggerMerge` takes readiness from this gate alone;
the derived issue state refuses only an issue already merged or a merge
already running (#3983). A forge read that fails is itself the refusal, e.g.
`Cannot merge: GitLab MR view failed for !77: …`.

**Bound to the PR it judged (#4066 review).** `triggerMerge` asks the gate for
the branch it lands (`feature/<issue>` for a normal merge, `strike/<issue>` for
a strike), which also reads the head fresh instead of from the 60 s facts
cache, and refuses when the PR it would merge (the merge set's remembered URL
or the one `ensurePRExists` finds) is not the PR the gate passed. An automatic
merge (the executor's, carrying the scheduled head) merges only that head: see
[auto-merge](../configuration/auto-merge.mdx) for the direct and rebase paths.
It never joins the project merge queue; when another merge holds the slot it is
deferred and the executor re-runs every check on its next try.

**A manual merge is pinned too (#4066 review).** The Merge button, merge-next
and the project queue merge the head the gate passed (`mergeHeadPin`, sent as
`gh pr merge --match-head-commit`, the App merge's `sha` or `glab mr merge
--sha`). When the merge lands the PR as it is (a clean PR, or a branch already
up to date with its base), a live head that differs from the gated head is
refused first (`Cannot merge: the PR head moved to …`); click Merge again to
gate the new head. When the merge makes its own head (its rebase, or the
`.planning/` strip), it is pinned to that commit. Either way a push that lands
after that point fails the merge. A strike landing is not pinned.

**The Merge button (#4066 review).** The board's derived `ready` applies the
gate's approval rule, not the forge's `reviewDecision`. Every gate evaluation
records its approval answer per issue and head (`recordApprovalAtHead`); the
auto-merge scheduler evaluates every opted-in candidate each tick, and a
PR-facts read whose trusted marker names the head also counts. The batch loader
reads that answer for the head in the PR listing (`headRefOid`); a miss or an
answer for another head derives `in-review`, never `ready`. A changed answer
re-derives the issue and reaches the board as `issue_state.changed`. No forge
read is added and the frontend does not poll. A PR held for UAT is not gated by
the scheduler. Since PAN-4597 the approval refresher
(`services/approval-at-head-refresh.ts`) asks the gate on the same 60-second
tick for every PR the forge reports approved, green and mergeable. It asks again
before the answer expires, so the button appears within about a minute and stays
until the PR merges, its head moves, or a check goes red. For a polyrepo
project the refresher's listing reads each writable member repo with its own
forge and returns every open PR across them, never the (non-git) wrapper
root (PAN-5789). It asks the one-PR gate at most once per issue per tick, and
judges each issue head at most once per `GATE_ANSWER_REFRESH_AFTER_MS`. Every
polyrepo member row that is due is judged in the same tick, so an issue with
many member PRs keeps an unexpired answer at each head (#6823). A
polyrepo GitHub member row is judged at its own PR URL by
`evaluateMemberPrApprovalAtHead` instead of the one-PR gate, which finds an
issue's PR only through the project's single GitHub repo; approval answers
are kept per PR (PAN-5794), so an issue's member PRs do not evict each
other's answer. A member row with no forge decision (no branch protection)
that is green and mergeable is judged by the PR's own facts, through the
ready set's own cache (`readMemberPrFacts`), and the gate is asked when
a trusted marker or standing review approves the head (#6817). A member that
declares `ci: none` counts as green with no checks (#6830). A GitLab MR's list row carries no `approved`
and no `head_pipeline`, so it can never look approved and green (#5792). A
GitLab MR is a refresh candidate instead when it is open, not a draft, free
of conflicts, and its own facts (`glab mr view` plus approvals, from the
cache the ready set shares) show a named approver, passing checks
(a `ci: none` member passes with no pipeline) and mergeability. The facts
are read only after the cheaper checks pass, and only when the gate's answer
needs refreshing. A polyrepo member MR's answer is recorded from those facts,
not asked of the one-PR gate, which reads only the first member with an open
MR; derived `ready` needs the answer at every open writable member MR's head (#6818). The derived state reads an open
GitLab MR's checks and mergeability from that same facts read
(`readMrWithGlab`, sharing the cache in `gitlab-mr-facts-cache.ts`, which reads
an MR again when its row changes; see
[When an open MR is read again](#when-an-open-mr-is-read-again-pan-6908)),
so the issue no longer shows "Checks running" for a finished pipeline. A
polyrepo issue takes the worst checks across its open member MRs and is
mergeable only when every one is. Its `reviewState` stays the listing's,
because GitLab keeps an approval across a push unless the project resets it.
PAN-6442: the MR view, its approvals and the MR listings are read over GitLab
REST v4 (`src/lib/overdeck/gitlab-http-client.ts`) with the glab login's token.
The request sends `Authorization: Bearer` only over https to the host the token belongs to, and falls back to `glab` when there is no token or host, when the API is not https (a non-https `api_protocol`, a different `api_host`, a proxy or custom TLS settings), and on a 401, where `glab` refreshes the token.
It mirrors glab's own choices and otherwise leaves the call to `glab`: the
config file glab reads, the env tokens glab reads (`GITLAB_TOKEN`,
`GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`), the checkout's only remote (a checkout
with several remotes, or a `GITLAB_API_HOST` override, goes to `glab`), and for
the MR view and approvals the host of the MR's own web URL.
The Merge endpoint
itself always asks the gate. Conditions 3 and
4 still surface as the refusal when the button is clicked. The UAT train's
candidate set (`listReadyIssuesForProject`) keeps the forge's own decision: it
is mostly held issues the scheduler never gates. Promoting a UAT batch lands
each member only when the gate answers ready for it, read fresh on the click
under one 60-second deadline; a polyrepo member must also still be in the
ready set (PAN-5680, see "Promote member check" in docs/MERGE-TRAIN.md).

**Trusted verdict comments.** The repository is public and anyone can comment
on a PR, so a verdict marker counts only when its comment's author is `OWNER`,
`MEMBER` or `COLLABORATOR` (GitHub's `authorAssociation`), or is the identity
Overdeck posts verdicts as: the authenticated `gh` user or the GitHub App bot,
resolved once per process and only when some marker needs it. Every other
author's marker is ignored, whether it approves, requests changes, passes UAT
or fails it.

**Overdeck's identities are matched as accounts, not logins (#4066 review,
R3-2).** The App's bot is `<slug>[bot]`, with the slug read from the App
itself: the `app-slug` file its setup writes to `~/.overdeck/github-app/`,
else `GET /app` under the App's JWT (`resolveAppBotLogin`). Nothing hard-codes
it. On this deployment it is `overdeck-agent[bot]`, and the review agent's
verdicts are that bot's reviews, which GitHub reports as `CONTRIBUTOR`, so
they count only through this identity rule. `gh pr view` reports only a
login, and strips a bot's `[bot]` suffix, so the author's account type is read
from GitHub's GraphQL API by the comment's or review's node id, for the
authors that are not trusted by association. A bot entry matches only an
author typed `Bot` with the App's slug, and the `gh` user only an author typed
`User`, so a User account named after the slug is nobody. An author whose type
cannot be read matches nothing. With the App configured and its slug
unreadable, no bot is trusted and no marker approves; the next read tries
again. This applies to the `overdeck-verdict` review marker as well as the
UAT marker. A marker must stand on its own line (the review marker as the
comment's first line); a quote-reply (`> <!-- … -->`) or a marker inside prose
declares nothing.

**Who may approve by marker** (#4066 review). Agents run with the operator's
`gh` credentials, which GitHub reports as `OWNER`, so any agent can post an
`overdeck-verdict: APPROVED sha=<head>` comment. When the GitHub App covers
the PR's repository, an `APPROVED` review marker therefore counts only when the App's
bot posted it (a `Bot`-typed author with the App's slug, above); a marker
from any other author, the owner included, is skipped as if it were not
there. The review agent's verdict is normally a real review under the App's
token, so this costs the normal path nothing; the one approval it loses is a
verdict that fell back to a marker because the App token failed, which then
needs a fresh review. A `CHANGES_REQUESTED` marker still counts from every
trusted author: it can only hold a merge back. Without the App, or on a
repository it does not cover, any trusted author's `APPROVED` marker counts,
which is trust in the operator's credentials; the server logs that once per
process, and once per uncovered repository (PAN-5153).

**Failed UAT.** The newest trusted UAT marker that applies to the current
head decides. A marker applies when its commit is the head (an abbreviated SHA
matches); a marker posted without a commit (the PR head was unreadable) applies
when it is at least as new as the head commit. A UAT verdict comment posted
before the marker existed carries no marker and reads as no verdict: it
neither blocks nor clears anything. So:

- a failed UAT at the current head blocks the merge;
- a later passing UAT at that head, or at a newer head, restores readiness;
- a push after a failure also lifts the block: the failure was recorded
  against a commit that is no longer the head. That is deliberate. The UAT
  stack is assembled from ready features, so a failure that outlived its
  head would keep a fix from ever reaching UAT again. When UAT is required,
  the untested new head is still held from auto-merge by the UAT hold below.

**Which UAT is "required".** The same three tiers auto-merge eligibility uses
(`issueHoldsForUat` in `cloister/auto-merge-eligibility.ts`): the issue's
`hold-for-uat` label (required) or `auto-merge` label (not required), else
the project's `auto_merge_default` (`hold` requires it), else the global
`flywheel.require_uat_before_merge` (on by default). An `auto-merge` label is
the operator saying UAT is not required for this issue, so a failed verdict
there is advisory and does not block. The tiers are read only when a failed
verdict applies to the head, so the common case costs no tracker read. The
gate reads the labels strictly: if they cannot be read, the failure blocks,
rather than falling back to the project and global tiers as auto-merge's
lenient read does. GitLab MR notes are not read, so a GitLab MR's UAT verdict
does not reach this gate.

**Freshness.** The gate reads PR comments through `fetchIssuePullRequest`,
whose PR-tab cache a PR webhook invalidates at once and which otherwise
expires after 60 seconds, like the pr-facts cache on top of it. A verdict
posted from a CLI process therefore reaches a dashboard server's gate within
about two minutes even with no webhook.

**Which PR merges (PAN-4263).** The branch lookup ranks the head branch's PRs
open (most recently updated) above merged above closed
(`selectPullRequestForHead` in `lib/github-pr-selection.ts`), so an older open
PR wins over a newer closed one. The merge then lands the PR `ensurePRExists`
resolves (open first); a stale stored merge-set `artifact_url` is overwritten
and never merged (`routes/workspaces/merge-artifact.ts`).

**Strike branches.** The merge queue used to turn a queued entry into a
strike landing whenever `origin/strike/<issue>` existed, and skip the gate
for it, so a strike branch could merge without approval or green checks. Only
a normal Merge enqueues, and since PAN-3973 a strike opens its own PR that the
operator merges, so the queue no longer looks for strike branches: every entry
passes the gate above and merges its feature PR. `triggerMerge` still accepts a
strike request (nothing sends one now); it passes the same gate against the
`strike/<issue>` PR, read with that branch probed first so an open feature PR
cannot stand in for it, and refuses when the PR the forge reports is on any
other branch.

### Bare-host checks (PAN-5176)

Four CI jobs in `.github/workflows/ci.yml` run `scripts/bare-host-smoke.sh`, which installs the packed `@overdeck/core` on a host with no `docker`, `tmux`, `systemctl`, `journalctl` or `brew` on `PATH` (see "Bare-host smoke" in `docs/RELEASING.md`). On Linux the smoke decides on `min(idle) - min(baseline)` over 5 windows per side, since 2 of the 5 are structurally elevated by the dashboard's own post-boot probes and a permanent periodic check, leaving 3 genuinely steady samples (PAN-5361); macOS keeps its single-window traced-cost measure. Before it measures the idle dashboard, the smoke waits at most 180 s for the start-up installations to end; `result.json` shows the outcome in its top-level `startInstalls` field, beside `panUp` and `idle` (PAN-8521).

- `bare-host-linux` runs on every PR and every CI-triggering push to `main`.
- `bare-host-macos` runs on every CI-triggering push to `main`, and on a PR that touches `src/dashboard/server/**`, `src/lib/**`, `src/cli/**`, `package.json`, `bun.lock`, the smoke script (`scripts/bare-host-smoke.sh` or `scripts/bare-host-smoke/**`) or `.github/**`. The `integrations` job computes that filter in its first step.
- `bare-host-macos-known-bad` runs only when the smoke script changes. It smokes `@overdeck/core@0.81.0` and passes only if the smoke still fails it for the PAN-5168/5169 reasons.
- `bare-host-linux-spawner-canary` runs only when the smoke script changes (same `smoke` filter). It smokes the packed subject with a steady spawner in the idle dashboard (`--idle-spawner-ms 500`, about +60 PIDs per window) and passes only if the Linux check fails `pid-net` with `idle.attribution.source === "dashboard-tree"` — the positive control proving the min-of-5 measure and its `/proc` attribution still catch a real regression.

None of them has `continue-on-error`. A failing one blocks merge through the merge gate's any-failing-check rule (`cloister/pr-facts.ts` marks the PR failed when a completed check concludes anything other than SUCCESS, NEUTRAL or SKIPPED). A job that its `if:` skips reports SKIPPED, which counts as passing, so the macOS filter never strands a PR. `main` has no GitHub branch protection; this rule is what makes the jobs required.

Each of `bare-host-linux`, `bare-host-macos` and the release workflow's `bare-host-macos` uploads its logs as an artifact. `home/.overdeck/logs/dashboard.log` in it is the log of the server that `pan up` started. `server.log` is the second start: the smoke starts that server itself, a few minutes later, on the same home. For a slow or failed first start, read `dashboard.log`.

### Clean-machine check (PAN-8103)

`clean-machine-linux` runs `scripts/clean-machine-smoke.sh` on every PR and every CI-triggering push to `main`, in two containers without `git`, `jq`, `tmux`, `curl` and `sudo`. The `npx` case starts the packed `@overdeck/core` in `node:22-slim`; the `desktop` case starts the server as the desktop app does in `debian:12-slim`, where no `node` is on `PATH`. Overdeck must get its tools by itself ([MANAGED-TOOLS.md](MANAGED-TOOLS.md)). Then the first conversation is created over HTTP, and its text must reach a fake `claude` that runs the registered `SessionStart` hooks. It blocks merge in the same way as the bare-host checks. Run it locally with a tarball from `npm pack`; it needs Docker.

`api.nuget.org` resolves to `127.0.0.1` in every one of these containers (PAN-7650). `onnxruntime-node` has an install script that downloads CUDA parts from there on Linux x64. While it was a dependency, nobody could install Overdeck when that server did not answer. Both cases install with install scripts; the clean install in `clean-install-check.mjs` uses `--ignore-scripts` and cannot see such a fault. The check also fails when the address is not blocked, because the run then proves nothing, and when the installed `node_modules` has an `onnxruntime-node` folder. In the `npx` case npx does not print why an install script failed, so the check prints the failed scripts from npm's own log.

## Conflict repair (PAN-4384)

An approved PR that turns CONFLICTING with main fails the merge gate on
its last condition (`PR is not mergeable (state=conflicting)`), so no merge
door ever reaches the merge executor's conflict step. The pre-review conflict
gate runs only before review dispatch, and the merge-train reconciler leaves
a conflicting rebase to this patrol (PAN-4801). Before PAN-4384 such a PR sat until someone noticed:
PR #4317 and PR #4322 sat CONFLICTING and APPROVED for about 13 hours.

**The predicate.** `evaluateConflictRepairGate` in `cloister/merge-gate.ts`
calls a PR *merge-ready but conflicting* when the forge reports
`mergeable: false` and every other merge-gate condition holds under the same
policy as `evaluateIssueMergeGate`, except CI: open, not a draft, no change
request, no failed required UAT at the head, and an approval on the forge.
A conflicting PR gets no `pull_request` CI, because GitHub builds no merge ref
for it, so its head can never get a test result (PAN-4451). The predicate
therefore accepts `pending` or `none` checks and a missing or skipped CI test
job, and only red checks disqualify it; a red head stays on the CI-failure
feedback path. On GitLab only `has_conflicts`, `conflict` and `need_rebase`
produce `mergeable: false` (`cloister/gitlab-merge-status.ts`). A status
GitLab has not computed yet (`unchecked`, `checking`, …) or a non-conflict
blocker (`ci_still_running`, `discussions_not_resolved`, …) produces `null`
and never trips this predicate (PAN-5825).

A red head whose failing checks all concluded `CANCELLED`, `TIMED_OUT` or
`STALE` does not disqualify it either (PAN-4917): those checks stopped before
they judged the code, and GitHub reports a job that hit its own
`timeout-minutes` as `CANCELLED`, the same as a run a newer push superseded.
Any other failing conclusion, or a commit status in `FAILURE` or `ERROR`,
still disqualifies it. The per-check list is `PrFacts.checkFailures`
(`cloister/check-failures.ts`, GitHub only), so a red GitLab head still
disqualifies. Before PAN-4917 a timed-out trailer gate left PR #4911 and PR
#4915 approved and CONFLICTING.

The merge gate is unchanged, so the repaired head still needs
green CI and, in `verification.tests: ci` projects, a passed CI test job
before anything merges. Before PAN-4451 the predicate demanded that CI too,
and PR #4440 sat approved and CONFLICTING for about 19 hours. A verdict
marker naming the head proves the approval; otherwise the GitHub reviews are
read directly, because `withForgeApprovalAtHead` skips unmergeable PRs. An
approval of an older head counts too (PAN-4467): when the head moved after the
approving review, the predicate reports `staleApproval`, the repair prompt
says the PR was approved at an older commit, and the journal entry carries
`data.staleApproval: true`. The merge gate still needs an approval at the
repaired head. A PR the forge does not call approved at any head (for example,
an approval dismissed on push) is not repaired. Before PAN-4467 such a PR was
skipped without a trace, and PR #4440 sat CONFLICTING for about 13 hours.
Nothing is stored: the answer comes from `getPrFacts` at the moment it is
asked.

**A merge that failed on a conflict (PAN-8472).** `POST
/api/specialists/done` with a failed merge whose notes name a conflict sends
the repair through the same resolver (`sendMergeConflict`,
`cloister/merge-conflict-feedback.ts`), so a stopped work agent is resumed
for it. It shares the patrol's delivery key and journal entries for the head,
so one conflicting commit gets one message, whichever path sends it. When the
patrol itself finds that the start must wait for memory, it journals the same
`feedback.waiting` entry. While a message waits for a head, the patrol does not
ask GitHub about it: the entry stands until the message was delivered or the
head moved.

**Declined heads are logged.** When the gate declines a candidate whose open
PR the forge calls `mergeable: false`, the patrol logs
`[conflict-repair] <ISSUE>: conflicting head <head8> not repaired: <reason>`
once per issue and head in each dashboard process. A red-head reason names
each failing check with its conclusion, for example "CI checks failing on PR
HEAD <sha>: test (FAILURE)".

**The patrol.** `startConflictRepairPatrol`
(`dashboard/server/services/conflict-repair-patrol.ts`) runs
`tickConflictRepair` (`cloister/conflict-repair.ts`) every 60 seconds in the
dashboard process, where prompt-carrying dispatch and the guarded review
request live. A tick reads forge facts only for workspaces whose journal shows
the last `review.verdict` as `APPROVED` with no `merge.completed` after it, so
it costs about one cached `gh` read per approved open PR per minute. It does
nothing while the Deacon is frozen, on a peer dashboard, or with
`OVERDECK_DISABLE_CONFLICT_REPAIR=1`, and it skips a paused issue. An
overlapping tick is skipped, and one issue's failure never stops the rest.

**One repair per head.** The episode key is the PR head sha (8 characters) at
detection. The first tick that sees a merge-ready but conflicting head with no
repair sends the issue's work agent one repair instruction through
`resolveIssueFeedbackTarget` (wake the live agent, else resume or start one)
and journals `conflict.repair-requested` with `data.head`. The prompt tells the
agent to commit or discard uncommitted work, run `pan sync-main <id>`, resolve
both intents, build and run the gates, commit, push, and run
`pan review request <id>`. It also gives the rules for generated files:

- `scripts/file-size-allowlist.txt`: take main's rows, never raise a cap, and
  shrink a file that is over its cap.
- `.overdeck/context/codebase/*.md`: keep both sides; on a conflicting
  `last-verified` footer, keep one footer with the later date only, never
  issue ids.
- `bun.lock`: take main's version, then run `bun install`.
- The slash-command manifest: run `npm run generate:slash-commands`.
- `.pan/continues` and `.pan/specs`: `pan sync-main` already prefers main.

The count is journal-derived, so a dashboard restart never re-sends a repair.

**Escalation.** If the same head is still merge-ready but conflicting 45
minutes after its repair entry, the patrol raises Needs-you once through
`surfaceIssueFeedbackNeedsYou` and journals `conflict.repair-escalated`
(`data.head`, `data.reason`). It never sends a second repair for that head,
and an escalated head gets no further action. When the work agent cannot be
reached (`resolveIssueFeedbackTarget` returns needs-you, or delivery fails),
the patrol escalates at once with `reason: 'unreachable'` and journals no
repair. A new head starts a new episode.

**The head-bound review request.** GitHub does not dismiss an approval on push
in this repository (`main` has no branch protection), so after the repair's
push `reviewDecision` still says `APPROVED` while the merge gate needs an
approval at the new head. The guarded review request (`requestReviewGuarded`,
behind `POST /api/review/:id/request`, `pan review request`, and `pan done`)
therefore short-circuits an approved PR as `already-passed` or
`tests-requeued` only when the approval is not proven stale. When
`readApprovalStandsAtHead` (`cloister/merge-gate.ts`) proves the approval
does not stand at the current head, the request starts the review pipeline.
An approval that stands, or one that cannot be read, keeps the old behavior.

**A request right after a push (PAN-6527).** GitHub can briefly report the old PR head after a push. When `readApprovalStandsAtHead` reads an open PR, it checks the workspace with `cloister/work-beyond-pr-head.ts`. If `refs/remotes/origin/<source>` has commits the reported head lacks, the approval is stale. The normal circuit breaker and workspace checks still apply. If the PR lookup fails, the workspace check does not run. A workspace behind the PR or missing its head provides no evidence of a newer push.

For `pan review request` and `pan done`, `includeUnpushed` also counts unpushed non-merge commits with changes that `pathsNeedingReview` flags. The scan excludes commits reachable from the target tracking ref when available. If the clone lacks that ref, it scans all non-merge commits between the PR head and the local tip without fetching. Other sources ignore unpushed commits when checking approval. If verification starts for another reason and passes, the pipeline can still push the local branch tip, including those commits.

If the two GitHub reads report different heads, the first head's approval is stale, whether it came from a review or a verdict marker. A push from another clone or remote VM can go undetected while both reads report the old head.

**The review backstop.** After a repair, the agent's own
`pan review request` normally starts re-review. If a repair entry exists for
head H1, the PR is now at a different head that the forge calls mergeable, no
`review.requested` entry follows the repair, and the repair is at least 15
minutes old, the patrol asks the guarded review door once (source
`conflict-repair`). The door journals `review.requested`, which ends the
backstop. The patrol logs the door's answer, and raises Needs-you once per head
when the door refuses for a reason the operator must fix (`circuit-breaker`,
`no-project`, `dirty-workspace`). The guarded request reads the PR by branch
so no cached pre-push head answers for the new one. When the new head is approved, the existing auto-merge scheduler
re-arms the issue under the same policy as before the conflict.

## Blocker wake (PAN-4451)

An agent that parks because other issues or PRs must merge first used to say
so only in a comment, so nothing woke it when they merged. PAN-4437's agent
idled for hours after both of its blockers landed.

**The declaration.** `pan task block <issue> <item> --on <ref>...` sets the
item to `blocked` in the continue file and journals `blocked.declared` with
`data.item` and the canonical `data.blockers`. `--on` takes one or more refs,
and each value may hold comma-separated refs:

- an issue ID of a registered project (`PAN-4307`), stored as is;
- `#N`, a PR in the blocked issue's GitHub repo, stored as `owner/repo#N`;
- `owner/repo#N`;
- a GitHub PR URL, stored as `owner/repo#N`.

The refs are validated before anything is written. An issue of an unknown
project, the blocked issue itself, `#N` for an issue that is not on GitHub, a
GitLab merge request URL, or anything else makes the command exit 1 and write
nothing. Without `--on`, `pan task block` behaves as before and journals
nothing.

**A live declaration.** Per item, only the newest `blocked.declared` counts.
It is live while the continue file still says the item is `blocked` and no
`blocked.woken` entry names its `at` in `data.declaredAt`. So
`pan task unblock`, `reopen`, `cancel` and `done` end a declaration with no
extra write.

**Merged.** An issue ref has merged when `getPrFacts` read by its feature
branch (`feature/<id>`, which bypasses the PR-tab cache) says `merged`. A PR
ref has merged when `gh pr view <n> --repo <repo> --json state` answers
`MERGED`. A read error counts as not merged yet and is logged. A ref seen
merged is remembered in the process and never read again. A blocker that
closes without a merge never wakes the agent.

**The patrol.** `startBlockerWakePatrol`
(`dashboard/server/services/blocker-wake-patrol.ts`) runs `tickBlockerWake`
(`cloister/blocker-wake.ts`) every 120 seconds in the dashboard process. A
tick reads the forge only for an issue whose journal has a live declaration
whose item is still `blocked`, and it reads one ref at a time, stopping at the
first unmerged ref. It does nothing while the Deacon is frozen, on a peer
dashboard, or with `OVERDECK_DISABLE_BLOCKER_WAKE=1`, and it skips a paused
issue and a workspace directory that no longer exists. An overlapping tick is
skipped, and one issue's failure never stops the rest.

**One wake per declaration.** When every blocker of one or more live
declarations of an issue has merged, the patrol sends the issue's work agent
one `BLOCKERS MERGED` message that lists every resolved item, through
`resolveIssueFeedbackTarget` (wake the live agent, else resume or start one),
keyed by the declarations' `at` values. The message tells the agent to run
`pan sync-main <id>`, confirm the code it waited for is present, then
`pan task unblock` each item. Each declaration gets its own `blocked.woken`
entry with `outcome: 'delivered'` and the agent ID.

**Unreachable.** When the agent cannot be reached (`resolveIssueFeedbackTarget`
returns needs-you, or delivery throws or is not accepted), the patrol raises
Needs-you once through `surfaceIssueFeedbackNeedsYou` and journals
`blocked.woken` with `outcome: 'unreachable'`, so the next tick never retries
that declaration. There is no escalation for blockers that never merge.

## Out-of-band merge sweep (PAN-5967)

A merge that does not go through Overdeck's merge door reaches the post-merge
lifecycle through the GitHub `pull_request` webhook. An issue tracked outside
GitHub (a Linear `MIN-` issue, say) has no such trigger: when its member repos
are merged by hand on GitLab, no webhook fires, and boot recovery
(`merged-agent-recovery.ts`) finds no PR to read. The issue then stayed In
Review with its agent running and no `merge.completed` (MIN-1142).

`startOutOfBandMergePatrol`
(`dashboard/server/services/out-of-band-merge-patrol.ts`) runs
`tickOutOfBandMerges` (`cloister/out-of-band-merge-sweep.ts`) every 5 minutes
in the dashboard process, where `postMergeLifecycle` and its single-flight
guards live. A tick checks an issue only when it has an issue workspace, its
tracker is not GitHub, it resolves to a project, and its journal has a
`review.requested` entry and no `merge.completed`. The `review.requested`
condition keeps a recreated workspace of a reopened issue from matching the old
merge. It also skips an issue while a writable GitLab member repo lists an open
MR on the issue's branch (PAN-6908): such an issue is not merged, and the shared
listing says so without a lookup per member. A listing that cannot be read does
not skip it. For each candidate, one at a time, it asks `verifyMergedBeforeLifecycle`.
On a merged verdict it runs `postMergeLifecycle`, which checks again, journals
`merge.completed`, frees the agents and moves the tracker issue. An issue handed
to the lifecycle is not checked again in that process. Nothing is stored, and
an unmerged answer is asked again next tick. The patrol does nothing while the
Deacon is frozen or on a peer dashboard, skips an overlapping tick, and one
issue's failure never stops the rest.

## Review Convergence Gate (PAN-3151)

A review loop does not converge when a blocker comes back that its author was
told about before (PAN-7298). `judgeReviewRound`
(`src/lib/cloister/review-rounds.ts`) reads the blockers of the newest round from
its report in `.pan/review/<runId>/` and compares them with those the pipeline
journal says the author got: each `feedback.delivered` of a review lists its
`blockers`.

- **The same blocker** has the same category and names the same file; line
  numbers do not count, because a fix moves them. A blocker that names no file
  is compared by its heading.
- **A round whose verdict reached nobody** has no `feedback.delivered`, so it
  does not count.
- **Only the rounds after the last approval** count, because blockers found
  after one come from new code, such as a conflict repair (PAN-4993).
- **Different blockers are progress**, whatever their number. "Prior blocker:
  fixed" is a note, not a blocker.

What happens when a loop does not converge:

1. **The verdict goes to the author's conversation or the work agent, as
   always.** The message and the feedback file say that the same blocker came
   back, and that whoever disagrees with the reviewer should say why in a comment
   on the pull request (on GitLab, where replies are not read, that they should
   ask the operator). The next reviewer gets that reply in its context
   (`author-replies.ts`). Because anyone can comment on a public repository, code
   picks the comments: only those written since the verdict by the account that
   opened the pull request (not from a fork) or by Overdeck's own identities,
   matched by login and account type. They are quoted in the untrusted-text
   envelope, and a reply never settles a blocker: the reviewer checks the code.
   The reviewer cannot read the other comments with `gh` either: its shim refuses
   and names `pan review discussion` (PAN-7309, [AGENT-ISOLATION.md](AGENT-ISOLATION.md)).
   A second review of the same commit has the run id of the first one,
   so its verdict gets a delivery key of its own (`reviewRunFeedbackKey`).
2. **The Flywheel gets one line** for the newest verdict, from the deacon's undelivered
   feedback routine (`repeated-blocker-notice.ts`). It reads `repeatedBlockers`
   in the journal entry of the delivery.
3. **Overdeck starts no further round by itself.** The review door refuses a
   request from the PR webhook, deacon-lite, conflict repair, the merge train or
   the stale-approval check (`automatic-review-hold.ts`, HTTP 409
   `not-converging`). `pan review request` and `pan done` start a round, and so
   do unpause, the operator's push and a review started from the dashboard
   (`POST /api/review/:issueId/trigger`); from then on automatic requests work
   again. Restarting a reviewer goes around this door and does not end the hold.

This mechanical gate is separate from reviewer judgment: `roles/review.md`
requires checking prior fixes first and explaining newly discovered
blockers. It never suppresses a confirmed blocker solely because a previous
round missed it.

## The override door is the operator's (#3853)

`pan admin specialists done review` is both the review agent's verdict and
the operator's override, so the command checks who is calling. The caller is
read from `OVERDECK_AGENT_ID`, which every managed pane carries on Herdr and
tmux alike (`cloister/verdict-caller.ts`): no id is an operator shell, a
`conv-*` id is an operator conversation, and anything else is an agent
session. An operator may record any review verdict. An agent session may
record one only as the issue's own review session (`agent-<issue>-review` or
its convoy), an approval included.

An agent holds the operator's shell and can unset or fake its own
`OVERDECK_AGENT_ID` (#4066 review), so two more signals come first: the
nearest ancestor process started with a non-`conv-` `OVERDECK_AGENT_ID` (read
from `/proc/<pid>/environ`, which the agent cannot rewrite) names the caller,
whatever its own environment says; and a process with `OVERDECK_ISSUE_ID` or
`OVERDECK_SESSION_TYPE` but no agent id is a managed pane, never the operator.

**Residual risk.** The approval marker is a cooperative control while agents
run with the operator's `gh` credentials, which GitHub reports as `OWNER`. An
agent that daemonizes out of its harness's process tree and scrubs all three
variables is read as the operator, and any agent can post an
`overdeck-verdict: APPROVED sha=<head>` comment with `gh pr comment` without
going through this command at all. With the GitHub App configured, that
comment approves nothing (only the App bot's approval markers count, above),
and what remains is an agent minting an installation token from the App's
private key on disk; without the App, the marker trust rule cannot tell that
comment from the review agent's. The ancestry read fails the other way too: a
long-lived process started from an agent pane (a tmux or Herdr server, a
dashboard) passes that agent's id to everything beneath it, so an operator
conversation under it is read as that agent and its override is refused.

That review session's `blocked`/`failed` verdict is refused only when it is
proven that the exact head commit carries an approval: with no new commit
there is nothing new to review. Proof is a commit sha, never a date. It is
either a GitHub review whose `commit.oid` is the PR's `headRefOid`, or a
trusted `overdeck-verdict: APPROVED` marker whose `sha=` names the head. A
marker's `sha=` is the commit the review run reviewed, taken from its run id
(`agent-<issue>-review-<head8>`, or the review parent's current run when
`--run-id` is absent), and it is written only when the PR head is still that
commit. A head that moved during the review gets a marker without `sha=`, so a
later cycle can block the new head. A forge review posted with `gh pr review`
still attaches to the head at submit time (follow-up: post it through the
reviews API with `commit_id`). The
reviews are read by `forgeApprovalAtHead` in `pr-facts`, only on this path
and in the merge gate (#3983), so the shared PR read stays small.
Anything short of proof lets the verdict through: a GitLab MR (GitLab ties no
approval to a sha, and `mergeable` is not an approval), an approval of an
older commit, an empty review list, a marker without `sha=`, or a failed
read. Turning a real blocker into a pass is the worse failure.

A run the operator asked for may always block. The dashboard's Request review
and Re-run review (`/api/review/:id/trigger`, including the Full/Quick/None
choice), a forced re-review of an approved PR, and the dashboard's review
restart mark the review parent's state `reviewOperatorRequested`. `pan review
restart` sends its caller kind; run from an agent pane (the flywheel, stall
recovery) it grants nothing. Every dispatch rewrites that flag, so an automatic
re-review (the PAN-3836 redundant cycle, `pan done`'s request) runs without it
and is still refused. A refused verdict posts nothing and delivers no rework.
It is journaled as `review.verdict-refused` (with the reason, caller, run id
and notes) and raised as a warning in the activity feed. The agent is told to
record no verdict, post its findings as a plain PR comment for the operator,
and exit.

## Contract gates in `pan done` (PAN-6299)

A repository can have `scripts/contract-gates.json` at its root: a table of
repo-wide contract checks that only fail when a change touches a shared
surface (the telemetry contract, frontend components, the CLI command
registry, the HTTP route lists, the dashboard route guards, the
message-delivery call sites, the hook bundles' own inputs, the Playwright CI
spec markers), so nothing catches them before CI. A repository without the file
has no contract gates. Format:

```json
{
  "gates": [
    {
      "id": "telemetry-docs",
      "description": "docs/TELEMETRY.md matches the telemetry contract",
      "paths": ["packages/contracts/src/telemetry.ts", "docs/TELEMETRY.md"],
      "command": "npx vitest run tests/unit/telemetry-docs.test.ts",
      "hint": "What to change when the check fails."
    }
  ]
}
```

Every field is required and a non-empty string (`paths` a non-empty array of
non-empty strings); `id` matches `^[a-z0-9][a-z0-9-]*$` and is unique. `paths`
are glob patterns compiled with `compileGlob` (`src/lib/xbrief/dag.ts`): `*`
matches inside one path segment, `**` across segments, `?` one character, and
a pattern ending in `/**` also matches the directory itself. Braces are not
expanded — list `.ts` and `.tsx` separately, or use `dir/**`.

`pan done` works in this order (PAN-7390):

1. It fetches each repository's target branch and tries the merge with
   `git merge-tree` in a private tree (`probeTargetConflicts`). A conflict outside
   `.pan/` and `.planning/` stops it: it names every such file, no check runs and
   the workspace is unchanged.
2. It runs the cheap checks: open plan items, uncommitted changes and the test
   requirement (`runPreflightChecks`).
3. It commits the pending plan files and merges the target into the branch in the
   workspace (`updateBranches`).
4. It runs the contract checks on that tree (`runContractGateCheck`,
   `src/lib/work/contract-gates.ts`). When the merge changed a lockfile, it
   installs the dependencies first; a failed install only warns.
5. It pushes exactly the commit it checked (`pushBranches`), then opens the pull
   request. It refuses a commit made in the workspace meanwhile.

The target can move while the checks run. `pan done` does not merge it in again,
because that would void them; the review's conflict gate handles a conflict that
appears then. `--force` skips steps 1, 2 and 4. For an operator-push issue, only
the cheap checks and the contract checks run, on the tree as committed.

Only the rows whose paths the branch's changed files match run
(`git diff --name-only --no-renames origin/<targetBranch>...HEAD` per repo
root). A matching refusal means no PR is opened and no review is requested,
so no verification attempt is spent.

Every row result other than a pass refuses `pan done`: a non-zero exit, a
timeout, a failed admission, or a command that cannot start. Only an
unresolvable diff base (no `origin/<targetBranch>` ref) warns and skips that
repo root. Rows run through the same gate runner as every other local gate
(`runQualityGates`, `src/lib/cloister/validation.ts`) and its admission
queue, so `pan done` may wait for a free slot — the `[quality-gate] …`
progress lines show it waiting rather than hanging — with the usual 20-minute
execution timeout per row. Because a row can wait on that queue, a `pan done`
run as a self job (the MCP `done` tool or a forwarded verb) gets the 24-hour
long-running job timeout instead of the ordinary 15 minutes.

A row that already passed is not run again (PAN-7390). `pan done` prints
`Already passed for this tree, not run again: <id> (<time>)`. The record is
`.overdeck/passed-checks.json` in the repository root
(`src/lib/work/passed-checks.ts`): the tree of `HEAD`, its merge base with the
target, and the time each command passed. `pan done` writes it for every green row,
also when another row failed, and `npm run test:related` writes it for its own green
run. A record counts only for the same command, tree and merge base, and only while
the work tree has no uncommitted or untracked file. A commit or an edit made during a
run voids it. In every other case, and when the file cannot be read, the row runs.
The record is advisory: an agent can write it, so the verification gate and CI never
read it.

After a refusal the branch in the workspace already contains the target, and
nothing was pushed. The agent commits the fix and runs `pan done` again;
`pan task push` works too, because the update is a merge.

The overdeck repo's fourteen current rows:

| id | trigger paths | command | fix |
| --- | --- | --- | --- |
| `telemetry-docs` | `packages/contracts/src/telemetry.ts`, `docs/TELEMETRY.md`, `docs.json`, `configuration/telemetry.mdx`, `reference/posthog-agents.mdx`, `tests/unit/telemetry-docs.test.ts`, `scripts/generate-telemetry-docs.ts` | `npx vitest run tests/unit/telemetry-docs.test.ts` | Run `npx tsx scripts/generate-telemetry-docs.ts`, which rewrites the allowed values in `docs/TELEMETRY.md` from `packages/contracts/src/telemetry.ts`. A new or changed event also needs its row in the event table of `docs/TELEMETRY.md`, by hand. Then commit. |
| `github-app-docs` | `src/lib/github-app-requirements.ts`, `configuration/github-app.mdx`, `tests/unit/docs/github-app-docs.test.ts` | `npx vitest run tests/unit/docs/github-app-docs.test.ts` | Change the same row in `src/lib/github-app-requirements.ts` and in the tables of `configuration/github-app.mdx`, then commit. |
| `react-compiler-coverage` | `src/dashboard/frontend/src/**`, `src/dashboard/frontend/reactCompiler.ts`, `src/dashboard/frontend/scripts/reactCompilerCoverage.ts`, `scripts/react-compiler-skip-baseline.txt` | `npx tsx src/dashboard/frontend/scripts/reactCompilerCoverage.ts --check` | A new or raised skip: change the component so the React Compiler compiles it; the baseline never grows. A stale row: run `npx tsx src/dashboard/frontend/scripts/reactCompilerCoverage.ts --update` and commit the baseline file. |
| `slash-command-manifest` | `src/cli/**`, `scripts/slash-commands-curation.json`, `scripts/generate-slash-commands.mjs`, `packages/contracts/src/composer-commands.generated.ts` | `bash scripts/lint-slash-commands.sh --from-source` | Run `node scripts/generate-slash-commands.mjs --from-source` and commit `packages/contracts/src/composer-commands.generated.ts`. |
| `http-route-lists` | `src/dashboard/server/routes/*.ts` and `routes/<dir>/*.ts` for each of `agents`, `misc`, `resources`, `specialists`, `workspaces` (every route source file the no-loss scanner reads; never `__tests__/`), `src/dashboard/server/route-scopes.ts`, `packages/contracts/src/rpc.ts`, `packages/contracts/src/telemetry.ts`, `tests/unit/lib/overdeck/no-loss-matrix.ts`, and the three test files | `npx vitest run src/dashboard/server/__tests__/route-scopes.test.ts tests/unit/lib/overdeck/no-loss-matrix.test.ts tests/unit/contracts/telemetry-client-route.test.ts` | A new route in any route source file, nested modules included, or `pan.*` RPC method needs a `NO_LOSS_MATRIX` row in `tests/unit/lib/overdeck/no-loss-matrix.ts`. A new `ROUTE_SCOPES` row also needs its path in `TELEMETRY_CLIENT_ROUTES`, and a new `/api/<area>` its area in `TELEMETRY_CLIENT_ROUTE_AREAS` (both in `packages/contracts/src/telemetry.ts`), then run `npx tsx scripts/generate-telemetry-docs.ts`. (PAN-6343, PAN-6344) |
| `delivery-no-loss-audit` | `src/lib/**`, `src/cli/**`, `src/dashboard/server/**`, `tests/unit/lib/agents/delivery-no-loss-audit.test.ts` | `npx vitest run tests/unit/lib/agents/delivery-no-loss-audit.test.ts` | A new or changed `messageAgent(` / `deliverAgentMessage(` / `resumeAgent(` call site needs its own line in `KNOWN_CALL_SITES` in `tests/unit/lib/agents/delivery-no-loss-audit.test.ts`, with a comment explaining the delivery or resume path. (PAN-3846 W7) A line that hands text to a conversation or starts an agent needs a row in `DOORS` in the same file, with the word for who can reach it: `owner`, `system`, `gated`, `not-held` or `open: <issue>`. (PAN-7892) |
| `hook-bundles` | `sync-sources/hooks/*.ts`, `scripts/check-hook-bundles.mjs`, `package.json`, `bun.lock` | `bun install --frozen-lockfile && node scripts/check-hook-bundles.mjs` (with `$HOME/.bun/bin` prepended to `PATH`) | A hook bundle keeps a package import: bundle or alias it in `sync-sources/hooks/tsdown.config.ts`, then commit. The bundles are build output in `dist/hooks/`; never commit them, and `git rm` any `sync-sources/hooks/*.js` or `*.d.ts` a merge brought back. If the install fails, `package.json` and `bun.lock` disagree: run `bun install` and commit `bun.lock`. (PAN-6419, PAN-6079) |
| `cli-help-stubs` | `src/cli/**`, `scripts/generate-cli-help-stubs.ts` | `npx tsx scripts/generate-cli-help-stubs.ts --check` | Run `npx tsx scripts/generate-cli-help-stubs.ts` and commit `src/cli/command-group-help-stubs.generated.ts`. Root help (`pan --help`, `pan -h`, `pan help`) renders from that file without importing any command group. (PAN-6443) |
| `playwright-ci-specs` | `src/dashboard/frontend/tests/**`, `src/dashboard/frontend/scripts/run-playwright-ci.mjs`, `src/dashboard/frontend/package.json`, `tests/unit/scripts/run-playwright-ci.test.ts` | `npx vitest run tests/unit/scripts/run-playwright-ci.test.ts` | Fix the malformed marker the test names. A spec CI must not run gets `// playwright-ci: exclude <reason>` as its first line; a spec CI should run carries no marker. (PAN-6567) |
| `dashboard-route-guards` | `src/dashboard/server/routes/**` (nested modules too), `src/dashboard/server/server.ts`, `src/dashboard/server/ws-*.ts`, `route-scopes.ts`, `route-auth-policy.ts`, `remote-request-gate.ts`, `public-mcp-funnel.ts`, `linked-conversation-proxy.ts`, `isolated-agent-fence.ts`, `link-fence.ts`, `channel-listener.ts`, `relay-ingress-guard.ts` (all in `src/dashboard/server/`), `src/lib/access-tokens.ts`, and the three test files plus `__tests__/gate-target-variants.ts` | `npx vitest run src/dashboard/server/__tests__/isolated-agent-fence.test.ts src/dashboard/server/__tests__/link-fence.test.ts src/dashboard/server/__tests__/route-auth-policy.test.ts` | A new non-GET `ROUTE_SCOPES` row with scope `operate` or `tell` needs a class in `ISOLATED_ROUTE_CLASS` (`isolated-agent-fence.test.ts`) that `isolatedAgentFence` agrees with; a GET an isolated agent may read must be allowed by the fence and listed in `EXPECT_EXACT`. A new non-GET row a machine token reaches needs a class in `LINK_AGENT_ROUTE_CLASS` (`link-fence.test.ts`) that `linkActorFence` agrees with. A route outside `/api` and `/events` needs an `UNGATED_ROUTE_POLICIES` entry and a new raw listener a `RAW_NODE_HANDLERS` entry (`route-auth-policy.ts`). A renamed or removed route needs its old entry removed from the same lists. (PAN-6341) |
| `workflow-installs` | `.github/**`, `.bun-version`, `tests/unit/scripts/workflow-installs.test.ts`, `tests/unit/scripts/workflow-downloads.test.ts` | `npx vitest run tests/unit/scripts/workflow-installs.test.ts tests/unit/scripts/workflow-downloads.test.ts` | Install through `node scripts/ci/install-deps.mjs bun` (or `npm`), which retries a transient registry failure. Take ripgrep and Chromium from the actions in `.github/actions/`; write an action like them for another tool, or add a row with its reason to `EXCEPTIONS` in `workflow-downloads.test.ts` ([BUILD.md](BUILD.md), "Downloads and checkouts in CI"). Then commit. (PAN-7089, PAN-7556) |
| `legal-pages` | `docs/legal/**`, `services/account/migrations/**`, the files of the hosted services that hold a stored table or a time limit (the list is in `scripts/contract-gates.json`) | `npx vitest run tests/unit/docs/legal-pages.test.ts` | Update `docs/legal/privacy.md` and its rows in `docs/legal/EVIDENCE.md`, which says how the changed text gets onto overdeck.ai (the operator approves it first), then commit. |
| `cli-pages` | `packages/contracts/src/composer-commands.generated.ts`, `cli/**`, `tests/unit/docs/cli-pages.test.ts` | `npx vitest run tests/unit/docs/cli-pages.test.ts` | Write the command on its `cli/*.mdx` page (a top-level command) or on any page (a second-level command), then commit. When the failure says to remove a command from `KNOWN_GAPS`, remove it from the list in the test. |
| `related-tests` | `src/**`, `packages/**`, `tests/**`, `scripts/**`, `sync-sources/**`, `services/**`, `evals/**`, `integrations/**`, `apps/**`, `vitest.config.ts` | `npm run test:related` | Fix the red tests named in the output, or the code they check, then commit and run `pan done` again. `npm run test:related -- --list` shows the selection. A test that is red on `main` too: run `pan sync-main <ID>` and `pan done` again, and use `pan ask` if it stays red. (PAN-7337) |

`related-tests` matches nearly every path, because it finds a red unit test
before CI does: it runs the changed test files and the tests nearest to the
changed files, at most 100 per suite ([TESTING.md](TESTING.md), "Related tests").
It is the last row, so the short checks run first, and it can take a few minutes.
It is not `vitest related`, whose full set was a third of the root suite on the
mean merged change and two thirds at p90, the run PAN-3965 moved to CI. The
limit is 100 files because, of 33 recent red CI runs, the nearest 100 per suite
would have selected a red file in 19, the nearest 50 in 15, and the nearest 300
in only 21 while adding about 2 minutes to most issues (PAN-7337).

`hook-bundles` matches only the hooks' own inputs (PAN-6079). The bundles are
build output in `dist/hooks/` (see "Hook bundles are build output" in
[BUILD.md](BUILD.md)), so a `src/lib` or contracts change can no longer leave a
committed bundle stale; `npm run lint:changed` and CI's `lint` job still run
the build-and-scan check on every branch. The row first runs
`bun install --frozen-lockfile`, because the check builds with the installed
packages, then builds the three hooks into a temp directory and fails on a
build failure, a package import left in a bundle, or a bundle git still tracks.

`dashboard-route-guards` watches everything under `routes/**`, tests
included, because `route-auth-policy.test.ts` builds every route
`makeRoutesLayer` registers. `http-route-lists` watches only the route
source files the no-loss scanner reads: `routes/*.ts` plus one
`routes/<dir>/*.ts` pattern per subdirectory, never `__tests__/`. Gate
globs have no negation, so a new subdirectory of `routes/` needs its own
pattern; `tests/unit/contract-gates-table.test.ts` fails until it has one
(PAN-6344). The two fence tests iterate `ROUTE_SCOPES`, so a route with no
`ROUTE_SCOPES` row needs `admin` and no fence class. `route-scopes.test.ts`
runs only under `http-route-lists`. (PAN-6341)

To add a contract gate: add a row to `scripts/contract-gates.json`, and add a
case to `tests/unit/contract-gates-table.test.ts`.

## Plan-freshness preflight (PAN-3917, PAN-4212)

Right before `pan start` spawns a work agent, it reads the workspace xBRIEF
plan and checks every non-glob `metadata.files_scope` path across the plan's
items. A work agent spawned against paths the codebase moved on since
planning — a file renamed, moved, or deleted — spins on paths that no longer
exist, so this preflight refuses the spawn instead: `The plan for <ID>
references files that no longer exist`.

A missing path is refused only when a commit on the workspace `HEAD` deleted
it *after* `plan.created`. A path that never existed on `HEAD`, or that `HEAD`
deleted *before* the plan was written, is a file the plan intends to create or
deliberately restore, and passes the check.

History comes from `HEAD` only, never `--all`. The `--all` form walks the
`refs/pan/turn/*` checkpoint refs Overdeck writes every turn — tens of
thousands of them on a long-lived repo — so any file a session ever drafted
would count as "tracked," flagging every real creation as drift.

`--skip-freshness` bypasses the check entirely and spawns anyway; the fix for
a genuine refusal is `pan plan <ID>` to re-plan against the current tree. On
the dashboard's auto-start path the refusal is not surfaced in the UI — it
lands only in `spawn.log`.

## Agent Auto-Resume Gates

Auto-resume is intentionally suppressible:

- **Boot no-resume:** `OVERDECK_NO_RESUME=1`, `pan dev --no-resume`, or
  `pan up --no-resume` marks a human-driven boot. For that dashboard boot
  only, the deacon-lite routine `resumeCrashedWorkAgents` (PAN-5354, see
  "Deacon-lite: fifteen routines") resumes no crashed work agent,
  `watchFlywheelLoop` (PAN-5667) does not resume the Flywheel after a host
  reboot, and no autonomous backlog sequencer pass runs. Nothing else
  auto-resumes a stopped agent: the orphan recovery and stopped-agent auto-resume this flag used to
  disable were deleted in PAN-3917. The usage-limit resume below does not
  restart anything: its sessions are alive and blocked at a menu, not
  stopped, so this flag does not suppress it.
- **Manual pause:** `pan pause <id> [--reason <text>]` persists `paused`
  fields in `~/.overdeck/agents/<agent-id>/state.json` and stops the agent
  if it is running. `pan unpause <id>` clears the gate without spawning.
  `pan start <id>` refuses paused agents unless `--force` is passed.
  **Issue pause (PAN-3911).** An operator pause (`pan pause`, the dashboard
  Pause button) stamps `pausedBy: 'operator'`. An operator pause of the
  issue's work agent `agent-<issue>` pauses the issue. Pausing a swarm slot
  pauses only that slot. Machine pauses do not count: the memory governor's
  shed, post-merge close-out, escalations and the Fly migration all leave
  `pausedBy` unset, and neither does a scheduler yield. An operator pause
  also clears the yield flags, so the scheduler cannot resume the agent.
  `isOperatorPause` is the one test for "operator pause": `getIssuePause`
  and the feedback ladder both read it, so a machine reason written over an
  operator pause does not let feedback delivery lift it.
  The issue pause:
  - Stops the issue's running test agent and, only while a review is in
    flight (the journal's last entry is `review.requested`,
    `review.dispatched` or `review.redispatched`: no verdict yet), its review
    convoy (lanes first, the synthesis parent last). Reviewers that already
    posted their verdict stay warm at their prompt and are left alone, so
    unpause never re-reviews a head that was already reviewed. "Running" is
    `isAlive`'s answer. An
    agent whose liveness is indeterminate is left alone and reported. On
    Herdr, a second pass (`closeIssuePanes`) closes review/test panes that no
    agent row lists. A close that fails is reported by `pan pause` (exit 1)
    and in the dashboard response (`warnings`), never as a stop.
  - Stops them with cause `'system'`. `'operator'` would set `stoppedByUser`
    on each one, and `messageAgent` answers that gate by saving mail for
    the next resume. The hold is the issue gate (`getIssuePause`) instead.
    `messageAgent` reads it and queues, rather than resumes, a message to a
    reviewer the pause stopped (listed in `pauseStoppedAgents`) while the
    issue is paused. Other roles, other reviewers, and an issue whose pause
    state cannot be read are not held.
  - Records the stopped ids next to the pause (`pauseStoppedAgents`) and,
    when reviewers were stopped, journals `review.halted`.
  - `pan unpause` (and the dashboard Unpause) clears `stoppedByUser` on those
    rows. It then re-requests the review through the guarded review request
    (`requestReviewGuarded`, the logic of `POST /api/review/:id/request`:
    merged check, approved-head check (a stale approval is re-reviewed,
    PAN-4384), re-request breaker; source
    `pan-unpause`), before the work agent resumes. That dispatches a fresh
    synthesis parent and convoy for the current head. A merged issue or an
    approved head is reported as "no review re-requested", not as a request.
    When only the test agent was stopped, unpause re-dispatches the test role
    instead. A request that fails is printed with `pan review request <id>`
    as the fix, and the dashboard shows it (and the pause `warnings`) in a
    toast.
  - A `review.halted` tail on an issue that is no longer paused is a review
    owed. Stalled-review recovery re-requests it (see below), which covers an
    unpause whose re-request failed, an unpause while the dashboard was down,
    `pan start --force`, and dashboard Start with `clearGates`.
- **Troubled gate (PAN-4211):** `applyAgentFailure` sets `troubled` (plus
  `troubledAt` and the failure-tracking fields) after three consecutive
  resume/start failures within ten minutes. It blocks `pan start`, `pan
  resume`, dashboard Start and MERGE until cleared. `pan untroubled <id>`
  clears the flag and the failure counters without spawning. `pan start
  <id> --force` (and dashboard Start with `clearGates`) clears it and starts
  in one step. Both doors record an `untroubled` operator intervention.
- **Start gate liveness (PAN-6320):** the start door
  (`getWorkAgentLifecycleState` in `src/lib/work-agent-lifecycle.ts`, which
  `POST /api/agents` and `pan start` read as `canStartFresh`) refuses a fresh
  start over a live pane. It reads the liveness oracle through
  `isLiveOnRecordEvidence` (`src/lib/agents/liveness.ts`): an alive verdict is
  live and a confirmed death is not. An indeterminate probe counts as live
  only when the agent's own record says `starting` or `running`; with no
  record, or a stopped one, no agent exists to be live, so the start goes
  ahead. complete-planning's "work agent already running" check and the
  planning status route (PAN-6316) read the probe the same way. Three
  operator-triggered guards read the same `hasLiveTmuxSession` field and so
  follow the rule too: the restart-fresh route and the reset-session route
  (`routes/agents/lifecycle-restart.ts`) and `pan reset-session`
  (`cli/commands/reset-session.ts`). The machinery's own kill, reap and GC
  paths keep `!isConfirmedDead(...)`, because there an unsure probe must not
  destroy anything. A refusal for a live pane names the pane in its reason
  (`recommendedAction: 'none'`).
  The planning auto-start reads the start gate's 409 (the one that carries
  `lifecycle`) through `classifyStartGateRefusal`
  (`src/lib/cloister/work-agent-start.ts`):
  - **Record says `starting` or `running` and the pane is live:** someone
    started the work agent first. complete-planning reports `already-running` and journals
    `handoff.abandoned` with `outcome: 'stood-down'`, with no
    `planning.failed`, so the board shows no stall next to the live agent.
    deacon-lite's retry classifies the same 409 as `already-running` and
    stands down too.
  - **A live pane with no running record:** complete-planning journals a
    `handoff.deferred` with `reason: 'start-blocked'`, and deacon-lite retries
    it on the deferred hand-off backoff (2, 4, 8, 16, then every 20 minutes,
    for up to 2 hours) after the finalize response is sent. A give-up is
    `handoff.abandoned` with `outcome: 'gave-up'` plus `planning.failed`, which
    the dashboard shows as "Work agent not started" and the Flywheel raises
    as `work-not-started` attention. For this reason only, deacon-lite does
    not treat `agent-<issue>` in the backend inventory as a running work
    agent, because that pane is what it waits out. It stands down only when
    the record also says `starting` or `running`, or on its usual checks
    (paused, started or stopped after the deferral, planning restarted).
  - **Anything else:** a plain failure (`skipReason: 'start-blocked'`,
    `outcome: 'failed'`, `planning.failed`), because waiting does not clear
    it. This covers a saved resumable session and a crash (the record says
    `running` but the pane is dead), which must never read as a stand-down.
- **Operator-stop gate:** `stoppedByUser` blocks autonomous re-drive when no
  completed handoff exists and emits one durable needs-you trip. Only an
  operator-initiated stop sets the flag (PAN-3324) — `pan kill`, `pan
  pause`, and the dashboard stop/pause actions pass it explicitly; every
  machinery-initiated stop (memory shedding, health force-kills, close-out)
  leaves it unset so autonomous recovery stays eligible. Recording an OOM
  kill as an operator stop is what once turned a transient resource event
  into a permanent stall.
- **Memory gate (PAN-2500, scaled defaults PAN-4267):** the hysteresis
  resource governor (`assessMemoryPressure` in `cloister/memory-governor.ts`)
  runs in the deacon child and its verdict only feeds the memory-pressure
  patrol (`memory-pressure-patrol.ts`), which reports the band to the
  activity feed. Its OOM canary reads kernel OOM kills from `journalctl -k`
  on Linux only; on macOS, which has no kernel journal, it never runs, and
  on Linux a `journalctl` failure logs one line and turns the canary off
  (PAN-5170). Nothing else acts on it: `preemption.ts:resumeYieldedAgents`
  (which would defer on a held verdict) and `shed()` (stack-stop /
  idle-agent-pause reclaim) have no production caller. The governor never
  gates conversations, `pan start`, or dashboard Start. Below the SOFT
  reserve the governor reports `holding`; below HARD it reports `shedding`;
  neither re-admits until memory clears RECOVERY. Reserve defaults are a share of
  RAM with an absolute floor and a cap (hard &le; 10%, soft &le; 20%,
  watch &le; 25%, recovery &le; 35% of total RAM; see
  `src/lib/config-yaml/governor-reserves.ts`), so a small host (an 8-16 GB
  Mac) gets workable reserves instead of a recovery reserve at or above its
  total RAM; hosts at or above 40 GB keep the pre-PAN-4267 values. A Mac
  under 40 GB uses 5, 10, 15 and 20% instead (PAN-7076). It does
  **not** gate every dispatch path: no spawn path reads
  `getCachedMemoryVerdict`. POST `/api/agents` — the operator's start, the
  planning auto-handoff and its deferred retry — sees memory only through
  `evaluateSpawnGuardrails` (`routes/agents/shared.ts`), which classifies
  free RAM against the `memoryWarnGb`/`memoryBlockGb` thresholds with no
  hysteresis; these defaults are also scaled, `min(4, RAM/8)` GB warn and
  `min(2, RAM/16)` GB block. This is separate from `--no-resume`, which
  suppresses resume outright regardless of memory.
- **Shedding is reported and recorded (PAN-7055):** the `shedding` level stops
  nothing, because `shed()` has no caller. On entry the patrol does this, in
  order: (1) it writes two deacon log lines, `shedding-level (…)` and `shed
  nothing (…)`, and repeats the second once a minute while the level lasts;
  (2) it starts the durable record; (3) after the kernel journal read it waits
  at most 5 s for the runtime census and emits the feed row, which opens with the available memory and says
  that Overdeck stopped nothing. Only the first shedding row of an episode has
  `desktop: true`. An episode ends when the governor releases its hold, and a
  Deacon restart also starts a new one. The dashboard skips a desktop
  notification only for an id that already asked for one, so a row that was
  `holding` when the page loaded still notifies when it becomes critical. If
  `shed()` ever gets a caller, it logs one `memory-shed:` line for each stack or
  agent it stops, with the reason and the memory before, or one line for nothing.
  **The record** (`cloister/memory-pressure-record.ts`) is
  `~/.overdeck/metrics/memory-pressure.jsonl` (mode 0600): one JSON line per
  entry with `at`, `availableBytes`, `totalBytes`, `swapFreeBytes`,
  `swapTotalBytes`, `trigger` and `groups`, the 10 largest process groups by
  resident memory. A group has `pgid`, up to 3 process `names`, `processes`,
  `rssBytes` and `owner` (an agent or conversation id). It never holds
  command-line arguments. The reading is appended and fsynced at once with
  `groups: null`; the line with the groups follows under the same `at`, and the
  last line wins. The file keeps 20 entries, and one episode adds at most one
  every 5 minutes. The process table is the shared single-flight census, whose
  `ps` is killed after 10 s; if it fails, one `ps` without command lines runs
  after it. A failed record is one log line and never stops the patrol.
- **CPU pressure (PAN-4311):** the signal is CPU PSI `some avg60` from
  `/proc/pressure/cpu` (`system-health/cpu-psi.ts`), the share of the last
  minute during which a runnable task waited for a CPU. Unlike load average
  it does not count IO wait. Load per core is the fallback only where PSI is
  unavailable (macOS, old kernels). The governor holds at
  `resources.governor_cpu_psi_hold_avg60` (default 50) and stays held until
  PSI falls below `governor_cpu_psi_recovery_avg60` (default 25); a CPU-caused
  hold records trigger kind `cpu`, and the feed names the CPU reading and the
  recovery threshold. The governor's own verdict still gates nothing. The
  dispatch doors read CPU directly through the stateless
  `assessCpuPressure()` (`cloister/cpu-pressure.ts`: PSI against the hold
  threshold, no stored state), because the governor's verdict lives in the
  deacon child and the doors run in the dashboard main process or a `pan`
  CLI process. Three operations read it: (1) the lane doors (`launchLane`
  here, `launchOwnedLane` on a linked machine) add a `CPU is saturated (…)`
  warning to the launch result and never refuse (PAN-6599); (2) `POST /api/agents` adds an
  acknowledgeable `cpu_saturated` guardrail warning (code `cpu_pressure`),
  which the operator's confirm covers but the planning auto-handoff does
  not, so a deferred handoff waits and retries; (3) `spawnAgent` holds
  Flywheel-started (`flywheel:*`) work agents with a `CpuPressureHoldError`
  only when `resources.governor_cpu_hold_dispatch` is true (default false,
  until calibration data exists). Lane launches, trigger deliveries,
  conversations, operator `pan start`, and dashboard Start are never refused
  for CPU. The memory-pressure patrol logs a
  `cpu-pressure sample` calibration line (PSI some avg10/avg60, load per core)
  to `~/.overdeck/logs/deacon.log` every 5 minutes. Quality-gate admission
  (`quality-gate-admission.ts`) treats the host as contended at PSI `some
  avg10 >= resources.quality_gate_psi_start_avg10` (default 25), with load per
  core `>= 1` as the fallback, but only from 50 % utilization (PAN-5589); one
  gate runs all the same, a short one may run beside it, and a head that has
  waited on CPU longer than `resources.quality_gate_cpu_bypass_minutes`
  (default 10, per gate) starts too (PAN-5520, PAN-7382). Admission has
  `resources.quality_gate_slots` slots (default 2, read from the global
  config only): slot 0 is `owner.json` and slot *i* is `slot-<i>.json`.
  Waiters stay FIFO except as "CPU and memory admission" below says, and a
  waiter takes the lowest free slot only while fewer than that many slot files
  are held. Running gates keep their slots (nothing is preempted). A stale owner (dead pid or older
  than 25 minutes) is reclaimed per slot through that slot's breaker file.
  Ticket and owner files are published atomically (written to a temp file,
  then hard-linked into place), and a waiter whose ticket disappears
  recreates it in place with its original queue position (PAN-4610).
  **What waiting costs (PAN-7218).** One waiter, the judge, lists the queue and
  measures memory once a second, reading only the running gates' process trees.
  It writes `queue-board.json` with a word for every waiter: a wait reason, or
  `act` (`quality-gate-queue-board.ts`). The others read only that file, once a
  second. The board never admits anyone: a waiter told to act runs the complete
  poll with its own readings and all the rules above. A judge that leaves names
  the next waiter whose ticket is still in the queue (PAN-7364); when its process
  is dead, or its board is older than 5 s, another waiter takes over. A waiter in
  another PID namespace polls for itself while records from its namespace exist
  that the judge cannot check. Older checkouts ignore the board and are judged
  from their tickets as before.
- **Runaway processes (PAN-4311):** the runaway patrol
  (`cloister/runaway-process-patrol.ts`, classifier `runaway-classify.ts`)
  runs every 30 s in the dashboard main process and by default only
  reports, because stopping a process can lose work. A message to the agent that
  started the process is not built yet. It reads `/proc` for every
  process in the Overdeck cgroups (the Herdr unit, the tmux server and
  `tmux-spawn-*` scopes) and flags a process group whose CPU sustained over
  the last 10 minutes is at least half a core and which is `orphaned` (age
  >= 10 min, no live harness ancestor, parent chain reaches pid 1 or the
  user manager), `detached-from-tool-shell` (a non-shell direct child of a
  harness process, age >= 10 min), `outlived-tool-call` (age > 15 min and
  its agent idle or its harness gone), or `long-burn` (age >= 30 min).
  Never flagged: harness processes and their pane shells, Herdr, tmux, the
  dashboard, Docker/containerd cgroups, gate-shaped groups (leader at nice
  19, younger than the 20.5-minute gate watchdog), and every quality-gate
  admission slot owner with its descendants. Ownership resolves from the
  process's environ (`OVERDECK_CONVERSATION`, `OVERDECK_AGENT_ID`), then an
  ancestor's environ, then the cgroup unit, then a `workspaces/feature-*`
  cwd. The feed gets one `warn` per group (naming `kill -TERM -<pgid>`),
  one escalation at 60 minutes, and one `info` entry when the group exits.
  The same sample feeds `/api/resources` `hostProcesses` and the load-spike
  sampler.
- **macOS measurement (PAN-4267, PAN-7076):** `computeDarwinAvailableMemoryBytes`
  (`system-health/darwin.ts`) is the only available-memory calculation: `vm_stat`'s
  `Pages free + File-backed pages + Pages purgeable`, times the page size. The header
  collector and `readProcMemory` (`dashboard/server/services/proc-memory.ts`: governor,
  gate queue, machine load) both call it, so two readers can't disagree. XNU counts
  speculative pages inside `File-backed pages` (`vm_page_speculate`), so adding
  `Pages speculative` would count them twice. `memory_pressure -Q` prints
  `kern.memorystatus_level`, active + inactive + free + speculative pages over usable
  RAM, which includes app memory; it is only the header's pressure signal.
  Total minus Activity Monitor's Memory Used is not used either: `hw.memsize` includes
  memory reserved before the kernel counts pages (0.5-0.9 GiB on Apple Silicon).
  There is no fallback formula. A failed, timed-out or impossible reading is
  `null` (unknown). The governor's hysteresis then does not step, the automatic
  resume doors wait (`automaticResumeBand`), and a quality gate starts only while no other gate
  holds a slot. An agent start does not wait for a reading: `readUnknownMemoryEvidence`
  (`services/unknown-memory-start.ts`) reads memory and the kernel level again, at most
  twice. A number uses the normal thresholds, level normal starts with a `memory_unknown`
  warning that needs no acknowledgement, warn or critical refuses with 429, and no
  answer at all starts with the warning. macOS has no PSI and allocates swap
  on demand, so the governor ignores swap runway there
  (`swapGrowsOnDemand`) and instead reads the kernel's own
  `kern.memorystatus_vm_pressure_level` sysctl as its stall signal: level 4
  (critical) sheds immediately regardless of the memory reserves, with or without a
  reading, and level 1 (normal) counts as calm for the holding re-admit window.
- **Operator-started exemption (PAN-1812, PAN-3634):** when
  `exempt_operator_started` is on, the emergency brake
  (`concurrency.ts:emergencyBrake`) and the memory governor's shed
  (`memory-governor.ts:selectAgentToPause`) reap only agents whose
  `startedBy` starts with `flywheel:` (`isFlywheelStartedBy` in
  `agents/provenance.js`) — never on a stale `flywheelRunId` field, which is
  inert legacy data. The Flywheel conversation mints `flywheel:conv-flywheel`
  from `OVERDECK_CONVERSATION`; the planning auto-handoff and its deferred
  retry copy that token only when the planning session it hands off from was
  itself Flywheel-started, and send `planning-auto-handoff` (an operator
  origin) otherwise. Every other origin — an operator's `pan start`, a
  worker, a reconciler — is exempt, which is what lets a deliberate operator
  spawn survive the cap.
- **Deferred planning hand-off (PAN-4155):** when planning finalizes with
  auto-start, the first POST `/api/agents` acknowledges tight RAM and a high
  agent count only (PAN-3977). If a guardrail still refuses it (the agent
  ceiling, leaked specialists, critical RAM, a stale health snapshot), the
  hand-off is journaled as `handoff.deferred` instead of `planning.failed`,
  and deacon-lite's `retryDeferredHandoffs` re-sends the spawn with the same
  scoped acknowledgement (`AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT` in
  `src/lib/agents/spawn-guardrail-kinds.ts`, PAN-4710). A hand-off deferred at
  the ceiling therefore goes through once the work-agent count drops back into
  the "high" warning band; the ceiling, leaked specialists, CPU saturation and
  critical warnings still refuse every retry. Before PAN-4710 the retry sent no
  acknowledgement, so a hand-off deferred at 10/10 was refused again at 8/10
  until it gave up. Only a refusal whose response carries a guardrail decision is
  deferred; the start gate and the dirty-tree guard also answer 409 and stay
  failures. An `AGENT_START_IN_FLIGHT` 409 is deferred too: another start holds
  the in-flight claim and may still fail (PAN-5983). The retried spawn still runs on the operator's `pan start --model`
  from planning time (PAN-3022): the model lives in the auto-start consent
  record the retry spends, not on the deferred request itself. A deferral
  recorded while the Deacon is frozen (`deacon.globally_paused`, the dashboard
  sidebar's Snowflake toggle) is journaled the same way but held, not
  retried, until the freeze thaws — the warn activity line, `pan plan
  finalize`/`pan plan done`'s output, and `pan show` all say so (PAN-4210).
  See "Deacon-lite" below for the schedule and stop conditions.
- **Health snapshot after a restart (PAN-6151, PAN-6177, PAN-6476):** the health sampler takes
  three collections 1 s apart before the spawn gate reads `fresh`; until then
  every agent start is refused as "System health is still measuring". A
  collection never waits for issue-state, git or forge reads: specialist
  lifecycles come from a background read, and specialist panes count as warm
  until it completes. A collection still running after 5 s logs
  `[system-health] collection still running after 5000ms: …` with each phase's
  duration or `pending`, and one that finished slowly logs
  `[system-health] slow collection …`.
  Each collection phase (`host`, `agents`, `census`, `docker`, `deploy`) waits
  at most 10 s. A phase that does not finish reports what it could not
  measure, and the sampler still accepts the sample: the host signals read as
  unavailable, the agent inventory falls back to the last one that completed
  in the last 2 minutes, and without one the work-agent count is unknown. So
  the gate reads `fresh` within about 35 s of a restart even when one phase
  hangs. While available memory (except on a Mac, see "macOS
  measurement") or the work-agent count is unknown, every
  start is refused with 503 "System health could not measure … in the last
  sample.". The refusal starts with the first collection that could not
  measure the signal; it does not wait for three samples. A Herdr inventory
  that is down or degraded counts as unmeasured, never as zero agents. A whole
  collection is cut off at 20 s and reads stale, and a background specialist
  leak read still running after 60 s is replaced by a new one. The health
  pill and `/resources` show an unknown work-agent count as unknown. A phase
  that falls back logs `[system-health] <phase> phase did not finish within
  10000ms; reporting it as unknown`, and an abandoned specialist read logs
  `[system-health] specialist lifecycle read did not finish within 60000ms; …`.
  Since PAN-6476 the tmux and `ps` reads under the phases are killed after
  10 s, so a hung tmux or `ps` no longer keeps the inventory or census stuck
  on its fallback: the next collection asks again. A wedged tmux reads as an
  unknown work-agent count, never as 0. The inotify scan is bounded at 5 s
  and single-flight since PAN-6482.
- **Stack-unhealthy deferral (PAN-4399):** a 422 answer that carries a
  `stackHealth` verdict is deferred exactly like a guardrail refusal, with
  `reason: 'stack-unhealthy'` on the `handoff.deferred`/`.retried` journal
  entries instead of `'guardrails'`. `completePlanningAutoSpawn` no longer
  chains its own `/api/workspaces/:id/rebuild-and-start` request on this
  refusal — deacon-lite's ordinary retry loop owns it. Each retried
  `/api/agents` call runs the same bounded spawn-time stack rebuild every
  spawn already gets (`SPAWN_STACK_REBUILD_MAX_ATTEMPTS = 3`,
  `SPAWN_STACK_REBUILD_COOLDOWN_MS` = 15 minutes, `agents/spawn-prep.ts`), so
  the rebuild still happens, just from one call path instead of two. A stack
  with no containers at all is rebuilt the same way; the 422 only comes back
  when that rebuild could not bring it up.
- **Rebuild failure in the refusal, and a full bridge pool (PAN-6748):** the
  422 `error` (and so `handoff.deferred.error` and every `handoff.retried.error`)
  ends with why the spawn-time rebuild could not bring the stack up: the
  failing line of `docker compose` ("Automatic rebuild failed: failed to create
  network …: all predefined address pools have been fully subnetted"), repeated
  on a cooldown or attempts-exhausted refusal. Before PAN-6748 the route dropped
  it and every retry read "No Docker containers found". A rebuild that Docker
  refused for a full bridge network pool spends no attempt and starts no
  cooldown (`workspace-stack-spawn-gate.ts`), and its refusal adds the fix: stop
  a workspace that you do not need. New stacks take a subnet of their own and do
  not need the pool (PAN-8174), so this happens only when that subnet could not
  be created. Three such failures used
  to spend the attempt cap until the dashboard restarted; now the first retry
  after a network frees rebuilds and starts the work agent. The gate reads the
  daemon's error rather than counting networks: Docker skips subnets that
  overlap host routes, so it refused at 30 bridges while the PAN-3053 patrol
  still counted one free slot. The rebuild itself first brings down one stopped
  workspace stack of another issue to free a network and retries once
  (PAN-6752); the refusal reaches the spawn gate only when no such stack exists
  or Docker still refuses. A rebuild failure after a stack was already brought
  down keeps its attempt and its cooldown, so retries cannot bring down stack
  after stack.
- **Work without containers (PAN-8174):** with
  `workspace.docker.work_without_containers: true` in the project's entry of
  `projects.yaml`, a failed, cooled-down or exhausted rebuild does not refuse a
  `work` start. The gate falls back to the host as it does for the other roles,
  and the spawn route goes on instead of answering 422. The low-disk hold and
  every refusal that the gate throws still refuse the start. See
  [WORKSPACES-AND-PROJECTS.md](WORKSPACES-AND-PROJECTS.md#idle-workspace-containers-pan-5250),
  "Configuration".
- **The check after a rebuild reads a new container list (PAN-7059):** the
  stack health gate reads the shared `docker ps` snapshot, which the Docker
  collector refreshes every few seconds. After the spawn-time rebuild, the spawn
  route instead requires a listing whose `docker ps` began after the rebuild
  finished (`listedSince` on `getWorkspaceStackHealth`). The spawn gate does the
  same before it decides to rebuild: an unhealthy reading from the snapshot is
  confirmed with a new listing, so a stack that is running is not torn down. Starts that need one at
  the same moment share it (`listDockerContainersSince`,
  `workspace/stack-health.ts`: at most one runs at a time). The snapshot carries
  the time its `docker ps` began, and a listing that began before the cached one
  never replaces it. Before PAN-7059 the collector held each `docker ps` result
  until `docker stats` answered, about 2 s later, and stamped it with that later
  time, so a poll from before the rebuild replaced the rebuilt stack's listing
  and the start was refused with "No Docker containers found". A `docker ps` that
  fails is refused with "Could not list Docker containers for workspace stack …",
  still a retryable `'stack-unhealthy'` answer, and is never cached as an empty
  list. Code that changes containers and then reads health passes `listedSince`;
  display reads keep the snapshot.
- **Host override on auto-start (PAN-5498):** `pan start <id> --plan auto
  --host` sends `host: true` with the confirmation phrase to start-planning,
  which records `hostOverride: true` on the auto-start consent record. A
  consent-bearing `/api/agents` request (the first hand-off and every
  deferred retry) reads it back and skips the stack-health gate and its
  rebuild, exactly like a confirmed `pan start --host`. A new planning cycle
  without `--host` clears it, and a spent consent no longer reports it. The
  route does not pass `--host` to the `pan start` child for this override:
  the child takes it from the consent generation it claims, under the consent
  lock, so a new cycle that lands between the route's read and the claim
  cannot start the agent in host mode (PAN-5529).
- **Interrupted hand-off (PAN-5498):** complete-planning journals
  `handoff.requested` just before the spawn POST. A refusal, an acceptance or
  a plain failure appends a newer entry (a plain failure appends
  `handoff.abandoned` with `outcome: 'failed'`, so it is not retried). When
  the dashboard dies mid-request, `handoff.requested` stays last, and
  deacon-lite resumes the start `HANDOFF_REQUEST_RESUME_DELAY_MS` (10 minutes)
  after the request, with `reason: 'interrupted'`.
- **Queued container start (PAN-5529):** when the spawn route answers
  `startingContainers: true`, the hand-off is journaled `handoff.started`
  with `queued: true`, and the container wait runs only in the dashboard
  process. deacon-lite treats that entry as pending: when no work agent is
  live or started since the request 10 minutes later, it re-sends the start
  with `reason: 'interrupted'`. A queued entry older than the two-hour window
  is left to the read model's "Work agent not started".
- **Usage-limit resume (PAN-5856):** when the Claude Code account hits its
  usage limit, each session stops at a menu ("Stop and wait for limit to
  reset" / "Wait here, then continue automatically at …" / "Switch to usage
  credits"). The primary dashboard's `services/usage-limit-hold.ts` reads every
  live Claude Code agent and conversation pane every 30 s (Herdr or tmux) and
  holds the sessions at that menu, with the reset time from the transcript
  (else from the menu text) and the window. Needs you shows them as one
  **Usage limit** row. Agents, `conv-flywheel` and lane conversations resume
  automatically 60 s after the stated reset; every other conversation waits
  for **Resume all now**, which resumes every held session after an early
  usage reset. A resume selects only "Stop and wait for limit to reset" (by
  label, signature-checked), never "Switch to usage credits", waits 2 s for the
  dialog to close, and sends `The usage limit has reset; continue where you
  stopped.` (a conversation with a queued scheduled message gets that message
  instead). Automatic resumes are suppressed in a peer dashboard, while the
  Deacon is frozen, with `OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME=1`, and for an
  agent whose issue is paused; each session gets one automatic attempt per
  reset instant, so a limit that did not really reset waits for the operator.
  Before each resume the run waits while the memory governor is not at `ok`
  (re-checked every 15 s), one session at a time. A continue message refused
  before any text was typed stays `message-owed` and is retried every 60 s, at
  most 3 deliveries; a delivery that may have reached the session is marked
  failed and never sent again. The hold set lives in memory, so a dashboard
  restart drops a `message-owed` session, which then sits idle at its prompt.
- **Preemptive scheduler** (opt-in via `[concurrency] preemption = true`,
  PAN-2507) may **yield** an idle work agent — pause it to free capacity for
  a blocked review/test dispatch. A yield reuses the same `paused: true`
  gate, tagged `yieldedByScheduler`/`yieldedAt`, and is self-clearing:
  yielded agents resume oldest-first once a slot and the memory gate allow,
  and `pan unpause` on a yielded agent clears the yield attribution too.

These gates are orthogonal to deacon-lite's own start/stop toggle
(`pan admin cloister start|stop`).

### A broken connection to Claude (PAN-7651)

When the connection breaks in the middle of an answer, Claude Code ends the
turn with an error record and waits at its prompt until somebody writes. The
primary dashboard's `services/connection-break.ts` is the one writer for that
case. It has no flag and no setting.

**The signal** is the newest main-chain `user` or `assistant` record of the
transcript (`src/lib/agents/connection-break.ts`): `isApiErrorMessage` with
`apiError` `connection_failed` or `stream_idle_timeout`. Claude Code up to
2.1.293 wrote no `apiError`; its record is known by the text "API Error:
Connection lost mid-response". The screen is not used, because the text stays
there after the agent went on. The `StopFailure` hook is not used, because it
gives a broken connection and an HTTP 500 the same name.

**What stops a second writer.** Directly before it types, the service reads the
transcript again and types only if the same break is still the newest record,
the pane is live and not `blocked`, nothing was paused meanwhile and the operator
did not write in the conversation. A message of anybody else is a newer record
and ends the break. `checkStuckWorkAgents`, `checkApiErrorAgents`,
`remindReviewersWithoutVerdict` and `watchFlywheelLoop` skip a session whose
transcript ends in a break.

| Session | What happens |
| --- | --- |
| an agent, a gauntlet lane, `conv-flywheel` | goes on by itself |
| a conversation that an agent started and in which the operator never wrote (a message without a stored sender counts as the operator's) | goes on by itself |
| any other conversation, also when nobody can tell who wrote in it | is never written to; its row offers **Continue** |
| the Deacon is frozen, the issue or the agent is paused, or starts are held | waits, and the row says so |
| the break is older than 24 hours | is given up without a message |

- **Pauses.** A pass every 15 s reads local files only; an unchanged transcript
  costs one `stat`. A message is due 30 s after the break, and after 1, 2, 5 and
  10 minutes when tries failed. After the fifth failed try the service stops.
  The tries are counted from the transcript, so a restart changes nothing.
- **One after the other.** At most one message is under way. The next session
  has its turn when the first one answered, broke again, or was silent for 3
  minutes. A session that waits at a dialog is passed over. Once Claude Code has
  recorded the message, its silence is a turn under way and not a failure.
- **The network** is asked only when a message would go out: a default route
  exists, the network door does not rest the host, and one
  `HEAD https://api.anthropic.com/` gets any HTTP status. A failed check types
  nothing and is not a try. It sets one pause for all sessions: 30 s, then 1, 2
  and 5 minutes, so ten minutes offline cost at most 6 checks.
- **One break, one message.** A delivery that was refused before the first typed
  byte is repeated, at most 5 times. An unclear one, or silence for 3 minutes, is
  given up; so is a text that was pasted and not submitted, because a second
  paste would stand behind the first. For a conversation the message door says
  this with `mayHaveTyped` in its answer. A restart of the dashboard changes
  nothing: every message is recorded in `message_origins` before it is typed, and
  the service asks there whether the break already had one.
- **Given up** means one item in "Needs you" and one line in the activity feed.

**Not covered:** Claude Code with a model that does not run at
`api.anthropic.com` (a GPT model through the local proxy, Kimi, OpenRouter), and
every other harness. No record of a broken connection is known there, so these
agents keep the screen text of `checkApiErrorAgents`. A usage limit, a refused
sign-in and HTTP 500 or 529 are not a broken connection and keep their own ways.

### Disk-low hold (PAN-4961)

A work start whose workspace stack is unhealthy would rebuild it, and a stack
rebuild writes about 2 GB. Before that rebuild, both start paths ask
`resolveIssueStackDiskHold` (`src/lib/workspace/disk-cost.ts`) whether the
project's measured stack cost fits above the 10 GiB disk floor once the
in-flight reservations are counted (see "Disk floor and in-flight
reservations" in [WORKSPACES-AND-PROJECTS.md](WORKSPACES-AND-PROJECTS.md)).
When it does not, the start is held, not attempted:

- `POST /api/agents` (the dashboard Start button and the finalize auto-handoff)
  answers HTTP 507 with
  `{ success: false, blocked: true, skipped: true, diskLow: true, error, hint }`.
- CLI `pan start` spawns in-process, so `assertWorkspaceStackHealthyForSpawn`
  (`src/lib/agents/spawn-prep.ts`) throws an error whose message is the
  disk-low text. Review, test and ship fall back to the host instead, as they
  do for any unhealthy stack.

Both messages start with `Disk low — new workspace starts are held`. A start
whose stack is already healthy adds no disk cost and is never held. The hold
counts no rebuild attempt and sets no cooldown or escalation, so the first
start after space returns rebuilds at once. Both spawn-refusal classifiers map
`diskLow: true` to the retryable `guardrails` reason, so the finalize
auto-handoff records the refusal as deferred and deacon-lite retries it on its
usual backoff (2, 4, 8, 16, then every 20 minutes). Like every deferred
handoff, the retries stop after `DEFERRED_HANDOFF_WINDOW_MS` (2 hours): if the
disk is still low then, deacon-lite records `planning.failed
stage=auto-handoff` and a warn activity asking for `pan start <id>`, and the
work agent starts only when someone runs it.

### Disk alert (PAN-5093)

Separate from the 10 GiB workspace floor above and the BuildKit prune patrol
(`src/lib/cloister/disk-pressure-patrol.ts`, PAN-3809): those two guard new
workspace setups and reclaim Docker build cache, but neither tells the
operator anything. The disk alert exists because free space on `/` once fell
7.5 GiB → 17 MB within an hour with no warning.

**Placement.** The disk alert service
(`src/dashboard/server/services/disk-alert-service.ts`) runs in the primary
dashboard process only (`main.ts`, beside `startNeedsYouPushService`) — a
peer dashboard would push every crossing twice — and it is not behind the
Deacon freeze: `deacon.globally_paused` silences deacon-lite routines, and a
frozen Deacon is exactly when nobody is watching disk space either. It polls
`statfs` on the filesystem holding the Overdeck home every 30 seconds
(`DISK_ALERT_POLL_MS`).

**Levels and the recovery margin.** Free bytes are compared against
`resources.disk_warn_gb` (default 5) and `resources.disk_critical_gb`
(default 2) — see [memory-governor.mdx](../configuration/memory-governor.mdx)
"Disk alert". A level raises the instant free space drops below its
threshold, but lowers only once free space clears that threshold **plus**
a 0.5 GiB margin (`DISK_ALERT_RECOVERY_MARGIN_BYTES`), so free space
hovering at a threshold does not push on every poll. The pure state machine
lives in `src/lib/disk-alert.ts` (`nextDiskAlertLevel`, `isDiskAlertCrossing`).

**The push.** Each crossing (`ok → warning`, `ok → critical`,
`warning → critical`) sends exactly one notification through the same
needs-you dispatcher as every other push, kind and category `failed`, title
`Disk low · <x> GiB free` or `Disk critical · <x> GiB free`
(`diskAlertPush`, `src/lib/disk-alert.ts`). A downward step
(`critical → warning`) pushes nothing. A phone with the **Failures** push
type muted or paused gets no disk push, same as any other `failed` kind; the
Needs-you item still shows.

**The Needs-you item.** One item, id `disk-alert`, kind `diskLow` at warning
or `diskCritical` at critical; `diskCritical` is a blocking kind, `diskLow`
is not. It renders its own card (never the generic row with an **Answer**
button) in its own "System" group on the desktop, and a read-only line on
the phone.

**Holders are read-only.** On a crossing, the service measures the biggest
space holders on the same filesystem — every child of the Overdeck home,
`~/.claude/projects`, the opencode db, the conversation search index (in use
and any stale copy), the known caches, and Docker's reclaimable bytes
(`collectDiskHolders`, `src/lib/disk-alert-holders.ts`) — at most once per
crossing, never per poll, with a 120-second timeout per path and at most 4
`du` processes at a time, one scan in flight for the whole service. Nothing
is deleted, pruned or moved; the operator judges from the list.

**`GET /api/disk-alert`** (`src/dashboard/server/routes/disk-alert.ts`)
serves the current `DiskAlertSnapshot`, scoped `read:state`, so a paired
phone's Needs-you can read it.

## GitLab rate limit (PAN-5824)

GitLab.com's free plan allows one user 100 API requests a minute. The
dashboard, every `pan` command and every agent's `glab` share them. Each GitLab
call Overdeck makes, direct or through `glab`, goes through `gitLabCall`
(`src/lib/gitlab-quota/gate.ts`):

- **A 429 pauses the host.** The pause lasts for `Retry-After`, else until
  `RateLimit-Reset`, else 60 seconds (a `glab` exec never shows the headers),
  and never longer than 10 minutes. Until it ends, calls to that host fail with
  `GitLabRateLimitedError` and send nothing. Other processes read the pause
  from `~/.overdeck/gitlab-quota/pause.json`. A direct 429 never falls back to
  `glab`, which would spend the same budget.
- **Merges and verdicts come first.** When a direct response reports less than
  30 % of the budget left, background callers stop until it resets. The caller
  names and the essential set are the GitHub quota's. An unnamed MR listing or
  boards' facts read counts as the background caller `pr-cache`.
- **Only the merge door and verdict recording wait.** Inside `waitForGitLab` an
  essential call waits for the pause to end and tries again, for at most three
  minutes in all (a merge that is under way: its own 15-minute limit). One
  scope covers the whole verdict command: review, test and UAT verdicts, on a
  single repo or on every member of a polyrepo. A pause
  that ends later refuses with the reason. The automatic polyrepo merge's
  single readiness check never waits; it reads `pending` and defers.
- **A refused read is never an answer.** It is an error, not "no MR", and it is
  not cached as a listing. After a refused `glab mr merge`, the MR is read
  again and merges only if it is still ready at the pinned head.

The dashboard log has one `[gitlab-calls]` line for each minute with calls,
naming the requests by caller and operation.

### When an open MR is read again (PAN-6908)

The boards, the ready set and the approval refresher need each open MR's
**facts**: its detail (the pipeline) and its approvals, two requests. They read
them through one cache, `src/lib/overdeck/gitlab-mr-facts-cache.ts`. It reads an
MR again only when something can have changed. The shared open listing, at most
30 seconds old, costs one request per repo and shows most changes on the MR's
row:

| Event | Does the row change? |
| --- | --- |
| New commit | Yes: `sha` and `updated_at` |
| Approval given or revoked | Usually: `updated_at`. GitLab drops that change when the MR was already updated in the last minute |
| Merge status, conflicts, resolved threads | Yes: `detailed_merge_status` and `has_conflicts` are computed for each listing. GitLab recomputes an `unchecked` status only when the detail is read |
| Pipeline result | No |

`readNeed` (`src/lib/overdeck/gitlab-mr-facts-schedule.ts`) turns that into
these reads. A **pipeline MR** is one that can move towards a merge: not a draft
and without a conflict.

| Read | When | Requests |
| --- | --- | --- |
| Changed row | at the next ask after the head, `updated_at` or the draft flag changed | 2 |
| Merge status became `unchecked` | at the next ask, each time the target branch moves | 1 (detail) |
| Settle read | 90 seconds after `updated_at`, for an approval GitLab kept off the row | 1 (approvals) |
| Running pipeline | every 60 seconds, pipeline MRs only; also for 10 minutes after an update while the head has no pipeline | 1 (detail) |
| Red pipeline, or a merge status GitLab has not computed | every 5 minutes, pipeline MRs only | 1 (detail) |
| Safety read | after 15 minutes without another full read | 2 |

Facts 30 minutes old, or of another head, are never served. The merge status
comes from the row when the row is newer than the detail.

**Two budgets, one queue.** Facts reads send at most 20 requests in any 60
seconds. At most 4 of those are for work that can wait: safety reads, red
pipelines, and the first reads of drafts and conflicting MRs. Changed pipeline
MRs go first. Both budgets are per process and nothing is stored, so after a
restart the first reads are spread over a few minutes.

**Not read yet is unknown, never "not approved".** A caller waits only for a
read that has started. Otherwise the facts carry the error `GitLab MR !N is not
read yet`: the ready set throws `ReadySetUnavailableError` and keeps the live
batch, the derived state shows the row's values, the board shows the member as
unknown, and the approval refresher skips the MR. A failed read is tried again
after 15 seconds, then 30, then every 60. If a changed row asked for it, readers
get the error until a read works or the row is back to what the kept facts were
read for; if the row did not change, they keep the facts they had.

**Nothing merges on these facts.** The merge door, the merge-set gate and
verdict recording read the MR itself, and a batch promote reads its members'
MRs on the click ("Promote member check" in [MERGE-TRAIN.md](MERGE-TRAIN.md)).

Two other reads were spread or removed. The newest merged page of each repo is
read when an MR leaves the open listing, and otherwise every 5 to 10 minutes,
one repo every 30 seconds. So an MR that is opened and merged between two
listings can take up to 10 minutes to show as merged on the boards. Pipeline
membership reads every merged page once per process and then learns new merges
from that shared page.

Requests in a counted minute, for nine repos with 23 open MRs:

| | Median | 90th percentile | Highest |
| --- | --- | --- | --- |
| Before, all requests | 60 | 68 | 78 |
| Before, without facts reads | 19 | 31 | 44 |
| After, all requests, nothing changing | 23 | 24 | 24 |
| After, without facts reads | 20 | 20 | 20 |

"Before" was measured on 2026-12-19 in the dashboard log (132 minutes). "After"
is **simulated**: `gitlab-mr-polling-budget.test.ts` runs the real cache, gate
and `[gitlab-calls]` counter against a fake GitLab for 30 minutes. It covers the
polling described here, not merges, verdicts or agents' own `glab` calls. The
first minute after a restart costs more (58 in the simulation: 20 for facts, 27
for listings and 11 for membership's one full read), and the second 36.

## GitHub quota policy (PAN-4264)

GitHub limits each identity to 5,000 points per hour per bucket (GraphQL and
REST, which GitHub calls `core`), plus a burst ("secondary") limit. Overdeck
meters its own GitHub calls, backs off when GitHub refuses one, and never
reads a refused or skipped call as "no data".

**Quota source.** The user pool's `graphql` bucket is sampled from GitHub
GraphQL's own `rateLimit(dryRun: true)` field, not REST `/rate_limit`: a
2026-09-28 comparison found REST's `resources.graphql.used` reporting 45
against GraphQL's own reported 2,424 at the same moment — REST's GraphQL
count does not track what `/graphql` actually charges (PAN-4291). REST
`/rate_limit` remains the source for the `rest` (`core`) bucket and for the
App pool's usage, which has no separate GraphQL source wired up.

**Installation lookup (PAN-5153).** Before an App call, Overdeck looks up
which installation covers the repository. It does not ask about each repository:
two lists answer for all of them and are read every 6 hours, the App's
installations (`GET /app/installations`, PAN-7396) and the repositories of each
installation that has only selected ones (`GET /installation/repositories`,
PAN-7657). A repository in neither is asked about by itself once. A positive
answer is kept on disk for 24 hours (`installation-cache.ts`), a 404 in
`repo-notes.json` for 6 hours. The App JWT lookups spend the App's JWT limit, not
an installation's hourly budget, so the ledger records them at cost 0 (PAN-6698);
so are token mints and `GET /app`. The list of repositories needs the
installation's token and costs one request of it. `pan doctor` forgets the cached
answers and asks again. Every process re-reads `repo-notes.json` when the file
changes, so a running dashboard sees a note that `pan doctor` cleared on its next
lookup.

**The ledger.** Every metered call and every `/rate_limit` sample appends one
JSON line to `~/.overdeck/github-quota/ledger-<YYYYMMDDHH>.jsonl` (UTC hour):
`{ ts, pid, kind: 'call' | 'sample', caller, pool, bucket, cost, estimated,
outcome, remaining?, limit?, resetAt?, agent?, family?, op?, status?,
notModified?, resource?, retryAfterSec?, at?, event? }`. `family` is the endpoint family of
the call (`graphql`, `core`, `actions`, `checks`, `search` or `other`) and `op`
names the operation without its ids: the `gh` subcommand pair (`pr view`) or
the REST method plus a path template (`GET repos/:o/:r/actions/runs`). A REST
door also records the HTTP `status`, `notModified` for a 304, and the
`x-ratelimit-resource` header as `resource`; a refusal records `retryAfterSec`
(PAN-6698). `at` names the functions that led to the call, nearest first
(`fetchIssuePullRequest<readPrFacts<getPrFacts<…`), because many share one
`caller` (PAN-7476). `event` is the work it belongs to, as `close-out PAN-1`
(PAN-7501, [GITHUB-STATE.md](GITHUB-STATE.md#work-and-its-ceilings)). The names stay in this local file: telemetry does not send
them, and an agent's line has none. The agent `gh` shim records the same `family`, and as `op` the
subcommand pair or, for any `gh api` call, just `api`. A line from an older
process or agent shim has no `family`, and readers count it as `unknown`. Within one process,
appends land in call order: each write starts after the previous one
settles, and an entry's `ts` and file are fixed when the call is metered.
Lines from different processes interleave in arrival order. The pool is
the identity spent: `user` (the `gh` CLI token), `pat` (`GITHUB_TOKEN`) or
`app` (GitHub App installation tokens). Readers aggregate the last 60
minutes from the current and previous hour files; files older than 3 hours
are deleted on the hour rollover. What each dashboard start sent
is kept apart, in `starts.jsonl` beside them ([GITHUB-STATE.md](GITHUB-STATE.md#the-budget)). The dashboard, the deacon child, CLI
processes and the agent
`gh` shim (beside the agent git guard; conversations get it beside a trailer-only `git` shim, PAN-5281), which
counts every call and, for agent panes and the Flywheel conversation, refuses
grant-label writes (PAN-4343), all write it. In agent panes of every role
except `ship`, the shim also refuses `gh pr merge`, `gh release`,
`gh repo delete`, `gh api` DELETE calls and the `gh api` merge and release calls
before counting them (PAN-5698, PAN-6861; see "Agent git and gh refusals" in
WORKSPACES-AND-PROJECTS.md). In every pane and
conversation it refuses, also before counting, `gh run watch`, `gh pr checks
--watch` and the same read within 30 seconds (PAN-6698; see "The `gh` shim's
polling limits" in AGENT-ISOLATION.md). The sandbox of an isolated agent cannot
write the shared ledger, so its shim writes to the agent's own cache directory
and every reader adds those files as untrusted input (PAN-6862; see "The quota
ledger of an isolated agent" in AGENT-ISOLATION.md).
`src/lib/github-quota/` owns it: `runGh` (metered `gh` exec),
`withGitHubCaller` (the caller context), the App/PAT metering in
`rest-meter.ts`, `createMeteredOctokit` (`octokit-meter.ts`), and the pause gate.

**Every call goes through a door (PAN-6698).** Code in `src/` reaches GitHub
only through `runGh`, the App REST door (`githubApi` and `appRestFetch`), the
PAT client (`ghFetch`) or `createMeteredOctokit`. `RAW_GITHUB_SELECTORS` in
`eslint.config.js` rejects a raw `gh` exec, a raw `fetch` of `api.github.com` and
`new Octokit` anywhere else. Every call names its caller: `opts.caller`, else
the enclosing `withGitHubCaller`, else the door's own default
(`fallbackCaller`, `withDefaultGitHubCaller`). A call with none records
`other` (or `app-rest` at the App door) in production and throws under a test
runner, so an unlabelled call is found in tests. Two reads stay outside the
doors on purpose: the release check in `update-manager.ts` and the Mnemos
installer read other repositories' public releases without a token, so they
spend none of the three pools. PAN-6442: the `gh` reads in
`pull-requests.ts`, `github-pr-lookup.ts` and the `pr-facts.ts` reviews read go
through `runGh`, and `getPrFacts` shares one in-flight read per issue and caller tier.
The merged-issue Docker reconcile reads PR facts as `close-out`, with at most 4 reads at a time.

**Pause rules.** A rate-limit or secondary-limit refusal observed by any
process writes `~/.overdeck/github-quota/pause.json` for that pool and bucket
(atomic tmp + rename). Duration rules:

- Primary limit, the latest sample for that `(pool, bucket)` has a `resetAt` later than now: pause until that `resetAt` when the sample also shows `remaining == 0`; otherwise pause 10 minutes, capped at that `resetAt` when it is sooner. The sample's age does not matter — its `resetAt` is the current window's real reset either way (PAN-4291; there is no 60-second floor here).
- Primary limit, no sample or the sample's `resetAt` has already passed: pause 10 minutes.
- Every new sample reconciles the active primary pause on its exact `(pool, bucket)`: a sample showing headroom (`remaining > 0`) lifts the pause immediately, and a still-exhausted sample with a future `resetAt` moves the pause to that `resetAt` instead of riding out the original 10-minute guess.
- Secondary limit: pause for `retry-after` seconds when present. Otherwise pause 60 seconds, doubling on each consecutive secondary refusal within 30 minutes, capped at 15 minutes. When the door knows the call's endpoint family, the pause and its doubling cover that family only (`pause.json` key `<pool>:<bucket>:<family>`): a burst limit on `actions` leaves `core` and `checks` calls running (PAN-6698).
- A refusal that says "API rate limit exceeded" while budget is left is a burst limit, not an exhausted hour, and is recorded as secondary on its family (PAN-6698). Two cases: its own response headers show `x-ratelimit-remaining` above 0; or it has no headers (a `gh` exec), its bucket is REST, and a sample of the same pool taken less than 10 minutes ago shows more than 5 % remaining. The second case never applies to GraphQL, whose hidden per-user limit the samples under-report, nor to a refusal whose own headers were read.
- For a **primary** refusal only, an `x-ratelimit-reset` header on the refused response wins over the sample-based rules, floored at 60 seconds. A **secondary** refusal ignores `x-ratelimit-reset`, because that header describes the hourly window, not the burst limit.

A pause blocks only its exact `(pool, bucket)`, or one family of it: a GraphQL
pause never stops REST calls, a `pat` pause never stops the `user` or `app`
pools, and a family pause never stops the bucket's other families.

**Who is paused.** Only the non-essential read-model pollers skip GitHub
during a pause: `pipeline-membership`, `pr-cache`, `pr-sync`, `ci-repair`,
`issue-poller`, `close-out` (the deacon's closed-issue reaper, started
every 60-second patrol tick), `github-state` (board-only reads) and `ui`
(reads a dashboard user asked for; the read fails at once with the pause end
time). A write is never paused: it names an essential caller with
`withGitHubCaller` or `opts.caller`, which no enclosing context overrides.
Every other caller is essential and is never paused: `merge`, `review`,
`ci-feedback`, `lifecycle`, `pr-facts`, `cli`, `mirror`, `plan-usage`,
`tracker-client`, `pr-adoption`, `quota-sampler`, `agent`, and the unlabelled
defaults `app-rest` and `other` — merges, verdict recording, tracker writes,
agents, `closeOut()` and `pan close`.

That is for the hourly limit. In a burst pause (GitHub says that requests came
too fast) the kind of the call decides, not its caller (PAN-7625,
`burst-pause.ts`): a look is not sent, and every other call, writes and
essential callers included, waits at most 60 seconds and is then sent. A call
that would have to wait longer is not sent, and the error says until when.

**Never "no data".** A skipped call throws `GitHubQuotaPausedError` and a
refused call throws `GitHubRateLimitedError`. Callers keep their "failed"
signal: pipeline membership reports `forge_transient`, `readRepoPullRequests`
returns `null`, PR sync skips its sweep without counting repository
failures, and the closed-issue reaper treats the issue as not closed.

**Wasted calls removed.**

- A project with no resolvable tracker (no `tracker`, `rally_project`, `github_repo`, `issue_prefix` or `gitlab_repo`) is skipped by every membership refresh, logged once per `projects.yaml` mtime, and listed by `pan doctor` as a warn row.
- A minted App installation token is reused until 5 minutes before it expires.
- After a start the gathers wait for the first pulse, at most 10 seconds; then the projects with live agents are gathered together (PAN-7442), and of the others those that need it one at a time (PAN-7681). Periodic convergence is one rotation (PAN-7678): one project per step, the longest waiting first (after a start, the one with the oldest last good scan). Only a project that is due gets a turn (PAN-7681): one with an agent or a page in each round, a quiet one after 30 minutes or 6 hours or when the pulse has news of it ([GITHUB-STATE.md](GITHUB-STATE.md), "The check plan"). The step is 5 minutes divided by the number of projects and at least 2 seconds, so a round takes 5 minutes up to 150 projects and about 17 minutes with 500; an event goes first; the first CI refill runs at boot + 2 minutes.
- The close-out merged-PR lookup (`isSquashMergedViaPr`) runs through `runGh` instead of a raw unmetered exec, and a "not merged" answer for a `(project, branch, tip SHA)` is cached for one hour so the deacon's 60-second closed-issue reaper does not re-ask GitHub every tick for a still-unmerged branch (PAN-4291).
- The closed-issue reaper's passive scans (workspace dirs, `agent-<issue>` state dirs, leaked `_devnet` networks) skip an issue whose residue was reaped in the last 6 hours (`REAPED_RESIDUE_RECHECK_MS`; the time is kept over a restart). After that, when nothing of a workspace or agent issue can run, the deacon looks at its folder first, and only when nothing keeps the folder does it ask GitHub, at most once a day (`closed-issue-recheck.ts`, PAN-7767). Reaping keeps the `agent-<issue>` directory, so without this every closed issue was re-checked against GitHub forever; 400+ of them spent the whole App REST quota. The running-agent loops still check every tick (PAN-5001).
- The `agent-<issue>` scan first checks for local residue (sessions, workspace folder, Docker objects, feature branches, prunable agent-state entries) from one per-pass snapshot. It skips an issue with none without a tracker read or merge check. In the patrol, Docker teardown runs only when the snapshot shows the stack (or volumes of a proven-merged issue), and a reap that did nothing logs nothing (PAN-6066).
- A deacon-lite patrol tick, or a manual patrol request, that arrives while a patrol is still running joins it instead of starting an overlapping sweep (PAN-5001).
- A routine run (including the detached reaper pass) that takes longer than `DEACON_LITE_INTERVAL_MS` writes exactly one line to deacon.log: `[deacon-lite] <routine> took <N>s, longer than the 60s patrol interval`. A tick that joins an in-flight patrol whose current routine has run longer than the interval writes `[deacon-lite] patrol still running: <routine> has run <N>s`; a tick that joins a reaper pass running longer than the interval writes `[deacon-lite] reapClosedIssueAgents still running: <N>s` (PAN-6066).
- `readRepoPullRequests` skips the `gh pr list` call entirely — no exec, no ledger line — for a repo with no git remote or a project with no resolvable tracker.
- The PR-cache listing is split into an open read and a closed read (PAN-5042): the open read at 30 rows unless the last read returned 30 or more, then 100 (PAN-5261), the closed read at 100 rows — a single combined `gh pr list --state all --limit 100` with `statusCheckRollup` measured an HTTP 504 from GitHub's GraphQL gateway at ~11s on a busy repo. The open read (`readOpenRepoPullRequests`) asks every field; the closed read drops `statusCheckRollup`, `reviewRequests` and `mergeable` — fields only an open PR's status needs. **PAN-5224:** both reads' settled TTLs follow webhook health (see [EXTERNAL-EVENT-STREAM.md](EXTERNAL-EVENT-STREAM.md#webhooks-drive-pr-freshness-pan-5224)) — 5 minutes (open, with an OPEN row) / 15 minutes (idle, no OPEN row) while the Webhook relay health row is `running`, and 30 seconds / 5 minutes otherwise; a listing with an `UNKNOWN` mergeable row on an issue branch stays at 30 seconds. A failed read always retries at 30 seconds. A webhook invalidates a repo's cached and in-flight listings at once — a `pull_request` event invalidates both reads and the membership snapshot, a review/check/status event invalidates only the open read (PAN-5261). A PR number leaving the open set forces one extra closed re-read even inside the idle window, so a PR that just merged or closed is reflected promptly. `readRepoPullRequests` combines both by number, sequentially (closed after open, never in parallel).
- **Pipeline membership (PAN-5224):** periodic convergence re-gathers a GitHub-tracked project at most every 30 minutes while the Webhook relay runs (5 minutes otherwise, and always for other trackers); any other membership-refresh reason (the review door, `merge.completed`, a `pull_request` open/close/reopen, a tracker state/label change, boot-warm, closed-out) still re-gathers at once. The issues come from one GraphQL question per change (PAN-7442): the first gather that needs an answer asks for the other registered repositories whose issues changed too, and they find theirs ready ([EXTERNAL-EVENT-STREAM.md](EXTERNAL-EVENT-STREAM.md)). Repositories of quiet projects only fill the free places of that request, which holds 20 issue lists (PAN-7681). A repository without a change costs no call. Each gather reuses GraphQL issue-state answers for up to 30 minutes in the dashboard; a tracker change to an issue drops its answer (PAN-5261).
- **Merged pull request lookup in pipeline membership (PAN-5263):** GitHub is asked about merged PRs per branch name, 50 names per GraphQL call. A gather asks about `feature/<id>` and `strike/<id>` only for an open issue with evidence of work: a branch, an open PR, a spec, or a phase, `ready` or `epic` label. Every open issue is still listed. A branch name seen merged is not asked about again. The dashboard also keeps "not merged" over a restart, with the time it was read (PAN-7442). When the default branch moved meanwhile, the 100 newest merged pull requests come with the question about the issues: if they reach back to five minutes before that read, or are all there are, the branches among them become merged and the others stay unmerged; else the unmerged ones are asked for by name again. A process without the local GitHub state never remembers "not merged". For `eltmon/overdeck` with 784 open issues this is 2 calls per gather instead of 32. One answer changes: an open issue whose PR merged, and that has no branch, spec or such label left, shows as backlog instead of `post_merge_limbo`, unless the process saw the merge earlier. GitLab projects are not affected: they read the merged list per repository.
- `gh pr list`/`gh issue list` calls are priced by the GraphQL pages they actually walk (`priceGhListCall`), weighted by which `--json` fields GitHub joins in, instead of a flat 1 point.
- A `gh` failure GitHub never saw (bad args, no git remote, `gh` missing) costs 0, not 1; only a failure whose stderr shows GitHub actually answered (an HTTP status or a `GraphQL:` error) still costs 1.

**Where to look.** The app-bar pill shows `GH <remaining>/<limit>` for the
user GraphQL budget and lists the top callers; a banner in the system notices
row names the pause end time and whether this machine's own use explains it;
`pan doctor github-quota [--json]` prints the caller table, latest samples,
the active pause, skipped projects and repos without the App. Since PAN-6698
it also prints four sections after the caller table: **Calls by family**
(caller rows, family columns), **Top operations** (the ten that spent the most
points), **Refusals, last hour** (time, kind, family, caller, pool, and what
GitHub said: HTTP status, `x-ratelimit-resource`, remaining, `retry-after`),
and **Unattributed by pool** for `user graphql`, `user rest` and `app rest`
(points the latest sample shows spent that no metered caller claims: another
tool or machine on the same identity, or a call outside the doors).
`GET /api/github-quota` returns the dashboard's snapshot, with the same four
lists as `families`, `topOps`, `refusalLog` and `unattributedByPool`.

## The pipeline journal (post-Cut follow-up to PAN-3917)

PAN-3917 deleted the stored per-issue pipeline record. That was right — state
is what git, the tracker, the PR and the terminal backend say — but it left a
hole: between "PR opened" and "review posted" nothing on disk said what
Overdeck was *doing*. `pan show` could only answer `in-review`, a work agent
told to "confirm the pipeline state change" had nothing to confirm it with and
polled for ten minutes (PAN-3705), and a dashboard restart mid-convoy lost the
convoy with nothing left to re-dispatch from.

One piece of stored pipeline state came back, and it is not a status.

**The contract** (`src/lib/cloister/pipeline-journal.ts`):

- **Append-only.** The server writes one entry at the moment it performs an
  action and never rewrites it. There is no update, no delete, no repair
  routine, and no API that exports one.
- **Not authority.** Readers take the last entry plus the PR. If the two
  disagree, the PR wins and the journal is merely stale. Nothing reconciles it.
  A polyrepo issue's reviewed head per repo is not a journal entry: since
  PAN-5786 it is the dashboard server's record (`review_run_records` in
  `overdeck.db`), which both merge paths read as a restriction (the forge's
  approval is still required). See "Polyrepo reviewed heads" in
  [REVIEW-AGENT-ARCHITECTURE.md](REVIEW-AGENT-ARCHITECTURE.md).
- **Event-based, never polled.** Appending fires `pipeline.entry` on the
  existing pipeline-notifier. The dashboard projects it as a `pipeline.journal`
  domain event; a CLI-process append forwards over
  `POST /api/internal/pipeline/notify`. The event is server-only: the
  dashboard WebSocket streams never broadcast or replay it (PAN-6439); the
  Needs-you push service reads it from the event store directly.
- **Disposable.** It lives at `<workspace>/.overdeck/pipeline.jsonl`, beside
  `verification-latest.json`, and dies with the workspace. It is never written
  into a workspace that no longer exists.
- **Never fatal.** A write failure is logged and swallowed: an unwritable
  journal must not break the action that produced it.
- **Housekeeping entries.** `stack.*` entries record what Overdeck did to an
  issue's containers, not a pipeline step: `lastPipelineEntry` without a
  prefix, `lastPipelineStep`, and the Flywheel board's journal tail skip them,
  so a reclaim never hides the pipeline step before it.
- **Cached reads (PAN-6441).** `tryReadPipelineJournal` keeps each parsed
  journal in memory (at most 512 paths) and serves it while the file's mtime,
  size and inode are unchanged, so an append by any process is read fresh;
  `appendPipelineEntry` also drops its own path. Every read returns a fresh
  array. `lastPipelineEntry` answers a large (over 16 KB) uncached journal
  from its last 8 KB when the match is there, and otherwise reads the whole
  file. A missing journal (`ENOENT`) reads as `[]`; any other `stat` error
  (`EACCES`, `EIO`, `ENOTDIR`) reads as `null`, so fail-closed callers refuse
  to act (PAN-6482).

**Entry types and who writes them**

| Type | Written by |
| --- | --- |
| `verification.started` / `.passed` / `.failed` | `cloister/verification-runner.ts`, at the start and at every outcome return. `.failed` carries `failedCheck`, `cycleCount`, `summary`, and `stuck` / `undelivered` when set (PAN-5766); deacon-lite announces it |
| `verification.refused` (`reason`: `not-a-worktree` \| `wrong-branch` \| `git-failed`, `detail`, `fix`) | `cloister/workspace-worktree-check.ts` `refuseVerificationOutsideWorktree`, called by `runVerificationForIssue` before any sync, gate or head read when a repo root of the workspace is not its own worktree on the expected branch, or git could not read it (PAN-5932). No gate ran and no head was recorded; the refusal is announced, and deacon-lite does not retry it |
| `verification.deferred` (`failedCheck`, `reason`, `head`) | `cloister/deferred-verification.ts` `recordVerificationDeferral`, called by the runner when a required gate could not run because its container was down (`infraUnavailable`, PAN-5760); not a failure and not an attempt. `head` is the PR head identity, not the workspace head. The third review-door deferral in a row at one PR head stops the retries, and deacon-lite escalates it |
| `verification.deferral-escalated` (`cause`, `deferrals`, `deferredAt`, `failedCheck`, `reason`, `head`, `refusal`); counts only for the deferral its `deferredAt` names | deacon-lite (PAN-5762): `surfaceVerificationDeferrals` at the cap (`cause: 'cap'`), and `recoverStalledReviews` when the review route refused the retry `DEFERRAL_RETRY_REFUSAL_CAP` times (`cause: 'retry-refused'`, with the route's `refusal`). While no newer verification run or abort follows it, the issue's derived attention is `needs-you`; it is a phone-push edge |
| `verification.retry-refused` (`deferredAt`, `refusals` or `settled`, `refusal`) | deacon-lite's `recoverStalledReviews` (PAN-5762), when the review route refused its retry of the open deferral, or answered "already running" for a run that has not started (or for the deferring run still rebuilding past its grace, PAN-5766); `settled: true` when the route said no review is needed. Counts refusals across deacon restarts and is the durable retry cooldown |
| `verification.failed` (`failedCheck: 'test'`, `cycleCount`, `via: 'ci'`) | `cloister/ci-failure-feedback.ts`, when a `verification.tests: ci` project's CI test job is red on the PR head (once per head). It announces the failure itself, so deacon-lite skips it |
| `review.requested` | `startRequestReviewPipeline` — the one door the HTTP route, `pan review request`, `pan done` and the PR webhook all pass through; also reached over that same door by deacon-lite's `recoverUndispatchedReviews` (source `deacon-lite`), re-requesting a review a dashboard restart left undispatched, and by the conflict-repair review backstop (source `conflict-repair`) |
| `review.started` (`runId`, `before: 'verification'`) | `cloister/early-review.ts`, before a reviewer starts beside verification (PAN-7335) |
| `review.verdict-held` (`status`, `runId`, `notes`, `callerId`) | `pan admin specialists done review`, when the verification of the commit is not decided yet (PAN-7335) |
| `review.reminded` (`runId`, `reviewer`, `idleMinutes`) | deacon-lite's `remindReviewersWithoutVerdict`, before it reminds a reviewer that stopped without a verdict (PAN-7335) |
| `review.dispatched` | `cloister/review-convoy.ts` `launchConvoyReviewers`, once reviewers exist |
| `review.redispatched` | deacon-lite's `recoverStalledReviews` |
| `review.verdict` | `pan admin specialists done review`, once the verdict reaches the forge |
| `review.verdict-deferred` | `pan admin specialists done review`, when recording the verdict hits a transient forge failure (PAN-4263) |
| `review.verdict-replay-gave-up` | deacon-lite's `recoverStalledReviews`, when a deferred verdict's replay stops: `superseded`, `cap` or `failed` |
| `review.stalled` | deacon-lite's `recoverSilentReviewers`, before it re-dispatches a silent reviewer (`data.reviewer`, `runId`, `paneState`, `silentForMs`) |
| `review.stall-escalated` | deacon-lite's `recoverSilentReviewers`, when a re-dispatched reviewer fails again or the re-dispatch itself fails; the issue needs you (`data.reviewer`, `runId`, `paneState`, `reason`) |
| `review.resume-declined` | `cloister/verification-resume-dispatch.ts` `confirmResumedDispatch`, when a request boot adoption resumed (PAN-4622) reaches dispatch with a moved head or a dirty or unreadable tree; nothing was pushed or dispatched (`data.reason`, `data.head`), and `recoverUndispatchedReviews` re-requests it like an undispatched `verification.passed` |
| `review.budget-refused` | `cloister/owed-review.ts` `recordOwedReview`, when a hard budget refused the reviewers of a requested, forced, restarted or approved review or of a move to In Review (PAN-7866); nobody was started or stopped (`data.reason`, `data.head`, and `data.force` and `data.reviewMode` when the request had them). `recoverUndispatchedReviews` asks for it again once the budget allows it |
| `review.skipped-merged` | `cloister/review-merged-skip.ts` `recordReviewSkippedAsMerged`, when the review-request door's dispatch was refused because the branch's PR is merged and the branch carries no open follow-up PR (PAN-5851); the owed dispatch is cleared (`data.reason`). Terminal: no deacon-lite routine re-requests it |
| `review.dispatch-failed` | `cloister/review-dispatch-failure.ts` `recordReviewDispatchFailure`, when the terminal backend rejected a review kickoff outright (`invalid_request`, e.g. a lone surrogate on the wire); the issue needs you (`data.reviewer`, `data.error`) — there was never a reviewer to recover, so no deacon-lite routine re-dispatches it. Also `recordReviewPipelineFailure` (source `request-review`, PAN-5619), when the background review-request pipeline (verify, push, dispatch) throws (`data.error`, `data.head`); deacon-lite re-requests it once, and a second failure with the same error at the same head needs you and is not retried. With `data.noAnswer` (PAN-7593: the forge did not answer the push or the look for the pull request) it is retried each time, and `data.nextTryAt` says about when; nobody has to act, so it never needs you. Also `conflict-gate.ts` (source `conflict-gate`, PAN-5619), when a confirmed conflict has no resolver because the workspace has no xBRIEF; never retried |
| `merge.attempted` | the MERGE door in `routes/workspaces/merge-ops.ts`, once the merge holds the project's merge slot |
| `merge.failed` | merge-ops' own `setStatus`, the single funnel every failing exit of `triggerMerge` passes through (`data.reason`, `head`, `prUrl`; `refusal: 'workflow-files'` with `files` when GitHub does not let Overdeck write a workflow file, `refusal: 'unreviewed-workspace'` when the workspace is not at the reviewed head, PAN-8279), and `journalQueueDrop` for a dropped queue entry |
| `merge.retrying` | `cloister/merge-retry.ts`, once per wait for a reason that passes by itself (`data.passing`, `since`, `where`); `settled: true` ends the wait when the gate answered. Notifies nobody (PAN-7580) |
| `merge.repair-requested` | `cloister/merge-refusal-repair.ts`, when the agent was asked to merge `main` because of a workflow file, or to settle a workspace that is not at the reviewed head (PAN-8279), once per head (`data.head`, `agentId`). Notifies nobody |
| `merge.refusal-escalated` | the same module, once per refusal that needs a person: no agent can be reached, or nothing moved for 45 minutes (`data.head`, `reason`). See [When GitHub refuses a merge](MERGE-WORKFLOW.md#when-github-refuses-a-merge-pan-7580) |
| `merge.completed` | `cloister/merge-agent.ts` `postMergeLifecycle`, right after the forge answers "merged" (for a non-GitHub-tracked issue merged by hand, the lifecycle is started by the out-of-band merge sweep, PAN-5967). `data.checksPassedAt` (epoch ms, PAN-7616) is when the last check of the merged head ended; it is left out when the check rows could not be read, and it never holds up the merge. The step times of an issue read it ([Issue times](DASHBOARD-ARCHITECTURE.md#issue-times-pan-7616)) |
| `review.stale-approval-rerequested` | `dashboard/server/services/stale-approval-rereview.ts`, when the auto-merge scheduler asked the guarded review door for a head whose approval is stale, once per head, written only when the door answered `started` or `already-running` (`data.head`, `data.outcome`, PAN-4772) |
| `feedback.held` | `cloister/coderabbit-feedback.ts` holds a review during verification or review (`data.kind` = `coderabbit`, `dedupKey`, `reason`, `repo`, `prNumber`, `reviewId`, `reviewUrl`, `threads`). This is not a pipeline step. `lastPipelineStep` and `lastPipelineEntry` skip it. |
| `feedback.delivered` / `feedback.skipped` | `cloister/feedback-delivery-record.ts`, from the review and UAT relays (kind `review`, `uat`) and the CodeRabbit relay `cloister/coderabbit-feedback.ts` (kind `coderabbit`, keyed per CodeRabbit review; it writes `feedback.delivered`, carrying `stage`, `repo`, `prNumber`, `reviewId`, `reviewUrl` and `threads`) (`data.kind`, `dedupKey`, `agentId`) |
| `feedback.undelivered` | `cloister/feedback-delivery-record.ts` `recordFeedbackUndelivered`, from the review relay `cloister/review-verdict-feedback.ts` and `pan admin specialists done` (kind `review`, PAN-6190) on every branch that leaves the work agent untold, and from the CodeRabbit relay with the same review details and `stage` as delivery (`data.kind`, `dedupKey` when the relay had one, `reason`). PAN-7274: also from the browser-test relay (kind `uat`) and the CI relay (kind `ci`, with `head` and `prNumber`); those two are not a pipeline step, because a review of the same head can still run. `ownRow: true` marks an entry whose reporter raises a row that asks for something else |
| `feedback.waiting` | `cloister/feedback-delivery-record.ts` `recordFeedbackWaiting`, from the review, UAT, CodeRabbit, verification, CI and merge-conflict relays, and from the conflict-repair patrol, when the resolver answers that the start waits for memory (`data.kind`, `dedupKey`, `message`, `reason`, and what the relay journals with a delivery). Of the kinds `ci`, `uat`, `verification` and `conflict` it is not a pipeline step (PAN-8472) |
| `feedback.followup_filed` | `cloister/advisory-followup.ts` `fileAdvisoryFollowups`, from the post-merge kick or the deacon-lite patrol, once per delivery key with unsettled threads (`data.kind`, `dedupKey`, `issueNumber`, `issueUrl`, `repo`, `prNumber`, `threads`, `recovered`) |
| `feedback.followup_failed` | the same function, when filing failed and Needs-you was raised (`data.kind`, `dedupKey`, `reason`) |
| `feedback.followup_settled` | the same function, when all threads of a delivery were settled (`data.kind`, `dedupKey`). This is not a pipeline step. |
| `conflict.repair-requested` | `cloister/conflict-repair.ts` `tickConflictRepair`, once the sync-main repair for a merge-ready but conflicting head (`data.head`) was delivered, with `data.staleApproval: true` when the approval stood at an older head (PAN-4467) |
| `conflict.repair-escalated` | `cloister/conflict-repair.ts` `tickConflictRepair`, when that head still conflicts after the 45-minute grace or its work agent cannot be reached (`data.head`, `data.reason`) |
| `blocked.declared` | `pan task block <issue> <item> --on <ref>...` (source `pan-task-block`), with `data.item` and canonical `data.blockers` |
| `blocked.woken` | `cloister/blocker-wake.ts` `tickBlockerWake`, once per declaration when all its blockers merged (`data.item`, `data.declaredAt`, `data.outcome`: `delivered` \| `unreachable`) |
| `handoff.requested` | `completePlanningForIssue`, just before the auto-start spawn POST (`data.requestedAt`, `nextRetryAt`, `reason: 'interrupted'`), so a request that dies with the dashboard is resumed (PAN-5498) |
| `handoff.deferred` | `completePlanningForIssue` (`overdeck/planning-promotion.ts`), when a spawn guardrail or a stack-unhealthy answer (`reason: 'guardrails'` \| `'stack-unhealthy'`) refused the auto-start |
| `handoff.retried` / `.abandoned` | deacon-lite's `retryDeferredHandoffs`, on each retry and when it stops; also `completePlanningForIssue` (`.abandoned`, `outcome: 'failed'`) when the auto-start failed in a way no wait fixes |
| `handoff.started` | `completePlanningForIssue`, when the auto-start is accepted; also deacon-lite's `retryDeferredHandoffs`, when a deferred retry is accepted |
| `planning.finalized` | `completePlanningForIssue` (`overdeck/planning-promotion.ts`), right after the `planning.sync` completed event of a successful finalize (source `complete-planning`, `data.agentId`); read by `plannerHasHandedOff` so a finalized planner raises no turn-end Needs-you item; not a pipeline step, so `lastPipelineStep` / `lastPipelineEntry` skip it (PAN-6144) |
| `operator.decision-requested` | `pan ask` (`src/cli/commands/ask.ts`), when a work agent needs an operator decision |
| `operator.decision-answered` | the dashboard answer route, a delivered dashboard message, or a delivered `pan tell` to the asking agent |
| `operator.decision-withdrawn` | `pan ask --withdraw` |
| `stack.reclaimed` | `services/stack-reclaim-service.ts`, just before it stops a parked issue's containers for a starved gate queue (source `stack-reclaim`; `data.containers`, `containerIds`, `services`, `composeProject`, `memoryBytes`, `reason: 'gate-starvation'`, `episodeSince`, `head { gateName, issueId? }`) (PAN-5623) |
| `stack.restored` | `workspace/stack-restore.ts` `restoreReclaimedStack`, after it starts the reclaimed containers again (source `stack-restore:<trigger>`; trigger `turn` from the reclaim service, `spawn` from `workspace-stack-spawn-gate.ts` and the spawn route, `verification` from `verification-runner.ts`; `data.containers`, `started`, `alreadyRunning`, `missing`, `refused`, `trigger`, `reclaimedAt`; `recreated: true` when the stack had no container left and was created again, PAN-8174) (PAN-5623) |
| `workspace.adopted` | `cloister/pr-workspace-adoption.ts` `adoptPrWorkspace`, after it creates the pipeline workspace on an outside PR's head (`data.prNumber`, `headSha`, `repo`) |
| `workspace.adoption-failed` | the same function and `preflightPrAdoption`, at the moment of every refusal once the owning project is known (PAN-5932), in the canonical workspace path, creating a metadata-only directory there when no workspace exists; also `cloister/pr-adoption-review.ts` when the review does not start after a successful adoption (`data.reason`, `detail`, `fix`) |
| `members.adopted` | `workspace-manager/member-adopt.ts` `adoptIssueMemberPrs`, in the home workspace after it adopts existing PRs as members of a spanning issue (`data.members`: `key`, `prNumber`, `branch`, `headSha`); the out-of-band merge sweep accepts it where it otherwise needs `review.requested`, so PRs merged on their forges close the issue (PAN-6983) |
| `workspace.synced-to-pr-head` | `cloister/workspace-pr-head-sync.ts` `syncWorkspaceRootsToPrHead`, at the start of a verification run that moved a repo root to its PR head (`data.branch`, `from`, `to`, `mode` `fast-forward` or `reset`, and `repo` for a polyrepo root) |

`pan show <id>` prints the last six entries under the derived state; `--json`
carries the whole journal.

### Work agent not started (PAN-4399)

`work-start-state.ts` (`lib/overdeck/`) derives a `workStart` read from an
issue's `handoff.*` journal, but only when the derived issue state has no PR
and no live pane — the moment either exists, the terminal backend or the
forge already tells that story better. `WORK_START_GRACE_MS` (10 minutes) is
the one tunable: a `handoff.deferred`/`.retried` entry reads as
`status: 'retrying'`, except a `handoff.retried` with `reason:
'stack-unhealthy'`, which reads as `status: 'not-started'` (Needs-you, "auto-start
failed: <error>, retrying at HH:MM") after the first failed retry instead of
after the two-hour window (PAN-6748), while the retries go on (a retry's own
`skipReason: 'stack-unhealthy'` counts too, for a hand-off that began
`interrupted`); a `handoff.abandoned` with `outcome: 'gave-up'` (the retries
ran out) or `outcome: 'failed'` (a refusal no wait fixes, for example
uncommitted files; PAN-7729) reads as `status: 'not-started'`, and one with
`outcome: 'stood-down'` reads as nothing; and an accepted `handoff.started` reads as
`not-started` only once it is older than the grace window with still no live
work agent — inside the window it reads as nothing at all, since the spawn
may simply not have produced a pane yet. A real accepted spawn is never
misread as "never started": `pan start` writes the work agent's own
`startedAt` before the `/api/agents` route answers, so `handoff.started` is
journaled after a successful launch already happened. Both writers
(`completePlanningForIssue` and deacon-lite's `retryDeferredHandoffs`) stamp
`data.requestedAt` right before the spawn call, and `deriveWorkStart`
compares the work agent's `startedAt` against that instead of the entry's own
`at` — the one field that is guaranteed to precede a real start. An open
issue only: a closed issue never carries a `workStart` or the
`work-not-started` attention, whatever its journal says. `deriveIssueState`
(FR-6) promotes a `not-started` workStart to `attention: 'work-not-started'`
when nothing else already claimed the attention slot (`needs-you` and
`api-error` still outrank it). While the Deacon is frozen (PAN-4210) the last
journal entry still carries `data.deaconPaused: true`, which `deriveWorkStart`
surfaces as `held: true` on a `retrying` read — the badge and subline say
"held", not "retrying", since nothing is actually being retried.

A second `pan start <id>` is the standard recovery for a work agent that never started. It is
safe to run while the first start is still launching: the second start finds the agent's start
claim or its live pane, prints "already running" and exits 0, and it never stops the first agent
(PAN-5243; see "One start per agent at a time" in [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md)).

The note of a left-list row says "Work agent not started" (a `not-started`
workStart), "Work start retrying" (a `retrying`, unheld one), or "Work start
held" (a `retrying`, `held` one) beside the word of the issue
(`issueStateNote`, `lib/issueStateWords.ts`). Command Deck groups `work-not-started` into Needs-you with a
subline naming the recorded error. The "Start work" card in the Needs-you
strip's **Planned, not started** group (`NeedsYouStrip.tsx`) shows the same "Work
agent not started" label and error text in place of the generic "Planned, not
started" card, with its existing Start work button (`POST /api/agents`) unchanged.

The Jira and GitHub status comments say the same to people in the tracker
(PAN-7729). When a started run has no pull request and no running agent, the
mirror reads the journal itself (`workStartNoticeOf` in
`services/delegation-agents.ts`), because no `handoff.*` entry refreshes the
cached derived state. The comment says that the agent did not start, waits, or
is held by paused automatic starts, and never prints the recorded error. While
a start that the intake launched has not exited, it says `starting`.

### Work agent never started: pane up, kickoff lost (PAN-6792)

`spawnAgent` pastes the kickoff into the new pane and presses Enter from the
`pan start` process. Before PAN-6800 the dashboard started that process as a
plain `detached` child (`composer-commands/detached.ts`), which left it in the
dashboard's transient systemd unit (`systemd-run` in
`cli/commands/restart.ts`, default `KillMode=control-group`). A dashboard
reload that SIGKILLed the unit therefore killed a spawn in progress. If the
kill landed between the paste and Enter, the pane stayed up with the kickoff
unsent in the input box, and `state.json` stayed at `status: starting` with
`kickoffDelivered: false`. PAN-6476 sat like that for 14 hours while every
health read called it healthy. The settle routine leaves such an agent alone
because its pane is live, and the crash routine leaves it alone because it is
not dead.

**PAN-6800 removes the cause.** When the dashboard runs inside a systemd
user-manager service on Linux (its own `/proc/self/cgroup` ends in
`user@<uid>.service/…/<unit>.service`), `launchPanCommandDetached` starts each
`pan start`, `pan plan` and delegated worker in its own transient scope:
`systemd-run --user --scope --unit overdeck-spawn-<agent>-<activity>-<nonce>.scope`
(`panCliInvocation` in `src/lib/pan-cli-invocation.ts`). In scope mode
systemd-run execs the CLI in place, so the pid, exit code, environment and
`spawn.log` descriptors stay the CLI's own, and the `spawned` lifecycle entry
records the scope name. A reload that stops the dashboard unit no longer
reaches the spawn. If `systemd-run` cannot be started at all, the launcher
logs `agent.work_spawn_scope_unavailable` and spawns without the scope.
`OVERDECK_SPAWN_SYSTEMD_SCOPE=0` turns the scope off and `=1` forces it. The
never-started detection below stays as the backstop for any other launcher
death.

`src/lib/agents/never-started.ts` names this state. A work or strike agent
is **never started** when all of these hold:

- `kickoffDelivered` is `false` and the status is `starting` or `running`;
- `NEVER_STARTED_AFTER_MS` (5 minutes) has passed since the latest of
  `startedAt`, `launchStartedAt` and `lastResumeAt`. That is longer than the
  spawn's own two transcript-confirmed kickoff attempts take;
- no start claim says a launch is still in flight (`isAgentStartInFlight`),
  so a slow but live launcher is never raced;
- no session transcript was written since that launch
  (`hasTranscriptSince`). It resolves the transcript with `resolveJsonlPath`,
  the same check that logs `transcript resolution: failed` in the agent's
  `lifecycle.log`. The resolver falls back to an older session's file when
  the current one is missing, so a file older than the launch does not
  count. The harness writes the transcript on the first turn.

Three readers use it:

- `pan show <id> --health` (`pingAgent` in `src/lib/health.ts`) reports
  `NEVER-STARTED` with the reason, before the activity checks. It never
  increments `consecutiveFailures`, so the health daemon's stop-and-recover
  path never races the deacon's resubmit.
- `GET /api/health/agents` (the dashboard Health page) asks for the verdict
  for each live `starting` work or strike agent, reading `kickoffDelivered`
  from its `state.json`, and passes it to the classifier
  (`src/lib/agents/health.ts`, input `neverStarted`). The agent is reported
  `stalled` with reason `agent.kickoff.never_started`. The classifier stays
  pure: it never reads the start claim or the transcript itself.
- Deacon-lite's `recoverNeverStartedWorkAgents` (routine 15) repairs it. It
  skips an agent whose pane is not in the backend inventory, and one that is
  paused, troubled or stopped by the operator. Then it reads the pane before
  it types anything:
  - A menu or permission prompt is on screen: it presses nothing.
  - The kickoff is still in the input box (Claude Code shows
    `[Pasted text #1 +N lines]`): it presses Enter and waits up to 30 s for
    the transcript, the same ceiling the spawn's own kickoff confirmation
    uses. If the kickoff is still in the box after that, it presses Enter
    once more. If the box has cleared, the turn is under way, so it never
    presses again and waits one more 30 s window for a late transcript. It
    never pastes a second copy.
  - The input box is empty: it delivers `initial-prompt.md` again through
    `deliverInitialPromptWithRetry`, which confirms the turn itself.
  - It cannot find the input box, or cannot read the pane: it types nothing.

  On success it sets `kickoffDelivered: true` and moves a `starting` row to
  `running`. On failure it raises one Needs-you item that names the reason
  and suggests `pan tell <agent>` or the terminal.

### Which pull request belongs to an issue (PAN-6285)

A PR belongs to an issue by its branch name (`feature/<issue>`, `strike/<issue>`,
`bypass/<issue>`) only when its head branch is in the project's own repository.
A PR from a fork starts nothing: no tracker move, verification, push, review,
adoption, CI feedback or post-merge cleanup. The webhook logs one line and
stops. A PR whose fork was deleted counts as a fork's.

`src/lib/pr-head-repository.ts` holds the rule. A reader that takes a pull request
from a list or an event by its branch name uses it (`gh pr view <branch>` needs
nothing, because `gh` itself matches only the repository's own branch there):

- **Webhooks and REST rows** use `isOwnRepository`, which compares the head
  repository with the event's or the row's base repository, by id, or by full
  name in any case when one side has no id.
- **`gh pr list` reads** use `ownRepositoryRows` on `isCrossRepository`. `--head`
  matches forks too, so a reader asks for that field, names the repository with
  `--repo`, lists more than one row and filters before it picks. The shared
  listing (`overdeck/pr-listing.ts`) filters once for everything built on it.
- **GitLab listings** use `ownProjectMergeRequests` in the same way.

The comparison is with the repository the PR was read from, so a project whose
tracked repository is itself a fork works like any other. An operator's explicit
adoption of a PR into a spanning issue (PAN-6983) is a decision, not a name
match: it accepts any branch name in that member's own repository.

A PR that moves between draft and ready asks for a review each time. Those
requests pass the breaker of `POST /api/review/:issueId/request`
(`cloister/review-request-breaker.ts`): both share one count of 25 spawned
reviews per issue and process. Past it, the webhook starts nothing, and only the
dashboard's Request review starts another one.

### A PR opened outside a pipeline workspace (PAN-4605)

The review pipeline runs in the issue's `workspaces/feature-<issue>` worktree.
A PR pushed from anywhere else, usually a supervised `pan handoff --cwd`
worktree, used to get `no-workspace` from the review starter and nothing
else: it was never verified or reviewed, and nobody was told. Now the
webhook (`handlePullRequest` in `src/lib/webhook-handlers.ts`) hands that PR
to `adoptPrAndStartReview` (`cloister/pr-adoption-review.ts`), which adopts
the branch into a pipeline workspace and then starts the review.

An adopted PR usually has no xBRIEF, so verification skips the plan checklist
for it (PAN-4786) and still runs typecheck, lint and tests; the review judges
the PR against the issue's acceptance criteria. See step 12 above.

Review dispatch for an adopted PR needs no xBRIEF either (PAN-5619). Three
rules keep it from stalling:

- **Verification reuses a result only at the PR head.** The handoff agent
  keeps pushing from its own worktree, so the pipeline workspace falls behind
  the PR. Before the supervisor reuses an earlier result (an unconsumed
  result, or a pass whose review dispatch is still owed), it moves the
  workspace to the PR head with the PAN-4810 rule (`syncWorkspaceRootsToPrHead`):
  fast-forward when behind, reset when the only local-only commits are machine
  merges, refuse when the tree is dirty or both sides have real commits. A
  fast-forward is not refused when the only uncommitted change is the issue's
  own continue file (PAN-5925): `merge --ff-only` keeps that change, and
  refuses by itself if the incoming commits touch the file. A reset still
  refuses it, because a reset would discard it. A
  moved head is a new head, so the gates run on it. A refusal reuses nothing:
  a fresh run reports it as a failed `sync-target-branch` check. The move
  never runs while a worker is still verifying (no result on disk yet).
  Before this, a stale workspace "passed" on its own old head, and the push
  of that head was refused as a non-fast-forward.
- **The conflict gate spawns no resolver it cannot spawn.** Its resolver is a
  work agent, and a work agent needs an xBRIEF. For a workspace with no
  xBRIEF the gate stays gated and spawns nothing, and the reason tells you to
  merge `origin/main` into the PR branch, push, and run
  `pan review request <id>`. A confirmed conflict is journaled as
  `review.dispatch-failed` (source `conflict-gate`); a probe that could not
  answer is not. Before this, the spawn threw the xBRIEF guard error out of
  the review dispatch on every retry, after rebuilding the workspace stack.
- **A failed review pipeline is journaled.** See the `review.dispatch-failed`
  row in the journal table and deacon-lite step 5.

Adoption (`cloister/pr-workspace-adoption.ts`) takes only the exact branch
`feature/<issue>` (case-sensitive) and only at the head the PR reports. A
PR with no head commit in the payload is refused (`head-unknown`). Every
check runs in git before `createWorkspace`, in this order:

1. Fetch `+refs/heads/<branch>:refs/remotes/origin/<branch>` and compare the
   fetched ref to the PR head. A mismatch refuses (`head-moved`).
2. Run `git worktree prune`, then refuse when another worktree has the branch
   checked out (`checked-out-elsewhere`).
3. Reconcile the local branch. When it is absent, create it at the verified
   remote ref with tracking. When it equals the PR head, use it. When it is a
   strict ancestor, fast-forward it with a compare-and-swap `git update-ref`.
   Otherwise refuse (`local-branch-diverged`), because it may hold unpushed
   work.
4. Create the workspace, then assert that its HEAD and current branch match
   the PR (`workspace-head-mismatch`).

Adoption never pushes, forces, deletes a branch or removes a worktree, and it
removes nothing after a mismatch: `removeWorktree` and `removeWorkspace` run
`git branch -D`, which would destroy unpushed commits. Polyrepo projects are
refused (`polyrepo`); the fix tells the operator to run
`pan workspace create <ID>` by hand. Adoption is coalesced per issue, so an
`opened` and `ready_for_review` pair, a redelivery, or `pan review request`
racing the webhook share one attempt. `createWorktree` also fetches the
feature branch before it decides whether the branch exists, so
`pan workspace create` checks out an existing remote branch instead of
cutting a same-named branch from `main`.

The derived attention `pr-outside-pipeline` makes a refusal visible. It holds
while an open, non-draft PR on the exact pipeline branch exists for an open
issue and either no pipeline workspace exists or the workspace journal's last
entry is `workspace.adoption-failed`. It carries
`prOutsidePipeline: { prNumber, fix, worktreePath? }`
(`overdeck/pr-outside-pipeline.ts`). It outranks `stuck` and `work-not-started`;
`needs-you` and `api-error` still outrank it. Once a workspace exists, a
later `review.requested` in its journal clears it. The fix has two forms. When another worktree holds the branch:
"PR #<n> (<branch>) is checked out in <path>, so Overdeck cannot create the
pipeline workspace … Push any unpushed commits on <branch>, run
`git -C <path> switch --detach` (the branch and the worktree stay), then
`pan review request <ID>`." Otherwise: "PR #<n> (<branch>) was opened outside
a pipeline workspace … Run `pan review request <ID>` to adopt the branch into
a workspace and start verification." Each refusal is also announced once on
the activity stream, and (PAN-4785) commented on the PR once per reason and
head in a process, under the marker
`<!-- overdeck-adoption-refused reason=<reason> sha=<head> -->`.

PAN-5932: every refusal once the owning project is known is also journaled as
`workspace.adoption-failed`, at the moment of the refusal, in the canonical
`workspaces/feature-<issue>` path. When no workspace exists, the entry creates
a metadata-only directory (`.overdeck/` only) to hold it. Nothing treats that
directory as a workspace: the review door answers `no-workspace`, the request
route sends it to adoption, and `workspaceNeedsSetup` answers true, so
adoption, `pan workspace create` and `pan start` all call `createWorkspace`,
which stages the metadata around the new worktree. The entry survives, so a
workspace created later by any of them still gets the PAN-4786 no-plan
exemption. Refusals before a project is known (`not-feature-branch`,
`head-unknown`, `no-project`) have nowhere to journal; the PR comment is their
durable record. Verification itself refuses any workspace whose repo roots are
not their own worktrees on the expected branch (`verification.refused`), so a
metadata-only directory can never be verified against the primary checkout's
HEAD, and `snapshotWorkspaceHeads` skips a repo root with no `.git` entry, so
no head anchor is ever read through an enclosing repository. A worktree on the
wrong branch or a detached HEAD gets a `git switch` fix instead, and a git call
that fails for any other reason than "not a git repository" (a timeout, a
corrupt index) is reported as "could not read the workspace (git failed: …)".
The review doors refuse the same way before they touch the workspace or the
tracker: `/trigger` (the dashboard's Request review and Review again) sends a
missing or metadata-only workspace to `answerMissingWorkspace` like
`/request` does, and both `/trigger` and the forced re-review of an approved
PR, which dispatches with no verification of its own, answer 409 from
`worktreeDoorRefusal` for a workspace that fails the check. A failing
`git worktree prune` or `list` during adoption is journaled
(`reason: 'worktree-list-failed'`) before the error reaches the caller. The webhook calls `refreshIssuePullRequestStateNow` on
`opened`, `reopened`, `ready_for_review` and `closed`, so the cached PR
listing does not hide a just-opened PR for five minutes.

`pan review request` adopts too. The `/api/review/:issueId/request` route
asks `answerMissingWorkspace` right after it reads the derived state, before
the approved-head force and nudge shortcuts and `requestReviewGuarded`. With
no workspace and an open pipeline-branch PR it first runs the adoption
preflight (PAN-4785, `preflightPrAdoption`): the checks that need no network
(pipeline branch, known head, owning non-polyrepo project, and the branch not
checked out in another worktree). When the preflight refuses, the route
answers 409 with the reason as `error`, the fix as `hint`, and `reason` and
`worktreePath`, so `pan review request` exits 1 naming the worktree instead of
reporting "queued". Otherwise it starts adoption in the background and answers
202. Adoption runs the same preflight first, so a branch held elsewhere is
refused before any fetch. A forge failure answers 503, never "no PR". With
no PR it answers 400 with a hint to run `pan start` or
`pan workspace create`. A merged issue skips the check.

The route asks `answerAdoptionInFlight` first (PAN-4995). While an adoption
for the issue is in flight, the route answers 202 with `adopting: true` and
starts nothing; the adoption starts the review itself when it finishes.
"The worktree exists" does not mean "ready to verify": adoption creates the
worktree before its final head check, and a verification started in that
window can merge `origin/main` into the workspace, moving its head and making
adoption refuse with `workspace-head-mismatch`. Adoption's head check stays
exact.

#### A worktree `pan start` did not create (PAN-7003)

Adoption moves a `feature/<issue>` branch into a pipeline workspace. Work built
in an ordinary worktree, on a branch named by the team's convention
(`<KEY>-<n>-<slug>`), stays where it is instead:
`pan review request <id> --workspace <abs-path> [--branch <name>]` records the
worktree, and every later review of the issue reads it.

- **The record.** The home entry of the issue's membership record
  (`<OVERDECK_HOME>/issue-members/<issue>.json`) gets `branch` and
  `reviewWorktree`. It stores no status. `external-review-worktree.ts` checks
  and writes it; `externalReviewCheckout` and `reviewBranchFor`
  (`issue-members.ts`) read it. `resolveProjectReposForIssue` answers with the
  recorded branch, so verification, push, merge set and forge lookups follow.
- **Two paths, on purpose.** The review path asks `getReviewWorkspacePath`,
  `resolveReviewTarget` or the route's `reviewWorkspaceInfo`. Everything that
  merges, cleans or deletes keeps asking `getIssueWorkspacePath` and never sees
  the external folder. `spawnReviewRoleForIssue`, the one door every dispatcher
  passes, replaces the workspace and branch its caller derived from the issue id;
  `dispatchTestAgentAndNotify` does the same for the test role.
- **The checks** run on every request and every dispatch, against
  `git worktree list` of the registered checkout, never against the folder's own
  `.git`: absolute path, existing folder, a worktree of the registered
  repository, not the primary checkout, not under a project's `workspaces/`, on
  a plain branch that is not the target branch or another issue's. A refusal
  answers 409 with `error`, `hint` and `reason`.
- **Who may name one.** `workspace` and `branch` in the request body need
  the credential that attaching a member project needs (`membersMutationCaller`):
  the operator, or a conversation of the issue's own project. An agent token, the
  Flywheel and an agent-fenced machine link get 403, and the forwarded `review request` verb
  does not pass the flags.
- **Overdeck does not own the folder.** Verification runs with
  `syncTargetBranch: false` (no merge of the target branch, no reset to the PR
  head), skips the plan checklist and the acceptance-criteria check, which
  `pan task` cannot tick there (the review judges the
  criteria, which `externalReviewPlanPath` finds by issue id: on the branch, then in
  the pipeline workspace, then on the main checkout), and
  installs packages without writing a lockfile. The conflict gate names the fix
  and starts no resolver. `isExternalReviewWorktree` guards
  `findAllWorkspacePaths` (teardown), `removeWorkspaceDirectory`, the handoff
  worktree cleanup, `pan hygiene` and `pan lane reap`. `isAdoptedBranch` keeps the
  recorded branch and the issue's own `feature/<issue>`. Work agents are refused
  through `adoptedBranchWorkRefusal`.
- **The pull request.** After the push, the request finds or opens the branch's
  PR, because nobody ran `pan done`. With no PR the reviewer is not dispatched.
- **Merge is refused** (`externalMergeRefusal`) in `evaluateIssueMergeGate`,
  `evaluateConflictRepairGate` and `isAutoMergeEligible`: the merge doors write in
  the pipeline workspace. The PR is merged on the forge (follow-up: #7097).
- **Webhooks** match a PR to an issue by its pipeline branch name, so a push to
  such a branch starts no re-review. Deacon-lite does walk the recorded worktrees
  to recover a stalled or undispatched review and to announce a failed or
  deferred verification.

#### A follow-up pull request (PAN-7222)

`feature/<issue>-<anything>` is a follow-up of the issue. When such a pull
request is opened, reopened or marked ready, the webhook gives it to
`handleOutsidePr` (`cloister/follow-up-pr.ts`). For an open issue it records the
worktree that holds the branch, as `pan review request --workspace` does, starts
the review, and tells the conversation there to keep the worktree on the branch.
So everything above applies: the review reads that worktree,
and the merge happens on the forge.

- **After the first merge.** The merged-PR guard of every dispatch
  (`shouldSkipDispatchAsMerged`) judges the branch under review
  (`reviewBranchFor`), so a merged `feature/<issue>` does not stop the review of
  its follow-up.
- **Two open pull requests of one issue.** The record holds one worktree, so
  they are reviewed one after the other: the one under review goes on, then
  `feature/<issue>`, then the follow-ups by number. Each waiting one is told which
  one it waits for (`ownPrWaits` for `feature/<issue>`). When a pull request of the
  issue is merged or closed, `startNextFollowUp` removes its record and starts the
  next one. After a merge that happens when the post-merge lifecycle has ended,
  because it closes the agents of the issue.
- **Unfinished work of the issue itself.** While a worktree is recorded, no agent
  of Overdeck works on the issue. So a webhook never records one while the issue
  has a workspace on `feature/<issue>` without a merged pull request; the
  follow-up is refused and the message says what decides it.
- **A recorded worktree counts first.** `pan review request --workspace` takes any
  branch, so a pull request from a recorded worktree is under review, whatever its
  branch is called.
- **No review possible.** The issue is closed, the branch names no issue, no
  worktree holds the branch, the branch name is not plain, the issue has unfinished
  work, or the worktree fails a check above. The live conversation in the worktree
  gets a message, the pull request a comment, and the activity feed an entry, each
  with the reason and the commands. The comment names no local path. The entry is a
  "Needs you" when no conversation was reached. It is said once per head.
- **Whose pull request.** A branch without an issue counts only when a worktree
  of this machine holds it. Others, forks and drafts are left alone.
- **`pan pr wait --until review`** and `wait_pull_request` ask `noReviewComing`,
  the same judgement, and end with `no-review-coming` and that text.
- All of this starts from webhooks. An event that arrives while the dashboard is
  down is not made up for; `pan pr wait` still answers.

#### Who gets the feedback of such a pull request (PAN-7222)

`resolveIssueFeedbackTarget` serves verdicts, red checks and conflicts. When the
issue has no work agent and no live conversation, it reads the
`Overdeck-Conversation` trailers of the branch's own commits
(`cloister/feedback-commit-author.ts`), newest first, and answers the first live
conversation. When all are gone it asks who started them, up to five steps. A
trailer is only text in a commit, so a conversation of another project is never
an answer. With nobody left it is a "Needs you", as before.

Command Deck groups the attention into Needs you with the subline
"review never started — <fix>" and the state badge "Review never started",
whose tooltip is the fix. `pan show <id>` prints the fix on a `fix` line, and
`--json` carries `prOutsidePipeline`.

When a conversation linked to the issue runs in the worktree that holds the
branch, and its terminal reports `working` or its transcript changed in the
last 30 minutes, `prOutsidePipeline.workingConversation` names it (PAN-6824). The fix then says
to let it finish, no attention is derived, and the badge reads "In a
conversation". A conversation that is open but idle keeps the attention and
the commands, and the fix says to check that conversation first.

On the Pipeline page, a review-lane row with an outside PR reads `PR OUTSIDE
PIPELINE`; with no agent, the issue drawer's Conversation tab shows the fix,
above the transcript when a linked conversation is idle or ended (PAN-5934,
PAN-6829). A draft PR never qualifies for `pr-outside-pipeline`: widening it
to drafts would push every draft into Needs you, and the fix text
(`pan review request`) fails on a draft anyway. Instead a draft's row reads
`DRAFT PR`, and the drawer tells the operator to mark it ready for review
(`gh pr ready <n>` on GitHub) and then run `pan review request <ID>`.
`DerivedPrState.isDraft` is present only when the forge reports the PR as a
draft.

## Operator decisions (PAN-4383)

A work agent that cannot continue without an operator decision runs
`pan ask <ISSUE> "<question>" --option <a> --option <b> [--context <text>]`.
The verb needs 2 to 4 non-empty options and exits 1 otherwise. It appends one
`operator.decision-requested` entry to the issue's pipeline journal, recording
the question, the options and the asking agent's id. `pan ask <ISSUE> --withdraw`
appends `operator.decision-withdrawn` for the open request and exits 1 when
there is none.

The dashboard's answer dialog renders the question and `--context` as
markdown, in separate blocks: the question first, then the options, then the
context under an "Agent's notes" label. The pending question carries the
context as its own optional `context` field. The other answer surfaces (the
question card and the phone Needs-you list) show the
context as plain text under the question; summary surfaces (the Needs-you
strip, the decisions panel row, push previews) show the question only. A
context line of the form `- **<option label>:** <text>` is shown under that
option in the dialog instead of in the notes block, so agents must write the
option label exactly. The dialog supports Esc (minimize), Cmd/Ctrl+Enter
(send) and the number keys 1–4 (pick an option), and lets the operator send an
option plus a note. `roles/work.md` tells agents to keep the question to one
or two sentences, put facts in the context as a bullet list, and keep option
labels short.

Nothing stores "open". The rule is in
`packages/contracts/src/operator-decision.ts` (`nextOperatorDecision`, one
journal entry at a time): the most recent `operator.decision-requested` entry is
the open decision until a later `operator.decision-answered` or
`operator.decision-withdrawn` entry carries the same `questionId`, or a later
`verification.started` entry shows `pan done` ran. A newer request supersedes an
older one. A `merge.completed` entry ends only a question that was asked after a
refused merge (`merge.failed`); any other question stays, because an epic can
merge a part of it while a question about the rest is open.
`src/lib/cloister/operator-decision.ts` applies the rule to a whole journal on
read (PAN-7594).

Every surface reads that one rule:

- **Needs-you.** The enrichment poller reads the open decision on every 10 s
  poll and reports it as a pending `askUserQuestion` on the asking agent, with
  `toolUseId` `operator-decision:<questionId>`. The existing Needs-you panel,
  answer dialog, TTS and desktop notification pick it up. The decision is exempt
  from the PAN-1834 specialist suppression, because it is a fresh request, not
  stale transcript state.
- **Answering.** `POST /api/agents/:id/answer-question` delivers the answer
  through `deliverAgentMessage` and appends `operator.decision-answered` only
  when delivery returns `ok`. A failed delivery returns 502 and leaves the
  decision open. Any other delivered operator message to the asking agent
  (a dashboard message or `pan tell`) also answers it.
- **Activity feed.** `createActivityFeedFold`
  (`packages/contracts/src/activity-feed.ts`) applies the rule to each journal
  event, so an issue's row, and with it its Activity entry in Needs-you, ends
  the question at the same entry as every other surface.
- **Command Deck.** `deriveAttention` returns `needs-you` while a decision is
  open, so the issue sits in the "Needs you" bucket instead of reading stuck.
- **Parked population.** `classifyParked` emits an `operator-gate` row with
  `gate: 'operator-decision'` instead of `idle-running`. The stall sweeper
  re-surfaces it on its 24 h operator-gate TTL and never recommends a nudge or
  a stop.

The journal dies with the workspace, so an issue whose workspace is gone has no
open decision.

## Operator push (PAN-7128)

A project with `push_policy: operator` (`src/lib/projects/push-policy.ts`) is
pushed only by the operator. `pan done` runs its preflight and then appends
`operator.push-requested` to the journal, naming each repository whose branch
differs from `origin/<target>` outside `.pan` and `.overdeck`, with its head,
remote tip and newest commits; it makes no rebase, push, pull request, tracker
write or review request (`src/cli/commands/done-operator-push.ts`). The open
wait is derived on read (`src/lib/cloister/operator-push-wait.ts`): `push`,
then `pull-request` once every repository is observed, or `nothing-to-push`
when every item is commitless. A later `review.requested` closes only a
`pull-request` wait; `merge.completed` closes any.

`settleOperatorPush` (`operator-push-observe.ts`) observes a push when origin's
tip exists and differs from the recorded one, saves the per-item commits under
`refs/overdeck/local/<issue>/<head>`, resets a clean workspace to the pushed
commit and appends `operator.push-observed`. The operator-push patrol (every
60 s, remote reads at most every 3 minutes per issue) settles push waits and,
for a pull-request wait, links an open non-draft pull request and starts review
with source `operator-push`. A review request before the push lands answers
409 `awaiting-push`. Derived state carries `attention: 'awaiting-push'` and
`operatorPush`; such an issue is never `stuck`, never nudged and is parked as
an `operator-gate` row with gate `operator-push`.

Every door that pushes refuses with the same sentence (`operatorPushRefusal`):

`never` (PAN-8021) is `operator` at every one of these doors, because
`parsePushPolicy` answers only `agent` or `operator`. The last column says what
differs for it.

| Door | For an operator-push issue | With `push_policy: never` |
| --- | --- | --- |
| `pan task push` (`pushIssueBranches`) | every repository `ok: false` with the refusal | the same; the sentence says that the project stays on this computer |
| `updateBranches`, `pushBranches` (`pan done`) | every repository `blocked` | not reached: `done-stays-local.ts` starts the review |
| `createReviewArtifactsForIssue` | finds the operator's pull request; never creates one | not called: there is no pull request |
| Finalize (`pushFeatureBranch`) | no plan commit, no push; the `branchPush` phase is `skipped` | the same |
| `rebaseHeadAndPush` (merge) | not behind: success, no push; behind: refused with the rebase-and-push instruction | not reached: `runMerge` calls `mergeStaysLocal` |
| `.planning/` strip and approve-route push | strip refused; push skipped | the same |
| Merge train `rebaseSibling` | throws the refusal, recorded as `error` | not reached: the train is off for the project |
| UAT batch push | throws when an operator-push branch was merged in | the same |
| Swarm slot merge push | skipped | the same |
| Verification target sync | never merges the target in; a conflict fails with the rebase-and-push instruction | does nothing; `pan done` looked for a conflict, and the merge looks again |
| `pushLocalReviewBranches` | returns before any git | the same |
| Residue reap, teardown | local branch deleted; remote branch kept | the same; no remote is contacted |
| `pan start --remote`, `POST /api/remote/work-agents`, `pan swarm`, `pan strike` | refused before any machine, worktree or branch | the same |
| Agent `git push`, `gh pr create` shims | exit 1 with the refusal in an operator repository | the same; Git's own block refuses fetch and `ls-remote` too |

### A project that stays on this computer (PAN-8021)

`issueStaysLocal` (`src/lib/projects/stays-local.ts`) is the second question. It
is asked only where such an issue goes on instead of waiting for a push, and it
answers no when `projects.yaml` cannot be read. `targetRefOf` then names the
local target branch where other issues use `origin/<target>`.

Three things keep the project here. Git refuses every protocol for its
repositories (`src/lib/git/stays-local-block.ts`, read through
`GIT_CONFIG_COUNT`). The GitHub doors refuse its pull requests, checks, commits
and Actions (`src/lib/github-quota/stays-local-guard.ts`); its tickets stay
readable. The project's listings and patrols leave it out.

No pull request says what happened, so the server's own records in
`overdeck.db` decide:

| Record | Written when | Decides |
| --- | --- | --- |
| `review_run_records` | a review run is dispatched and gives its verdict | the verdict, and the exact commit it is about |
| `local_pipeline_records`, `requested` | the review door accepts a request | whether a rejection is still the newest word |
| `local_pipeline_records`, `verified` | a verification that started on this commit passed, and the branch still stood there | whether the checks passed for the reviewed commit |
| `local_pipeline_records`, `merged` | the reviewed commit is in the local target | merged state, close-out and folder removal, also after the policy changes |

`verifyStaysLocal` takes the commit a run started on from the supervisor's worker
state, so a joined run or a reused result never counts for a later commit. For
such an issue the worker merges nothing in, so any new head is `moved`
(`verification-head.ts`), also the agent's own `pan sync-main`, and the run
starts again on it. A `verified` record stays when a later run of the same commit
fails.

The journal and `verification-latest.json` never decide here, because the work
agent can write both. `loadPushFacts` (`src/lib/overdeck/derived-local-review.ts`)
turns the records into `localReview` on the derived state, next to
`staysLocal`; `pr` stays absent. The issue is `ready` when the approved commit,
the `verified` commit and the branch's commit are the same and it merges
cleanly. Otherwise `localReview.blockedBy` says why not. No test or UAT agent
starts. The merge is in
[MERGE-WORKFLOW.md](MERGE-WORKFLOW.md#the-merge-of-a-project-that-stays-on-this-computer-pan-8021).

## Deacon-lite: eighteen routines

`runDeaconLite()` runs on a 60s tick and holds the routines below. Most only
observe and nudge; the recovery routines re-dispatch or resume, each behind
its own gates. One, `settleDeadAgentStates` (routine 13), writes a stored
status: it settles an issue agent's `state.json` once the liveness oracle
confirms its harness gone. Every
action line a routine returns is written to `~/.overdeck/logs/deacon.log`
with a `[deacon-lite]` prefix (PAN-5354), so a confirmed death or a recovery
leaves a trace.

**Shared reads per tick (PAN-6441).** Each tick builds one
`DeaconTickContext` (`src/lib/cloister/deacon-tick-context.ts`) and hands it,
or seams built from it, to the routines. The workspace list is read once per
tick. The agent states and the live inventory are read once, then again after
each routine that may write agent state or start agents
(`resumeCrashedWorkAgents`, `settleDeadAgentStates`, `recoverStalledReviews`,
`recoverUndispatchedReviews`, and `recoverNeverStartedWorkAgents` when it
acted), so no routine acts on a view older than an action the patrol itself
took. An in-process spawn or kill also drops the
shared inventory. Every routine called without a tick (tests, `pan` verbs)
reads as before.

The host-hygiene timers (`startHygieneScheduler` in
`src/lib/cloister/hygiene-scheduler.ts`, outside the patrol) each run under
`singleFlight`: a tick that fires while that routine's previous pass is still
running is skipped and logged, never stacked.

1. `checkStuckWorkAgents` (`src/lib/cloister/stuck-work-nudge.ts`) — one
   nudge per hour to a running work agent that has gone quiet, on either of
   two triggers:
   - **Unpushed commits:** its work activity has been stale for 20 minutes and
     its feature branch has commits not on its upstream. The message says to
     continue, or to push and open a PR.
   - **Remaining work (PAN-6963):** its plan, merged with the continue file,
     still has an item to work on (one already claimed, which `pan task
     claim` records as `in_progress`, else the first dispatchable item;
     `src/lib/cloister/stuck-work-remaining.ts`), and the pipeline journal
     shows no verification or review run in flight. An agent that follows
     `roles/work.md` pushes each item before closing it, so an agent that
     ends its turn between items has nothing unpushed and only this trigger
     sees it. The message names the item (to finish, or to claim with its
     `pan task claim` command) and tells the agent not to stop for a progress
     report. When the agent stopped between items (no item claimed) and
     Herdr reads its pane as `idle` or `done` (the turn ended; Herdr reports
     this for Claude Code panes), 5 minutes of stale work activity is
     enough. Mid-item, the agent may be waiting on a backgrounded gate run,
     so the 20-minute rule applies; it applies too on tmux and for a harness
     Herdr reads as `unknown`, where the Deacon process has no turn-end
     signal. An agent left with only `blocked` items is not nudged:
     `blocker-wake.ts` wakes it when the blocker clears.

   When both triggers apply, the unpushed-commits message is sent. The
   one-hour cooldown covers both. Neither trigger nudges an issue the
   operator paused, or a pane Herdr reads as `blocked` (waiting on a
   question or permission prompt): the runtime mirror that `isIdle` reads
   for `waiting-on-human` is empty in the Deacon child process, so the pane
   state is the signal there. An agent whose connection to Claude broke gets
   no nudge either: the dashboard continues it
   ([A broken connection](#a-broken-connection-to-claude-pan-7651)).

   `checkStuckWorkAgents` does **not** read the Jev turn-end assessment
   (PAN-4371) in this release. That assessment only labels the Needs-you row
   (`describePendingInput`'s turn-end label) and the parked `idle-running`
   row's evidence (`src/lib/parked/resolver.ts`, `src/lib/cloister/stall-sweeper.ts`).
   It is advisory: it never suppresses, adds, or changes a nudge here.
   Letting this routine act on the assessment is a separate, operator-signed
   issue (phase 2).
2. `checkApiErrorAgents` — nudges a work, specialist, or planning agent wedged
   on a provider error, once per 5 minutes, and only when liveness.ts `isIdle`
   says its work activity has been stale for 2 minutes. It reads the pane
   text. "API Error: Connection lost mid-response" counts only for an agent
   that the dashboard's connection-break service does not cover, and an agent
   whose transcript ends in a broken connection is skipped, also when an older
   error is still on its screen
   ([A broken connection](#a-broken-connection-to-claude-pan-7651)).
3. `reconcileAgentLiveness` — corrects the dashboard's in-memory cache against
   the selected backend's inventory.
4. `reapClosedIssueAgents` — reaps agents for issues the tracker has closed.
   Overdeck's own notes and the 5-minute cache only decide whether the tracker is
   asked; it must say "closed" at that moment (`closed-issue-stop.ts`, PAN-7311).
   No clear answer stops nothing, and the activity feed says so after an hour. An
   agent with work in the last 10 minutes gets one line first, and the Flywheel
   one; it is stopped at a pass at least 2 minutes later, and until then the
   panes, containers and files of the issue stay. The same holds for a `pan spawn`
   worker whose pane is working. A `conv-*` session is never
   stopped. In shadow mode the ticket stays open in the tracker, so this routine
   stops nothing there; close-out stops the agents itself.
   It runs beside the patrol as a single-flight pass started by each tick
   and never awaited, so a long pass cannot delay the other routines
   (PAN-6066).
5. `recoverStalledReviews` — re-dispatches a review convoy whose reviewers
   are all gone, and replays a deferred review verdict
   (`cloister/deferred-verdict-replay.ts`, PAN-4263). When the review has no
   parent run state, its fallback re-requests the review through the guarded
   route (`requestReviewThroughRoute`, `POST /api/review/:id/request`, source
   `deacon-lite`), because the deacon child has no in-process review starter
   (PAN-4623). A `review.dispatch-failed` tail from the review-request
   pipeline (source `request-review`, PAN-5619) is re-requested once, so a
   transient failure gets another try; when the retry fails with the same
   error at the same head, it is not re-requested again until someone asks
   for review. A forge that did not answer refused nothing: such a failure
   carries `data.noAnswer` and is re-requested each time, at most once an hour
   (PAN-7593). That retry goes straight to the route and journals no
   `review.redispatched` of its own, so the retry's failure stays the tail. Other `review.dispatch-failed` tails are never re-requested.
   A `verification.deferred` tail (a gate's container was down, PAN-5760)
   is re-requested the same way: straight to the route, after the usual
   15-minute age and the hourly cooldown, journaling nothing of its own.
   `cloister/deferred-verification.ts` counts the consecutive review-door
   deferrals at the newest deferral's PR head, skipping the
   `review.requested`, `verification.started` and `stack.*` entries between
   them, and skipping `merge-verify` deferrals. At
   `VERIFICATION_DEFERRAL_CAP` (3) it stops, and routine 11 escalates it.
   When the route refuses the retry (circuit breaker, dirty workspace, no
   project), or answers "already running" while the deferral is still the
   open entry and no run has started since it, the refusal is journaled as
   `verification.retry-refused` (`deferredAt`, `refusals`, `refusal`)
   (PAN-5762). That entry is the durable cooldown: a `retry-refused` tail is
   retried only an hour after it, even across a deacon restart. The
   `DEFERRAL_RETRY_REFUSAL_CAP`th (2) refusal of one deferral journals
   `verification.deferral-escalated` with `cause: 'retry-refused'` and the
   route's reason instead, and that tail ends the re-asks. An unreachable
   dashboard is not a refusal. Neither is "already running" when the run in
   flight is the run that deferred, still rebuilding the stack: a live
   worker with no result (`isVerificationWorkerActive`) whose state started
   before the deferral
   (`classifyInFlightDeferredRun`, PAN-5766). It is waited for until
   `DEFERRED_REBUILD_GRACE_MS` (an hour) after the deferral; after that it
   counts, so a hung rebuild still escalates. A route answer that no review is needed
   (merged, already passed) is journaled as `retry-refused` with
   `settled: true`, and that deferral is never asked again.
   A `merge-verify` deferral is never re-requested. A `verification.failed` tail is still never re-requested:
   the work agent owes rework. The retries do not use the review
   auto-requeue budget, which counts only reviewers that spawned.
6. `retryDeferredHandoffs` (`cloister/deferred-handoff.ts`, PAN-4155) —
   re-sends a planning hand-off a spawn guardrail refused.
7. `recoverUndispatchedReviews` (`cloister/undispatched-review-recovery.ts`,
   PAN-4221) — re-requests a review a dashboard restart left undispatched.
   Its tail check requires the journal's LAST entry to itself be a
   `request-review` `verification.passed` (PAN-4506): a later
   `review.dispatch-failed` entry fails that check, so a kickoff the backend
   rejected outright is left alone rather than re-requested. A
   `review.resume-declined` tail (PAN-4622) passes it: boot adoption took the
   pass but did not dispatch, so the review is still undispatched. So does a
   `review.budget-refused` tail (PAN-7866), whichever door asked for the review.
   It is asked for once no open budget hold refuses it; a forced request, or one
   with a mode of its own, is repeated through `POST /api/review/:issueId/trigger`,
   never with a weaker mode than the configured one. A request that its budget
   refused does not count toward the attempt cap.
8. `recoverSilentReviewers` (`cloister/silent-reviewer-recovery.ts`,
   PAN-4433) — re-dispatches, once per run, a reviewer that was dispatched but
   never produced output, and escalates a second failure to the operator.
   It only considers a reviewer that is actually live; a rejected kickoff
   (PAN-4506) never started one, so this routine never sees it.
9. `resumeCrashedWorkAgents` (`cloister/crashed-work-resume.ts`, PAN-5354) —
   runs right after `reconcileAgentLiveness` and resumes, through
   `resumeAgent`, a work agent whose harness died with no recorded stop (a
   host crash, an OOM of the terminal-backend unit, power loss). Its
   candidates come from `detectCrashedAgents`. It resumes an agent only when
   every guard holds:
   - The agent is confirmed dead on two consecutive scheduled ticks, and is
     absent from the selected backend's inventory. The two verdicts must be
     at least 45 s apart, which allows for the time the earlier routines take
     inside a tick and rejects a manual patrol run right after a tick. A null
     inventory or a `runtime-indeterminate` verdict is not a death.
   - No deliberate stop is recorded for its launch generation
     (`readRecordedAgentStopAt`). An operator stop, pause, planning finalize
     and an operator suspend (the Command Deck Pause button,
     `POST /api/agents/:id/suspend`) all record one as `agent.status_changed`
     to `stopped`. A suspend closes the pane and leaves `state.json` at
     `running`, so without that event the agent would look crashed.
   - The `autonomous` resume gate proceeds. A paused, troubled,
     stopped-by-user or failure-backoff agent is never resumed; a
     stopped-by-user agent raises one Needs-you item.
   - The issue is known to be open and is not merged. A closed one is not
     asked about again for that launch generation. While the tracker gives no
     answer (PAN-8523) the agent waits for a later tick without spending its
     attempt, one line says so, and other crashed agents are still resumed.
   - The deacon is not frozen and the boot is not `--no-resume`.
   - The memory governor admits (`assessMemoryPressure()` band `ok`).

   It attempts at most one resume per tick, oldest `lastActivity` first, and
   never two within 45 s, so a manual patrol run cannot add one. Each launch
   generation gets one automatic attempt; a failed attempt raises one
   Needs-you item naming the agent and the reason, and the routine does not
   retry it. The attempt record is in memory, so a deacon child restart
   allows one more attempt. The stall sweeper stays report-only.
10. `watchFlywheelLoop` (`cloister/flywheel-watchdog.ts`, PAN-5667) — runs
    first in every tick and keeps the Flywheel loop (`conv-flywheel`)
    ticking. The loop schedules its own next tick with a background
    `sleep`, and Claude Code can kill that timer under memory pressure.
    - **Nudge.** The run is `running`, the newest tick is older than 20
      minutes (the `stalled` freshness), and the conversation is at a turn
      boundary: the transcript's last non-system message is a completed
      assistant message and no tool call waits on a result. A Herdr pane
      that reads `working` or `blocked` vetoes it, and so does a transcript
      that ends in a broken connection to Claude, which the dashboard
      continues (PAN-7651). The routine then delivers
      `/pan-flywheel` through `deliverAgentMessage`. No tick, a
      `phase=stopping` tick or an unreadable transcript means no nudge. One
      stall gets one nudge; the same tick is nudged again only 20 minutes
      later.
    - **Resume after a host reboot.** The run is `paused`, the row was
      created before the host booted and is not mid-fork, it did not end
      before the boot (still `active`, or `ended_at` at or after the boot),
      nothing was written to its transcript since the boot, it has a tick and
      the newest is not `phase=stopping`, and the boot is not `--no-resume`.
      If the resume launches the conversation but `/pan-flywheel` fails to
      deliver, the next patrol's nudge sends it, since the tick is stale. The routine
      then calls `POST /api/flywheel/resume` with the internal token and
      `unlessStoppedSince: <boot time>`; the route refuses with 409
      `FlywheelStoppedOnPurpose` when the dashboard recorded a deliberate
      stop since then. A failed resume is retried every 5 minutes, three
      attempts at most per deacon process. It never resumes after a safe
      shutdown: the drain ends the row before the boot (D-9); the shutdown
      resume offer lists the Flywheel instead, idle or not (PAN-5671). While
      the shutdown record exists it does nothing.

    Each nudge and resume also goes to the dashboard activity feed. The
    routine never throws, so a failure cannot stop the routines after it.
11. `surfaceVerificationDeferrals` (`cloister/deferred-verification-patrol.ts`,
    PAN-5762) — runs right after `recoverStalledReviews` and tells the
    operator about deferred verifications, which the verification worker only
    journals. For the deferral that still holds an issue (no newer
    verification run and no `review.aborted` after it,
    `openVerificationDeferral`):
    - It posts one activity entry, "Verification deferred for `<issue>`",
      while the deferral is under an hour old, so a deacon restart does not
      replay old deferrals into the feed.
    - At `VERIFICATION_DEFERRAL_CAP` review-door deferrals in a row at one PR
      head, it journals `verification.deferral-escalated` (`cause: 'cap'`)
      once for that deferral. A 4th deferral at the same head after a manual
      re-request is a new deferral and escalates again.
    - For every escalation, the cap or a refused retry from routine 5, it
      posts one "`<issue>` needs you" activity entry.

    Activity entries go through `emitActivityEntryOnce`, keyed by the
    deferral's timestamp (plus the escalation cause for a needs-you), so
    repeated ticks and deacon restarts never post one twice, and an entry the
    store did not take is retried next tick.
    `verificationDeferralNeedsYou` (`cloister/deferred-verification.ts`) is
    the one predicate derived attention, the Flywheel board and this routine
    share.
12. `surfaceVerificationFailures` (`cloister/verification-failure-patrol.ts`,
    PAN-5766) — tells the operator about failed verifications, which the
    verification worker only journals (see "How a failure reaches the
    operator" above). For every `verification.failed` entry with a `summary`
    under six days old (`FAILURE_ANNOUNCE_MAX_AGE_MS`), not just the tail,
    and not one with `via: 'ci'` (the CI relay announces those itself):
    - It posts one activity entry, "Verification failed for `<issue>` at
      `<check>`", with the stuck reason ahead of the summary when the
      failure escalated.
    - A stuck failure's feedback is never delivered (the pause holds the
      agent), so its `undelivered` reason goes into the same entry. For any
      other failure `undelivered` is a case of routine 18.

    It goes through `emitActivityEntryOnce`, keyed by the journal entry's
    timestamp. The event store's idempotency key is the durable delivery
    record: repeated ticks and deacon restarts never post one twice, and an
    entry the store did not take, or that a frozen deacon never sent, is sent
    on a later tick. The six-day window ends inside the store's 7-day key
    retention, so a pruned key cannot post a failure twice. Entries without
    `summary` predate this routine and are skipped, so a deploy does not
    replay them.

13. `settleDeadAgentStates` (`cloister/dead-agent-settle.ts`, PAN-6068) —
    runs right after `resumeCrashedWorkAgents` and settles the `state.json`
    status of an issue agent (an `agent-*` or `planning-*` id with role
    plan, work, review, test or ship) whose harness is gone, and of a
    `starting` sequencer, worker or knowledge role run whatever its id
    (PAN-6982). Conversations, strike agents, and remote Fly agents (whose
    state is `remote-state.json`) are never touched. A settle of a dead
    launch or a dead `running` row needs the agent absent from the selected
    backend's inventory and confirmed dead by `liveness.ts` on two ticks at
    least 45 s apart, at the same launch generation; a null inventory or a
    `runtime-indeterminate` verdict is not a death. The write is
    conditional: the door re-reads the row and writes only if it still
    holds the probed launch generation, with no await
    between that check and the write. A relaunch that lands while the
    routine waits on anything wins, and nothing is announced.
    - **Launch time.** The save doors stamp `launchStartedAt` every time a
      row enters `starting`, and `resumeAgent` and `restartAgent` stamp it
      through `beginAgentLaunch`, so a relaunch of an old agent is dated by
      the relaunch, not by `startedAt`. The stamp is part of the launch
      generation, so a dead streak from before a relaunch never carries over.
    - **A launch stuck at `starting`.** `spawnAgent` writes `starting` and
      only its own catch paths record a failure, so a launch whose process
      stopped before it reached one (PAN-5986) sat at `starting` with no pane
      forever, and no other routine reads `starting` rows. Once
      `STUCK_LAUNCH_THRESHOLD_MS` (15 minutes) has passed since the launch
      began and no start claim (`agents/start-claim.ts`) says a start is
      still launching it, the routine records a failed launch through
      `markSpawnFailed` (`status: stopped`, `lastFailureAt`,
      `lastFailureReason`), appends `agent.status_changed`, and posts one
      "`<issue>` needs you" activity entry (`surfaceIssueFeedbackNeedsYou`,
      the same surface `resumeCrashedWorkAgents` uses). The reason says
      whether the harness wrote a transcript since the launch, and the entry
      names the next step: `pan start <issue>` for a work agent,
      `pan plan <issue>` for a planning agent, or `pan resume <agent>` when
      the harness did write a transcript. The routine never relaunches
      anything.
    - **A launch whose launcher died after its pane came up (PAN-6982).**
      Role runs (`spawnRun`: sequencer, review, test, ship, worker,
      knowledge) launch inside the dashboard process. A `pan reload` that
      SIGKILLs it between the pane launch and `markAgentRunning` leaves the
      pane up and the row `starting`; on 2026-12-20 the sequencer's kickoff
      sat unsent in its input box for 33 hours. A `starting` row whose pane
      the inventory lists, past the same 15-minute threshold, with no start
      claim in flight and a probeable `liveness.ts` verdict on two ticks
      45 s apart, is settled by evidence. A transcript written, or work
      activity seen (`idleAgeMs`), since the launch means the harness took
      its turn and only the state write was lost, so the row is marked
      `running`; some harnesses index no transcript path for a role run, so
      activity counts too. A transcript index that cannot be read defers the
      decision to a later tick. Neither means the kickoff never ran: the routine closes the pane first (a live pane refuses
      every later start as "already running"), then records the failed
      launch with a `launch abandoned: …` reason in `lastFailureReason` and
      the lifecycle log. A close that fails writes nothing and is tried on a
      later tick. An issue role run also raises the Needs-you entry; the
      sequencer has no issue and its next pass is the retry. Until a pass
      runs or submits, `GET /api/backlog/sequencer-status` returns the
      recorded reason as `failure: { reason, at }`
      (`getSequencerStartFailure`), and the Backlog page shows "The last
      pass did not start: <reason>". A work agent's
      live pane is `recoverNeverStartedWorkAgents`' (routine 15), which
      resubmits the kickoff instead. `spawnRun` now holds the start claim
      for the whole role-run launch, as `spawnAgent` does, and writes a
      `launch: pane up` line to the lifecycle log once the pane exists.
    - **Slow launches.** A start claim records its launcher's pid and that
      process's start time (`/proc/<pid>/stat`). While that same process
      still runs (not a reused pid), the launch is in flight however slow it
      is, up to `START_LAUNCH_HUNG_MS` (2 hours), past which a still-running
      launcher counts as hung. Work spawns and role runs (`spawnRun`,
      PAN-6982) hold the claim for the whole spawn, and
      `spawnPlanningSession` now holds one for the whole planning
      launch (workspace, stack, pane, kickoff). A claim with no process start
      time (written before this change, or off Linux) keeps the 30-minute
      window.
    - **A `running` row that outlived its pane.** A confirmed death is
      reported by `reconcileAgentLiveness` as events only, and a deliberate
      stop (planning finalize, an operator suspend) is recorded only as an
      event, so the row kept saying `running`. The routine moves it to
      `stopped` through `markAgentStoppedState(state, 'system')` and logs the
      cause to the agent's lifecycle log, with no Needs-you entry. Two
      `running` rows are left alone: a work agent's, because
      `resumeCrashedWorkAgents` takes its candidates from `running` rows,
      and a PTY-supervisor-launched agent's (`supervisorEnabled` or
      `deliveryMethod: 'supervisor'`), whose stop is the supervisor's own
      `exited` event and is never inferred.

    `pan resume` on an agent with no harness session to resume (a stuck or
    settled failed launch) refuses with the reason and the command that
    launches it fresh (`pan start <issue>`, or `pan plan <issue>` for a
    planning agent). It does not relaunch by itself: `resumeAgent` is also
    the crash-resume routine's door, and a fresh launch there would be a
    second, unpaced restart path.

14. `releaseHeldCodeRabbitFeedback` (`cloister/coderabbit-held-release.ts`,
    PAN-6464) runs before `recoverAdvisoryFollowups`. It skips merged PRs
    and runs in progress. It waits two minutes after a verdict or feedback
    step so the verdict command can finish its own delivery. It checks the
    current commit for approval and releases held reviews as approved or
    rework. If GitHub cannot answer, it retries on the next tick. A quick
    review may start long after verification passes. The watcher checks the
    review dispatch time and waits for a verdict or other terminal outcome,
    even after 45 minutes. If the PR merges first, the follow-up filer
    handles the held threads.

15. `recoverNeverStartedWorkAgents` (`cloister/never-started-recovery.ts`,
    PAN-6792) runs right after `reconcileAgentLiveness` and shares the
    tick's first agent and inventory reads. It finishes a kickoff that a
    dead launcher left behind; see "Work agent never started: pane up,
    kickoff lost" above. Each launch generation gets one attempt, at most
    one per tick, oldest launch first. A failure raises one Needs-you item
    and is not retried; a deacon child restart allows one more attempt.
16. `runAutoCloseOutPass` (`cloister/auto-close-out-patrol.ts`, PAN-4547)
    closes out a merged issue without an operator. Like the closed-issue
    reaper, it runs beside the patrol as a single-flight pass that the tick
    never awaits, because a close-out tears a workspace down. A pass scans
    at most every 5 minutes:
    - **Off switch.** It reads `close_out.auto` and
      `close_out.auto_delay_minutes` from `~/.overdeck/cloister.toml` on
      every scan, so a Settings change applies without a restart. With
      `auto = false` it does nothing.
    - **Candidates.** The open issues labelled `verifying-on-main` on each
      GitHub repo in `projects.yaml` (`gh issue list`, quota caller
      `close-out`, which a quota pause skips). Other trackers do not state
      the phase as a label, so their issues are closed out by hand.
      Every 30 minutes also the open issues that a merged pull request of
      **another** issue closes by reference (`Closes #7192` in the pull
      request of PAN-7191; `cloister/closed-by-reference.ts`, PAN-7265). The
      branch of that pull request must name an issue of the same project, so
      a registered repository that others run is never touched. An
      issue with work of its own is left out: an epic, a label such as
      `planned`, `in-progress` or `in-review`, or a workspace. All steps
      below apply. The delay counts from the merge, and the close comment
      names the pull request.
      The first question also brings the labelled issues that a merge closed
      in the last 7 days (PAN-7611). They are judged like open ones and never
      reopened; one that a person closed is left alone. See "An issue that a
      merge closed" in [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md).
    - **Requests.** For an issue with one repository on GitHub, one live
      question serves the holds, the merge and the labels read again, and the
      gate. A last look comes right before the clean-up and reads the labels
      live, so an issue parked meanwhile is left alone; when it finds a
      change, the pass logs it and looks again 30 minutes later. One write
      closes the issue (PAN-7465; "What a close-out asks GitHub" in
      [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)).
    - **Holds.** It never touches an issue with the `parked` label, or one
      whose work agent the operator paused (`getIssuePause` says `paused`,
      or cannot read the pause). The pause is read again after the merge
      and deploy reads, just before close-out, and `closeOut` reads it a
      third time after the gate passes when `ctx.auto` is set
      (`close-out:operator-hold`, before any archive or teardown step), so
      a pause during the checks always wins (PAN-6809). The patrol treats
      that step as a hold too: no activity entry and no back-off.
    - **Delay.** The wait is measured from the deploy that contains the
      merge. The first scan that sees the live build contain the merge
      commit (DoD row 8, `checkDeployRow`) journals
      `close-out.deploy-observed` with the merge commit, and that entry's
      time is the anchor, so a later `pan reload` or deacon restart does not
      restart the clock. When row 8 skips for the project (the live
      dashboard serves another repo), the merge time is the anchor, so that
      project's close-out can come before it deploys. Row 8
      is probed on each scan from the merge on, until it passes. An issue
      merged at least the delay ago whose merge is still not live gets one
      activity entry naming row 8. A merged PR's merge time and commit are
      read once per issue.
      For an issue that spans projects, every member PR must be merged on
      its forge, and the merge time is the last member's (PAN-7123).
    - **Log.** An issue that waits gets one `deacon.log` line naming the row
      it waits on (row 4 with the unmerged or unreadable PR, row 8, or the
      rows the gate missed) and another only when that changes or the deacon
      restarts (PAN-7123).
    - **Bad delay.** A `close_out.auto_delay_minutes` that is not a number
      of minutes 0 or more turns the pass off and logs why, so a typo in
      `cloister.toml` never closes issues with no wait. The patrol gets the
      raw TOML value, so `false` or `""` is rejected, not coerced to 0
      (PAN-6809).
    - **Unfinished issues.** After the delay, just before close-out, it reads
      what says the issue is not finished (`lifecycle/close-out-holds.ts`,
      PAN-7259) and leaves such an issue open:
      - No merged pull request finishes it. One does when GitHub links it by
        a closing reference (`Closes #n`), or when it is the pull request
        Overdeck opened for the issue's plan, whose body has the line
        `**Issue:** #n` (`lib/issue-pr-reference.ts` writes and reads it).
        Below that line the pull request says `Closes #n` when GitHub Issues
        tracks the repository of the code, Overdeck owns the ticket's status,
        the issue is no epic and one pull request speaks for it
        (`lib/closing-reference.ts`, PAN-8472); the step after a merge reopens
        the ticket that the merge closed. It says `Part of #n` when the
        workspace has `.overdeck/next-part.md` as the pull request opens.
        "Part of #n" never does, and neither does one that merged before
        Overdeck last closed the issue out (its newest `closed-out` label
        event).
      - Someone reopened the issue after the merge that finished it (kind
        `reopened`, PAN-7452). A reopen within 5 minutes after
        the label `verifying-on-main` is the post-merge step's own and does
        not count. An issue with registered member projects, or adopted from an
        existing pull request, is exempt: its member set says when it is
        complete.
      - Another pull request of the issue is open: its branch or title names
        the issue, its body says "Part of #n", or it closes the issue by
        reference.
      - A pushed branch that names the issue has commits that neither a
        merged pull request nor the default branch holds. A squash-merged
        branch that was kept does not count. Two kinds of branch never hold
        (PAN-7453):
        - `evidence/<issue>` (lower case, nothing after it) with nothing but
          pictures and recordings in its whole tree. This is where the pictures
          that a pull request shows belong: one commit without a parent, made
          of these files only. The branch must stay, or the pull request loses
          its pictures, and no clean-up deletes it. With any other file on it,
          it counts like every branch.
        - A branch whose whole content came in with a merged pull request of
          the issue, such as a second attempt or a work-in-progress copy
          (`lifecycle/branch-content.ts`): merging it into the last commit of
          that pull request changes nothing. Not compared by patch, because
          GitHub merges a pull request as one new commit, and not with the
          default branch, which goes on changing the same lines.

        For any other branch, one running session is told once per tip
        (`lifecycle/leftover-branch-notice.ts`): the conversation that signed
        the branch's commits, else the issue's work agent, else the Flywheel.
        Nothing is started for it. The message lists the commits and asks for a
        pull request, or for word to the Flywheel that the branch can go.
        `pan close` prints the same holds and tells nobody.
      - One of these reads failed.

      GitHub itself closes none of these issues: a merge by the App's bot
      leaves the issues its pull request says it closes open. The App needs
      only `issues: read` (see `configuration/github-app.mdx`), and in this
      repository none of 221 such merges closed one.

      The issue gets one `timeline` entry with the reasons and what to do. The
      rows and the issue page do not read that entry: they show the outlook
      below. Changed reasons post again, and unchanged ones
      after 5 days, because the event store keeps an entry for 7. When a later
      pull request finishes the issue, the delay and the deploy check count
      from that merge. A failed read is only logged. The routine
      looks again after 30 minutes and reads the newest merge afresh.
    - **Close-out.** It runs the lifecycle `closeOut` that `pan close <id>
      --force` runs, with `ctx.auto` set and no `--accept-*` override, so
      the Definition-of-Done gate decides. The gate returns before any
      cleanup, so a missed row leaves the issue untouched. On success the
      tracker comment says "Closed via automatic close-out ceremony" and the
      routine sends the membership refresh `pan close` sends. On a miss it
      posts one activity entry naming the missed rows. The entry id holds
      the issue and the set of missed rows, so the event store's
      idempotency key keeps it to one post across scans and deacon
      restarts, and a different set of misses posts again. A miss or a
      failure after the gate backs the issue off for 30 minutes, and a miss
      keeps doing so over a deacon restart while nothing about the issue
      changed. A scan examines at most 3 issues at GitHub, the least recently
      examined first, so it also closes at most 3 (PAN-7441). When due issues
      are left for the next pass, one line in the log says how many, which
      ones and why (PAN-7465).
    - **Outlook (PAN-7452).** Each look notes what it learned about the issue
      in `cloister/close-out-outlook.ts`:

      | What the look found | Outlook | Needs a person |
      |---|---|---|
      | the `parked` label, a pause of its agent, or row 4 waits | held | no |
      | the live build lacks the merge (row 8) | not-live | |
      | the delay runs | scheduled, with the start of the delay | |
      | holds (**Unfinished issues** above) | held; the short reason is the first of open pull request, reopened, no finishing pull request, open branch | yes, unless a pull request is open, the issue was reopened, or one of the reads failed |
      | the GitHub issue may not be this ticket, a gate row missed, or a step failed | held | yes |
      | closed, no project, an unreadable pause, or changed labels | unknown | |
      | a failed read, an error, a back-off, or the delay is over and the holds are not read yet | the last outlook stays | |

      It is in memory only, so after a start an issue is unknown until it is
      looked at: in the first pass, or, when nothing is kept of it, in a later
      one that has room to examine it. The kept reason (`KeptCloseOut`) of a
      held issue, or of one that missed a gate row, carries its outlook, so
      that one needs no GitHub read. The deacon child sends each
      change to the dashboard over the IPC channel of `patrol-done`, as
      `close-out-outlook`. See "When a merged issue closes" in
      [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md) for what the
      dashboard makes of it.
17. `watchStartableOrderItems` (`cloister/flywheel-startable-watch.ts`,
    PAN-6956) runs right after `watchFlywheelLoop`. It catches a loop that
    keeps ticking but leaves order-book items at "Starts next". It reads the
    dashboard's `GET /api/flywheel/status` with the internal token, because
    only the dashboard holds the issue facts behind `orderBook.startable`.
    - **Unlaunched.** The run is `running`, and the item is in
      `orderBook.startable`, has no row on the status's in-flight board (no
      workspace, and not in the loop's own tick), and has no active handoff
      conversation, no live agent and, once the loop was told, no open pull
      request.
    - **First miss.** An item unlaunched for more than 30 minutes gets one
      message to `conv-flywheel` through `deliverAgentMessage`. The message
      names every such item and asks the loop to start each one or write why
      it does not. A failed delivery is logged and not retried.
    - **Second miss.** If a tick that started after the message ends and
      the item is still unlaunched, the routine raises a needs-you activity
      row (`flywheel-startable:<id>`, one per item). The tick right after the
      one current at the message may have been running already, so it does
      not count: the miss needs tick number `told + 2` or later, or a lower
      number, which means a new loop conversation.
    - **Clears.** An item that starts or leaves the list is forgotten, and
      its open row is replaced by a diagnostic row with the same id. A run
      that is not `running` clears every item. The feed also drops the row
      when the issue's work agent starts. State lives only in the deacon
      process's memory, so the first answered check after a start reads the
      open rows back from `GET /api/activity/feed` and takes them over
      (PAN-7274). The routine never throws.
18. `watchUndeliveredFeedback` (`cloister/undelivered-feedback-patrol.ts`,
    PAN-7274) runs right after `surfaceVerificationFailures`. It owns every
    needs-you row about feedback that reached nobody. The cases come from
    each journal: `feedback.undelivered` (review, browser test, CodeRabbit
    rework, CI) and a non-stuck `verification.failed` with `undelivered`,
    under six days old.
    - **Settled.** The journal went on (a review request, a verification
      run, a newer verdict, a delivery of the same kind, the merge); the pull
      request is a draft, merged, closed, approved, another one, or at a newer
      commit; the conversation that wrote the change or the issue's work agent
      has had a turn since then; or a conversation was started on the
      issue. The author is read from the newest `Overdeck-Conversation`
      commit trailer on the branch, then from the issue's conversations. A
      turn is a stored `agent.message_received` event, or the supervisor's
      turn start for a harness without prompt hooks. For an issue with
      several repositories the pull request settles nothing: `getPrFacts`
      knows one of them, and the head a review names there is a digest.
    - **Flywheel first.** A running Flywheel gets one message with every new
      case: what reached nobody, whom to pass it to, and the feedback file.
    - **Operator after 10 minutes.** A case that is still open then gets one
      row, `feedback-undelivered:<issue>:<entry time>` (local checks keep
      `verification-feedback-undelivered:…`), with **Open conversation** and
      **Start agent**. While the pull request cannot be read, nothing is
      raised.
    - **Clears.** A settled case's row is replaced by a diagnostic row with
      the same id. "Told", "raised" and "cleared" are at-most-once keys in
      the event store, so a deacon restart repeats none of them. Rows from
      before PAN-7274 have a random id and leave with the issue's next stage.

While the Deacon is frozen (`deacon.globally_paused`), `runDeaconLite()`
returns before any of the routines run — none of them fires at all
until it thaws (PAN-4210).

**Closed tickets (PAN-8523).** `recoverUndispatchedReviews` requests no review
for a closed ticket. It asks `automaticStart` (`automatic-start.ts`) after every
local gate, so only a review that is about to start costs the question. The
answer has a fixed order. A **closed** ticket is not started, and a start in
low-data mode does not list it for the operator. A **held** start (low-data
mode) is listed, also when the tracker is silent. **Unknown**, which means only
that the tracker gave no answer, starts nothing and is asked again at the next
pass. Neither a closed nor an unknown answer starts the cooldown or counts as an
attempt, so a reopened ticket is served at the next pass. Any other failure of
the read, such as a Linear project with no key, counts as open, so that the
review is not lost for good.

`recoverStalledReviews` reads the journal and the issue pause gate
(`getIssuePause`, see "Manual pause" above). It makes no GitHub call for the
review itself, and asks whether the ticket is open only right before it starts
one ("Closed tickets" above): a closed ticket or a silent tracker starts nothing
and is logged once per tail. It skips an issue that is paused, or whose pause
state cannot be read, and logs the hold once. A `review.halted` last entry (the pause stopped the
convoy) is never convoy recovery: the pause stopped the synthesis parent, so
relaunching lanes against it would only strand them. While the issue is
paused, or its pause state cannot be read, it holds. Once the pause is clear it
re-requests a fresh review through the guarded review route
(`POST /api/review/:id/request` over the internal token, source
`deacon-lite`, since deacon-lite runs in the deacon child where the route
module is not loaded), at most once per issue per hour. The route journals
`review.requested` on success, which ends the halt. Otherwise it acts only when an issue's **last** entry is `review.dispatched`,
`review.redispatched`, or `review.requested`, is at least 15 minutes old, and no
pane whose id starts with `agent-<issue>-review-` is live. The last-entry rule is
load-bearing: a `verification.failed` written *after* `review.requested` means
the work agent owes rework, and re-dispatching there would re-run verification
every hour forever. Only sub-reviewers count as "live" — the synthesis parent's
id is exactly `agent-<issue>-review`, and letting it mask four dead lanes is the
PAN-3939 wedge this routine exists to clear.

It then relaunches the missing lanes against the existing run
(`recoverMissingConvoyReviewers`), which reuses the parent's own `state.json` and
so re-verifies nothing; only a parent with no run state at all falls back to the
full review door. The recovery first checks that the saved run is current
(PAN-5519): its run id must match the run id for today's workspace head, and the
journal must hold no `review.verdict` for it. A stale run gets no reviewers. The
routine logs it, starts the cooldown, journals nothing, and leaves the next run
to the review request door. The no-run-state fallback goes through the guarded review route
(`requestReviewThroughRoute`, source `deacon-lite`), never the in-process
review starter, which the deacon child never registers (PAN-4623). Its
cooldown starts before the request, so a refused or unreachable route is not
retried every tick, and a refusal journals nothing. At most one re-dispatch per issue per hour: the cooldown is
held in memory and, because the deacon child's memory dies on restart, also read
back from the routine's own `review.redispatched` entry. A recovery that launches
nothing journals and reports nothing, so the routine never claims a re-dispatch
that did not happen (PAN-3914). While some lane is still live without a report
and the synthesis parent `agent-<issue>-review` is confirmed dead, the routine
logs a `[deacon-lite]` warning once per cooldown; a live or indeterminate parent
stays quiet.

When every lane of the run already wrote its report, there is no lane to
relaunch; what is missing is the synthesis (#4134). The routine then re-runs the
synthesis step (`redispatchReviewSynthesis` in `review-synthesis-recovery.ts`,
with a prompt that says the reports are already on disk) only when all of these
hold: no `review.verdict` is journaled for the run, the run has had fewer than
three synthesis re-dispatches, the liveness oracle (`isAlive` +
`isConfirmedDead`) confirms the parent `agent-<issue>-review` dead, and the
cooldown above has passed. The cooldown starts before the relaunch, and an
in-flight guard makes an overlapping patrol tick do nothing. The issue pause
hold comes first: a paused issue, or one whose pause cannot be read, never
reaches lane or synthesis recovery (PAN-3911).

Under the per-issue review lifecycle lock, the relaunch re-checks everything
that can change under it and does nothing unless all of it still holds:

- the parent's resume gates allow an **autonomous** relaunch
  (`decideResumeGate(…, 'autonomous')`): `stoppedByUser`, `paused`, `troubled`
  and failure backoff all hold it. The hold is logged once.
- the operator did not abort the review: `pan review abort` journals
  `review.aborted`, and an abort after the last `review.dispatched` holds it
  (as the journal's last entry, it also stops the patrol outright).
- the parent is still confirmed dead, and its saved `reviewRunId` is still the
  run being recovered.
- the run id still names the workspace HEAD (`agent-<issue>-review-<head8>`, the
  idempotency guard's comparison). A run for a head that moved, or an unreadable
  head, is stale and is never synthesized: recovery logs it and leaves the next
  review to the dispatch that owns the current head (`pan done`, the webhook,
  `pan review request`).

It resumes the saved parent session when there is one. A refused resume is
final: "appears healthy" means another caller already relaunched the parent,
and a gate refusal is an operator hold. Only a parent with no session to resume
(or a harness/model drift) gets a fresh spawn: its dead pane is closed and only
the parent's own state dir is reset (the lanes' state dirs and `sessions.json`
indexes stay). A fresh spawn for the same run carries the parent's
`reviewOperatorRequested` flag (#4139).

An indeterminate probe is never death: it takes no action, logs once per
unknown streak, and re-probes after five minutes rather than every tick. The
re-dispatch is journaled as `review.redispatched` with
`via: synthesis-recovery` and the `runId`, which is also the restart-proof
cooldown and the retry count. After three for one run the routine journals
`review.synthesis-gave-up`, warns in the activity feed, and stops: that entry is
the journal's last, so the patrol leaves the issue to the operator.

**Accepted v1 gaps** (stated in the module, deliberately not built): a convoy
where some reviewers posted a verdict and one died is not recovered, because the
last entry is then `review.verdict` — `review.dispatched.data.reviewers` carries
enough to count verdicts later. A quick-mode review writes no `review.dispatched`
entry, so a dead quick reviewer is not recovered either. A live-but-silent quick
reviewer (dispatched, pane up, never started) is now recovered by
`recoverSilentReviewers`, below. A server death between
`verification.started` and its outcome still leaves `verification.started` or
`verification.failed` last, and both are still skipped by `recoverStalledReviews`
above (an agent that owes rework must not have verification re-run every hour).
A `verification.deferred` tail is not skipped: nobody owes rework, so it is
re-requested, at most three deferrals in a row at one head (PAN-5760).
A `verification.passed` tail whose source is `request-review`, though, is now
recovered — by `recoverUndispatchedReviews`, below.

`recoverUndispatchedReviews` (PAN-4221) closes the one `verification.*` tail
`recoverStalledReviews` deliberately leaves alone: a dashboard restart while a
detached verification worker runs kills the push-and-dispatch continuation that
lived in the dead process, so the worker's own `verification.passed` write
becomes a permanent tail with nobody left to dispatch the review (PAN-4198..4201
sat about 15 hours on 2026-09-25). It acts only when every one of these holds:
the workspace's **last** journal entry is `verification.passed` with
`source: 'request-review'` — a `review` (dashboard `/trigger`) or `merge-verify`
pass belongs to a different door and is left alone, since a `/trigger` run may
carry a per-run review mode this routine cannot reproduce, and a merge-gate pass
belongs to the merge door; the entry is at least 5 minutes old
(`UNDISPATCHED_REVIEW_MIN_AGE_MS`) — past a normal push-and-dispatch, so a runner
still mid-push is not mistaken for dead; no verification worker is active for the
issue (`isVerificationWorkerActive`); no pane equal to `agent-<issue>-review` or
starting with `agent-<issue>-review-` is live with a dispatch stamp
(`reviewDispatchedAt` in its `state.json`) at or after the tail — the parent
counts, not just the sub-reviewer lanes, because quick mode (the default) writes
no `review.dispatched`, so a healthy quick reviewer's tail stays
`verification.passed` for its whole life. A live pane with no stamp, or with an
older cycle's stamp, does not count (PAN-6062): the review dispatch stamps the
state only after it launches or resumes the pane, so a dashboard restart in
between leaves a pane nothing else recovers (`recoverSilentReviewers` needs the
current run's stamp), and PAN-6033 sat 42 minutes that way on 2026-12-05. An
unreadable `state.json` counts as live. The issue is unpaused
(`getIssuePause`); review mode is not `none`; and the primary repo's current
head, read fresh through `verified-head.ts`'s `readPrimaryHead8`, still matches
the head the pass stamped. A per-issue hourly cooldown
(`UNDISPATCHED_REVIEW_COOLDOWN_MS`, set *before* the request so a refused or
unreachable route is not retried every tick) and a cap of 3 deacon-lite
`review.requested` entries since the last `review.requested` from any other
source (`UNDISPATCHED_REVIEW_ATTEMPT_CAP`) stop an hourly re-verify loop once
each dispatch keeps coming back gated — the cap is logged once, not every tick.
A request the route refuses (a dirty tree, for example) journals nothing, so
the cap never counts it; since PAN-5925 the first refusal for a given journal
tail is announced once, as a `warn` activity entry and a deacon.log action
line, instead of repeating hourly as a console line only. An unreachable
dashboard is transient and is not announced. Every gate after the age check
that leaves an aged tail alone (no `data.head`, an active worker, a live
dispatched reviewer, a pause, review mode `none`, a moved head, a closed
ticket, a silent tracker) logs one
`[deacon-lite] <issue>: undispatched review tail from <at> left alone — <why>`
line per gate per tail (PAN-6062), so a stalled tail is diagnosable from
deacon.log. Recovery goes through the same guarded route `rerequestHaltedReview` uses
(`requestReviewThroughRoute`, source `deacon-lite`), never a skip-verification
door: the route re-verifies against current main and journals
`review.requested` itself, which moves the tail and makes the recovery
exactly-once. The first deacon-lite patrol runs at deacon start, so a stall that
began before a restart is covered as soon as the process comes back up.
Since PAN-4532 that re-verify no longer re-runs the gates for an unchanged
head: the supervisor adopts the worker's unconsumed result (see "Verification
survives a dashboard restart"), and boot adoption usually dispatches the review
before this routine's 5-minute age threshold.

`recoverSilentReviewers` (PAN-4433) covers a reviewer that was dispatched and
never ran. `agent-pan-4383-review` (quick mode) was dispatched on 2026-09-29,
wrote no transcript and no `review.md`, and sat idle for about 21 hours. Quick
mode writes no `review.dispatched`, so the journal tail stayed
`verification.passed`: `recoverStalledReviews` skips every `verification.*`
tail, and `recoverUndispatchedReviews` skips any issue with a live review pane
dispatched since its tail. Convoy lanes had the same hole. The routine reads each review agent's
`state.json` and acts on a reviewer only when all of these hold:

- Its `reviewDispatchedAt` is at least `roles.review.stallMinutes` old (default
  15; see [CONFIGURATION.md](CONFIGURATION.md)). Every dispatch — the parent's
  and each lane's warm resume or fresh spawn, and synthesis recovery — writes
  this stamp immediately before the spawn or resume call. A reviewer dispatched
  before the stamp existed is skipped.
- It wrote no report for the run since the stamp: `review.md` or `synthesis.md`
  for the parent, its `<lane>.md` for a lane. A report from an earlier dispatch
  of the same run does not count.
- Its transcript has not been written since the stamp. The clock is anchored to
  the dispatch, not to idleness, so a convoy parent that read its prompt and now
  waits for its lanes is not silent. A reviewer that started and later stopped
  without a verdict gets a reminder instead (PAN-7335).
- Its run is the current head's run, the issue is unpaused, the reviewer is not
  operator-held (`decideResumeGate`), and the journal has no verdict for the run
  and no `review.aborted` since the stamp.
- Its ticket is open ("Closed tickets" above). A closed ticket or a silent
  tracker leaves the reviewer alone, before the stall is journaled or escalated.

The pane rules come from the liveness oracle. An indeterminate answer is never
acted on. A pane blocked on a prompt (Herdr's `blocked` state) is
skipped: it is already surfaced as needs-you, and a re-dispatch would not
answer it. There is no separate waiting-on-human check: a reviewer waiting on a
human has already written its transcript, so it is active, not silent, and the
runtime mirror is empty in the deacon child anyway. A reviewer confirmed dead on its first failure is left to
`recoverStalledReviews` and `recoverUndispatchedReviews`.

On the first failure the routine appends `review.stalled` **before** acting —
that entry is the durable one-shot marker that survives a deacon restart — then
closes the silent pane, stops the agent, and resets its state dir with
`removeAgentStateDir` (transcripts survive), so the door fresh-spawns instead
of resuming the suspect session. A lane is relaunched through
`recoverMissingConvoyReviewers`; the parent through `spawnReviewRoleForIssue`
with `force: true`, which in `full` mode also restarts live lanes. It calls
these doors directly rather than the review-request route, because the run id
proves the head is unchanged and the existing `verification.passed` still
covers it. If anything after the `review.stalled` entry fails — the pane close,
the reset, the door returning `success: false` (including a merge-conflict
gate), a lane door that launched nothing (`recoverMissingConvoyReviewers` skips
a lane whose report file exists at all), or the door throwing — the routine
escalates in the same tick.

The budget is one re-dispatch per (run, reviewer), counted from the journal. A
new push is a new run and gets a fresh budget. When the re-dispatched reviewer
is silent again, or is confirmed dead without a report, `stallMinutes` after
its re-dispatch, the routine appends `review.stall-escalated` and surfaces
needs-you (`surfaceIssueFeedbackNeedsYou`) with the reviewer id, the run and
the pane state. It leaves that pane alone and never re-dispatches that reviewer
for that run again.

The routine never writes `review.redispatched`. That tail makes
`recoverStalledReviews` call `recoverMissingConvoyReviewers`, which would launch
four lanes on a quick-mode issue; neither `review.stalled` nor
`review.stall-escalated` is a tail `recoverStalledReviews` acts on.

`retryDeferredHandoffs` acts only when an issue's last `handoff.*` entry is
`handoff.requested`, `handoff.deferred`, `handoff.retried`, or a queued
`handoff.started` whose agent never started (PAN-5529). A
`handoff.requested` entry is due 10 minutes after the request, because the
original request can run a stack rebuild for minutes before it claims the
agent start (PAN-5498). Each of those entries carries the
schedule (`deferredAt`, `attempt`, `nextRetryAt`), so a dashboard or deacon
restart resumes the backoff where it stood; nothing is held in memory. Retries
run 2, 4, 8 and 16 minutes apart, then every 20 minutes. Each one POSTs
`/api/agents` through `spawnWorkAgentThroughAgentsEndpoint` with
`autoSpawnConsentRequired: true` and the first attempt's scoped
`guardrailAcknowledgedWarnings` (tight RAM, high agent count; PAN-4710), so a
success spends the operator's auto-start consent exactly as the first attempt
would have.

When the workspace's containers refuse the second retry too (`skipReason:
'stack-unhealthy'`), `retryOne` writes one row into Needs you: "Docker has no
free network for this workspace, so the work has not started. Overdeck keeps
trying.", or "Its containers did not come up, …" for another container fault
(PAN-8174). The raw error is in the row's details. The `handoff.retried` entry
carries `announced: true` and `announcedReason` (`docker-network` or
`containers`), and later entries of the hand-off keep them.

What a later refused retry does to a row that is shown (PAN-8269):

| `skipReason` of the retry | Row |
|---|---|
| `stack-unhealthy`, the announced reason | stays, nothing is sent |
| `stack-unhealthy`, the other reason, or an entry without `announcedReason` | replaced under the same id |
| `start-in-flight`, `unreachable` | stays: they say nothing about the cause |
| `guardrails`, `provider-down`, `spawn-failed` | taken out |

The spawn route checks the guardrails before the containers, so a guardrail
refusal does not prove that Docker has room. The row goes anyway: it names a cause
that is not the current one. The next container refusal writes it again. A
replacement or a removal that was not delivered changes nothing in the journal, so
the next retry sends it again.

The retries go on. A started work agent or a stand-down takes the row out; a
stand-down is journaled only once the row is out, so a failed delivery is tried
again. A newer hand-off entry that arrives while a stand-down or a refused retry is
under way stays the last one: nothing is appended after it. A guardrail refusal
writes no row of its own, because it clears by itself. From the first refusal on,
the ticket, the epic page and the Flywheel board say "Waits for room in Docker"
when the error is a full pool (`waitsFor: 'docker-network'` on the derived
`workStart`). While the Deacon is frozen, the board adds "held while the Deacon is
frozen" and names no retry time.

The retried spawn runs on the operator's `pan start --model` from planning
time (PAN-3022) — the retry carries no model of its own, so it reads the
consent record's `workModel` and spends it along with the rest of the claim.
While the Deacon is frozen, `runDeaconLite()` returns before
`retryDeferredHandoffs` ever runs, so no retry is attempted at all; the
schedule stays exactly as journaled and resumes on the first tick after the
freeze lifts. The two-hour window keeps counting the whole time it is frozen,
so a deferral that was already old enough can give up on that very first
post-thaw tick.

It stands down (a `handoff.abandoned` entry with `outcome: 'stood-down'` and an
info activity line, no failure) when the operator already acted: an
`agent-<issue>` pane is live, the work agent is paused, it was started or
stopped after the deferral, planning was restarted (its `startedAt` is later
than the deferral — the `status` label itself is never read, since PAN-3917
complete-planning's stop projection appends an event but writes no
`state.json`, so that label would otherwise read `running` forever), the
auto-start consent is missing, spent or revoked, or the retried spawn answers
`paused`, `troubled`, `closed-issue` or (PAN-4210) `already-running`. An
`AGENT_START_IN_FLIGHT` 409 is not `already-running`: another start holds the
dashboard's in-flight claim and may still fail (a remote start that times
out), so the retry journals `handoff.retried` with `skipReason:
'start-in-flight'` and tries again on the backoff. The next pass stands down
if that start brought the agent up (PAN-5983).

The consent read (`readAutoSpawnConsentForRetry`) waits instead of standing
down in two cases (PAN-5529). A consent file that cannot be read or parsed
holds the retry; if it stays unreadable, the give-up names it. A `claimed`
generation is a start in flight: the claim records the claiming process
(`claimPid`), and once that process is dead, and no work agent is live or
started since the hand-off, the orphaned claim goes back to `granted` and the
retry goes ahead. A claim with no recorded process waits for the window. Two
hours after the first refusal, or on an `unauthorized` answer, it gives up: a
`handoff.abandoned` entry with `outcome: 'gave-up'`, a `planning.failed` event
with `stage: 'auto-handoff'`, and a warn-level activity line that tells the
operator to run `pan start`. The give-up message names the deferral's own
reason — "spawn guardrails still refused the work agent" for `'guardrails'`,
"the workspace docker stack is still unhealthy" for `'stack-unhealthy'` —
preferring the last retry's own recorded error when one is present (PAN-4399).
After a container refusal it uses the texts of the Needs you row instead and
ends with "Overdeck stopped trying. Start it again when there is room."
(PAN-8174).

## Software factory pilot (PAN-6523)

A test-only harness under `tests/integration/factory-pilot/` exercises the
software factory campaign's real entry points end to end with synthetic
fixtures, and sets up an opt-in controlled trial on comparable changes. It
ships no route, CLI verb, dashboard view or config key: `runFactoryPilot`
is called only from `tests/integration/__tests__/factory-pilot.test.ts`.

**The nine slices.** Each slice drives one real entry point with fake
process/network boundaries and real local stores (a per-test
`IntegrationLedgerStore` and, where the entry point has one, its own
delegation or session store on a `fs/promises.mkdtemp` path), then returns a
`SliceOutcome`: `enabled` checks (the capability on), `disabled` checks (the
features-disabled control, proving the old single-user pipeline is
unaffected), and `sideEffects` (counts such as `launches`).

| Slice | Real entry point | Checks |
| --- | --- | --- |
| `github` | `delegateGitHub` | `mention-starts-once`, `redelivery-is-duplicate`, `unsigned-ignored`; disabled: `no-repositories-ignored` |
| `jira` | `deliverJira`, `delegateJira` | `label-starts-once`, `redelivery-is-duplicate`, `wrong-prefix-unproven`, `actor-not-allowed-dashboard`; disabled: `not-jira-target-gone` |
| `rally` | `receiveRallyPost` | `post-starts-once`, `claimed-post-ignored`, `stale-post-ignored`, `dashless-ids`; disabled: `before-floor-ignored` |
| `linear` | `decodeDelegation` + `delegateLinear` | `delegated-session-starts-once`, `redelivery-is-duplicate`, `stop-signal-stops`; disabled: `no-start-capability-dashboard` |
| `channels` | `decodeDelegation` + `IntegrationLedgerStore` (Slack contract path) | `slack-start-decodes`, `redelivery-is-duplicate`, `same-event-id-other-provider-is-distinct`, `spoofed-actor-rejected`, `cross-install-rejected`, `release-keeps-audit`, `slack-machine-handler` (pending); disabled: `no-capabilities-dashboard` |
| `evidence` | `evaluateIssueMergeGate` | `enforce-ready-at-evidence-head`, `enforce-refuses-new-head`, `observe-never-refuses`; disabled: `disabled-mode-no-acceptance` |
| `budgets` | `parseRunBudget`, `hasLimits`, `evaluateScope` | `spend-exhausted-holds`, `retries-exhausted-holds`, `unknown-key-unreadable`, `under-limit-admits`; disabled: `empty-limits-no-findings` |
| `ownership` | `transferOwnership` | `transfer-bumps-revision`, `stale-revision-conflict`, `refusal-is-audited`; disabled: `not-shared-refused` |
| `release` | `classifyReleaseCheck`, `buildRegressionDraft` | `matching-revision-passes`, `status-mismatch-fails`, `revision-mismatch-unknown`, `failed-release-drafts-regression`; disabled: `no-release-verification-disabled` |

Every synthetic body, comment and token a slice builds embeds a sentinel
(`redactionSentinel()`, built at runtime from `['PILOT', 'PRIVATE', '6523'].join('-')`),
and each slice asserts its own checks never leak it into a `SliceCheck.detail`.
A slice that throws is recorded as one `fail` check named `slice-threw` whose
`detail` is the error's constructor name only.

**The trial manifest (D-10).** `createTrialManifest({ candidates, projects,
costCapUsd }, seed)` takes exactly 20 candidates, each
`{ issueId, projectKey, complexity: 'trivial' | 'simple' | 'medium' }`, with
unique ids, every `projectKey` in the opt-in `projects` list, and every
complexity block an even size. It groups candidates by complexity, shuffles
each block with an inline seeded `mulberry32` PRNG (never `Math.random`) and
alternates `factory`/`control` within the shuffled block, so every block
splits evenly and the two arms land 10 and 10. Any other input returns
`{ ok: false, reason }` with `wrong-count`, `duplicate-issue`, `not-opted-in`,
`not-low-risk` or `odd-block`, checked in that order; nothing throws.
`validateTrialManifest(raw)` re-checks shape and the 10/10 split on untrusted
(for example persisted) input, returning `{ ok: false, reason: 'malformed' }`
for any mismatch.

**The decision rule (D-8).** `scoreTrial(manifest, attempts, observations,
now)` decides, in order:

1. Any observed assignment with `criticalEscape: true` → `stopped`.
2. Any protocol violation, any pending assignment, any arm with an observed
   assignment whose review effort or cost is unknown, or any observed
   assignment with no explicit true/false `criticalEscape` → `insufficient-data`.
   A missing escape flag is unknown, never treated as "did not happen"
   (D-9): expansion requires every observed assignment to carry an explicit
   observation of its escape state.
3. The factory arm's median `reviewMinutes` at most 80% of the control arm's,
   factory's total cost within the manifest's `costCapUsd`, and zero critical
   escapes → `expand`.
4. Otherwise → `hold`.

With zero observed assignments the decision is always `insufficient-data`,
and `formatScorecard` prints the exact line
`No effectiveness claim: no observed trial data.` whenever nothing has been
observed.

**Protocol checks (D-9).** For a `control` assignment, its observation's
`reviewRecordedAt` must exist and be at or before `evidenceRevealedAt`
(independent review before evidence is revealed), else a
`review-before-reveal` violation. For an assignment of either arm whose
observation has `releasedAt`, `safetyReviewAt` must exist and be strictly
before `releasedAt`, else a `safety-before-release` violation. Each violation
names the issue and the rule; any violation forces `insufficient-data`,
unless a critical escape stops the trial first (D-8 rule 1 takes precedence).

**The seven-day observation window (D-11).** An assignment is observed once
its `DeliveryAttempt` is settled (`outcome !== 'in-flight'`) and, if it
merged, `now - mergedAt >= 7 * 86_400_000`. An attempt that never merged
(`cancelled` or `abandoned`) is observed immediately and keeps its measured
effort and cost in its arm; it is never dropped. Everything else is `pending`,
reported separately from `observed.pass`/`observed.fail` and never counted as
pass or fail.

**Worked example.** The published scorecard is built from a fixed synthetic
seed (6523) and a fixed candidate set (8 trivial, 6 simple, 6 medium — 20
total, 10/10 after assignment), so it never changes with the candidate head.
14 of the 20 assignments have a synthetic `DeliveryAttempt` (one of them
`cancelled`); the other 6 are left pending on purpose. Running
`tests/integration/__tests__/factory-pilot.test.ts` with
`FACTORY_PILOT_HEAD=<candidate sha> FACTORY_PILOT_REPORT=<absolute scratch path>`
writes this report (slice lines omitted here; see the test for the full 44
checks, every one `pass` except `channels slack-machine-handler`, which is
`pending`):

```
Head: <candidate sha>
...
Observed: 43 pass, 0 fail
Pending:
channels slack-machine-handler
Decision: insufficient-data
factory: observed 7, medianReviewMinutes 45, totalCostUsd 13, criticalEscapes 0
control: observed 7, medianReviewMinutes 45, totalCostUsd 14, criticalEscapes 0
Pending: MED-4, MED-5, MED-3, MED-2, MED-0, MED-1
Trial data: synthetic
No effectiveness claim: no observed trial data.
```

Because the trial source is `synthetic`, the report always prints
`Trial data: synthetic` and the no-claim line, whatever the decision would
otherwise be (D-14): synthetic data never supports an effectiveness claim.

**Tries with the real services.** The pilot never talks to a real tracker.
[FACTORY-LIVE-CHECK.md](FACTORY-LIVE-CHECK.md) lists which parts were tried with
the real service, on which day and with what result.

**Limitations.** The pilot runs on synthetic fixtures only; it draws no
conclusion from real trial data and starts no real 20-issue trial (that is
future work, outside this harness). The `channels` slice covers the shared
`decodeDelegation`/`readSlackEvent` contract and does not run the machine-side
Slack handler (PAN-6601, `factory-slack.ts`), so its `slack-machine-handler`
check is reported `pending`, never claimed passed.
Rally's shared delegation contract accepts only a dashless `FormattedID`
(for example `US100`); the `rally` slice asks the real `rallyPipelineReady`,
and its `dashless-ids` check passes since
[PAN-6605](https://github.com/eltmon/overdeck/issues/6605).

**Disabled behavior.** Each slice's `disabled` checks run the same entry
point with the capability off (no repositories configured, no Jira tracker,
a post before the delegation floor, no start capability, no team link, empty
budget limits, no release verification) and assert the old, single-user
behavior: nothing is claimed, nothing is launched, and (where applicable)
nothing is written to the ledger.

**Recovery.** To reproduce the report at a specific candidate head, run:

```bash
FACTORY_PILOT_HEAD=$(git rev-parse HEAD) \
FACTORY_PILOT_REPORT=<absolute scratch path> \
npx vitest run tests/integration/__tests__/factory-pilot.test.ts
```

and read the file `FACTORY_PILOT_REPORT` names. The path must be outside the
real `~/.overdeck` (for example a workspace-local path, not a managed
session's scratchpad under `~/.overdeck/tmp/`): `tests/setup/no-real-home-writes.ts`
fails the test with `[test-guard] write to REAL home blocked` otherwise.
Without those two environment variables the test still runs and still
asserts every check, the 10/10 assignment and the published decision; it
just never writes a report file.
