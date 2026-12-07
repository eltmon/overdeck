plan-digest: 6b35af71d6f7951b62ce5395cdf9d442cc0cf064443b14a87a33dcfdde2f4ea0

## blocks-the-design: admission timeout silently skips the check

The telemetry row uses root Vitest, whose admission setup can wait 30 minutes (`tests/vitest-cpu-admission.ts`, lines 28 and 82–96). PRD WI-1/D-5 gives the row four minutes including that wait, then WI-1 step 5–6 returns no failure line on timeout. On a busy host, `pan done` therefore proceeds to CI without running the telemetry check—the same failure path this issue aims to remove. The smallest change is to treat an admission or execution timeout as an incomplete submission that the agent can retry without a verification attempt, or to provide a bounded wait that actually runs the check before submission. Add an acceptance case where admission exceeds four minutes.

## blocks-the-design: rebasing changes the checked tree

The proposed call is inside `runPreflightChecks`, but `src/cli/commands/done.ts`, lines 359–393, calls that preflight before `rebaseAndPushRepos`. That helper fetches the current target and rebases or merges it into the workspace (`src/lib/rebase-helper.ts`, lines 88–95 and 167–208), then pushes at lines 230–239. A row can pass on the old tree and fail on the pushed tree when target changes affect the contract. The smallest change is to run matching gates on the final rebased tree before push; split the helper's rebase and push phases or add an equivalent post-rebase check, and test a target-branch change that makes a previously passing row fail.

## blocks-the-design: timed-out self jobs leave gate children running

PRD D-5/WI-1 requires each gate to run detached in its own process group and kills that group only when the row timer fires. Dashboard self jobs have a 15-minute timeout (`src/dashboard/server/services/self-jobs.ts`, lines 29 and 267–273); their runner uses `execFile`'s timeout on the direct `pan` process (`self-jobs.ts`, lines 129–161). If the preceding preflight work uses more than five minutes, the self job can kill `pan` during the gate's ten-minute budget while the detached shell and test children continue. Unlike the existing quality-gate runner, which registers groups for cleanup (`src/lib/cloister/validation.ts`, lines 242–277), the proposed runner has no parent-death cleanup. The smallest change is to kill every active contract-gate process group when `pan done` receives termination, and verify the child process is gone after a self-job timeout.
