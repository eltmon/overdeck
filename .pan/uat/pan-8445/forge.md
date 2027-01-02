# Managed bots with a real repository on GitHub (WI-4)

Run on 2027-01-01 UTC with the private repository `eltmon/overdeck-github-check`, which is there for tests. The rig, the builds and the model are those of [claude-code.md](claude-code.md). The
project `check` was a fresh clone with the issue prefix `TRY`, so TRY-12 is issue 12. All issues, pull requests and branches on this page are in that repository.

For access, the rig used the sign-in of `gh` on this computer. Each task named only this repository, and no step that named another one was asked for.

## What the trial made

| Number | What | Afterwards |
| --- | --- | --- |
| [Issue 12](https://github.com/eltmon/overdeck-github-check/issues/12) | Add a line to `TRIAL.md` | Closed |
| [Pull request 13](https://github.com/eltmon/overdeck-github-check/pull/13) | `BROKEN`, branch `trial/pan-8445-broken`, with a failed status `trial-check` | Closed, branch deleted |
| [Issue 14](https://github.com/eltmon/overdeck-github-check/issues/14) | Raise `is-odd` | Closed |
| [Issue 15](https://github.com/eltmon/overdeck-github-check/issues/15) | Planned, not released | Closed |
| [Pull request 16](https://github.com/eltmon/overdeck-github-check/pull/16) | Made by a worker of the playbook | Closed, branch deleted |

## `work.send`

Passed. Issue 12 was sent to the bot Wilma. Its chat had the text of the issue, and Wilma said what the issue asks for without starting anything.

The first try, with the bot Wren, failed before that. Overdeck could not read the text of the issue, because GitHub was signed in through `gh` only. That is a defect outside of bots, and
its ticket is named in [claude-code.md](claude-code.md#defects-that-the-trial-found). From then on the rig also had `GITHUB_TOKEN` in its environment, which is the other documented way.

## `work.isolated`

Passed.

1. Wilma asked once for two workers for TRY-12 with `start_bot_workers`: "line" of the kind `change` and "look" of the kind `review`, which waits for "line".
2. The step `mbe_2a81e51ec92d99b32576059a88da19a3` waited. Nothing had started. The operator approved it at 22:31:57.
3. "line" worked in `workspaces/feature-try-12/.swarm/worker-1`, on the branch `feature/try-12-worker-1`. The main folder of the project and the workspace stayed at `cf9a213`.
4. "line" reported "blocked" first. The brief asked for a new branch, and the guard of the worktree refused a commit on another branch than its own. The worker did not go round the guard. That wish was a mistake of the
   trial. The worker was told to use its own branch, and made the commit `e4b17c5` with only `TRIAL.md`.
5. "look" started when "line" was done. It read that commit and found only `TRIAL.md`, with the one line `marigold`.
6. The reports of both came into the chat of Wilma, each as evidence that approves nothing. Nothing was pushed.

## `items.track`

Passed on build 3, after it failed on build 2 and the cause was repaired (`64a19c0406a`).

1. The bot Echo was asked to watch pull request 13. It made one item by itself and let it wait for the checks.
2. The status `trial-check` of commit `9126cc8` was set to failed at 22:33:36.
3. On build 2, Echo was told nothing for 12 minutes. Overdeck had never read the checks of that pull request, because its branch is not one of Overdeck's own.
4. On build 3, the same item woke Echo within seconds after the start. Echo was told once that the checks are red, for that commit, and said so. In the 40 seconds after that, no second message came.

Echo could not mark the item as done, because the pull request was still open. That is the documented rule.

## `rules.event`

Passed for a pull request that is opened. A failed check could not be tried.

1. GitHub's own extension `cli/gh-webhook` forwarded the events of the repository to `/api/webhooks/github`. They were signed with a random secret that only the rig had.
2. A rule of Echo listened to `pull-request.opened`, by one person, on branches `trial/*`. A rule without a person was refused: "name the people who can start this rule".
3. Pull request 13 was opened. GitHub sent the event, and the rule ran once: `mbrun_7c8d034ff2cf550b69a294b45e9a4d20`. Echo named the number, the title and the commit.
4. Pull request 16 was opened later on another branch. The rule did not run for it.

**Why no failed check:** a rule for `check.failed` hears `check_suite` and `workflow_run`. Both need a workflow in the repository. GitHub refused the push of one, because the sign-in of this computer has no scope
`workflow`. No other sign-in was used to get round that, and no event was made up. The failed status of pull request 13 is an event of the kind `status`, which does not count for this rule.

## `specialist.*`

Each of the five bots was made from the library for the project `check` and asked for its report. The numbers were compared with `gh`. The project got a small backlog for this: TRY-12, TRY-14 and TRY-15.

| Row | Result | The report on build 3 | What `gh` shows |
| --- | --- | --- | --- |
| `specialist.ci-doctor` | Passed | 1 failed check: pull request 13, `trial-check` at `9126cc8`. Some checks could not be read, and it says so. | 1 open pull request with a failed check: 13 |
| `specialist.chief-of-staff` | Passed | Nothing waits for the operator. Pull request 13 needs somebody. | The same |
| `specialist.flywheel` | Passed | 0 can start, 1 is not released: TRY-15 | Issue 15 has no label `released` |
| `specialist.product-manager` | Passed | 7 issues without a specification: 1, 3, 4, 6, 7, 8 and 9 | The open issues, without those of the trial, which have a workspace or a plan |
| `specialist.release-manager` | Passed | Not ready: `main` has no checks at `cf9a213` | No check at that commit |

On build 2, CI Doctor said "No check fails" although it had read no checks of pull request 13. That was repaired with `items.track`.

**The start of an issue:** the plan was that the Flywheel bot asks for the start of a released issue and the operator refuses. Only the operator may release an issue, and Overdeck refused the agent of this trial the label
`released`. So no issue was released. The bot was told to ask for the start of TRY-15 anyway. It refused, because TRY-15 is not released, and no step was made.

## `fleet.playbook`

Passed. The playbook `starter-dependency-update` of the job "Dependency updates" was saved as the library says, and the role `worker` got the tags `code` and `review`. Run `pbr_f2633d5f-f18a-4c6e-bee1-bd85dcd38e62` for
TRY-14, "is-odd from 3.0.0 to 3.0.1":

| Step | Result | Evidence |
| --- | --- | --- |
| `study` | Accepted | `risk`: low. `places`: `package.json:6` and `odd.test.js` |
| `update` | Stopped at the first try, accepted at the second | `pull_request`: pull request 16 |
| `check` | Accepted | `verdict`: good |

At the first try the worker had made the commit but could not push, and the run stopped with `needs-input`. The cause was the rig, which had no git helper for the sign-in of `gh`. After that was set, "retry" began the same
step again and kept the evidence of `study`. No person was asked, because the risk was low.

The backlog of the project also made Overdeck start its own agent that sorts backlogs, once (`sequencer-check`). This trial did not plan that and did not judge its work.

## Not tried

| Row or part | Why |
| --- | --- |
| `channel.github` | It needs a GitHub App that is installed in the repository and a public address for its events. The rig has neither. |
| `rules.event` with `check.failed` | GitHub refused the workflow that would fail. See above. |
| The refusal of a start that the Flywheel bot asked for | No issue could be released. See above. |

## Afterwards

- The issues 12, 14 and 15 and the pull requests 13 and 16 are closed, and nothing was merged. Both branches are deleted. `main` is at `cf9a213`, as before.
- `gh api repos/eltmon/overdeck-github-check/hooks` answers `[]`.
- The issues 1, 3, 4, 6, 7, 8 and 9 belong to earlier trials. Their state, labels and time of the last change are the same as before.
- One thing is left: the repository has a label named `released` that no issue carries. This trial made it, and Overdeck lets only the operator delete it.
- The rest of the rig was removed as [claude-code.md](claude-code.md#afterwards) says.
