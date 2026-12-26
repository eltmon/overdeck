plan-digest: 9fa2c85623b7baf2e4f4440deb3a2e6e60d8ce6828dbd434b9bb0c8a9c16b1a2

## blocks-the-design: Dev mode bypasses the green guarantee

The PRD promises that `pan reload --green` builds a CI-passed commit (FR-3, line 78), but D5 and WI-4 (lines 96 and 246) explicitly signal a live `pan dev` session. The existing branch in `src/cli/commands/reload.ts`, lines 290-336, runs before target resolution and rebuilds the dev working tree. Thus the Flywheel's new deploy command can apply uncommitted, unverified code while reporting that `--green` did not apply. Refuse `--green` when `pan dev` owns the dashboard; leave dev hot-reload available through plain `pan reload`. Add a command test that checks no signal is sent.

## blocks-the-design: Recovery instruction can deploy an unverified tip

D9 (PRD line 100) explicitly accepts this race: `pan ci wait main` passes, then a new commit merges, then plain `pan reload` builds it. The route pins a CI wait to the first SHA it sees (`src/dashboard/server/routes/github-state.ts`, lines 178-184), while plain reload fetches and builds the current `origin/main` (`src/lib/deploy/build-from-origin.ts`, lines 341-349 and 373-400). The proposed error text and Flywheel rule therefore direct an automated unverified deploy when the older dashboard lacks `greenCommits` or the running build is off main. Remove the automated plain-reload recovery instruction from those errors and the Flywheel rule. Specify a one-time bootstrap procedure that verifies the exact commit plain reload will build, or add a pinned-commit mechanism for recovery.

## blocks-the-design: CI can turn red while the reload waits

WI-4 selects a green SHA before `acquireReloadLock`, then after the lock rechecks only whether the running build contains it (PRD lines 267-275). That lock may wait 20 minutes (`src/lib/deploy/reload-supersede.ts`, lines 182-205). During the wait, a CI rerun can change the commit's suites; `recordCommitSuite` updates the recorded status and conclusion (`src/dashboard/server/services/github-wait/commit-ring.ts`, lines 139-160), and `workflowRunsState` then no longer calls it green (`src/lib/ci/checks-rule.ts`, lines 134-145). The command can build a target that no longer satisfies FR-2/FR-3. Revalidate the chosen SHA against the dashboard's current `greenCommits` under the lock before building, and stop or retry selection if it is no longer green. Test a CI result changing while lock acquisition is pending.

## sharpens-framing: Twenty runs do not establish twenty commits

D6 says the search covers the newest 20 commits with CI (PRD line 97), and the glossary says the ring keeps 20. After a dashboard restart the ring is empty (`src/dashboard/server/services/github-wait/commit-ring.ts`, lines 5-9); its refill requests only `per_page=20` *runs* (`src/dashboard/server/services/github-wait/ci-reader.ts`, lines 83-102). Reruns can make those 20 rows cover fewer than 20 commits, so the proposed "no commit ... has passed CI yet" message can be false even within D6's promised window. Make the read fill the stated distinct-commit window, or state the smaller run window and say "no green commit is known" in the unchanged result. Add a restart/refill test with multiple runs on one SHA.
