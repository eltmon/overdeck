plan-digest: 808a02ae2e1d2aa59d09ac3aa3d582f5aca26bdabb52fe2572e0caa33950a5ea

# PAN-6134 plan critique, round 2

One finding blocks the design: as written, launch repair skips branches whose upstream config is missing, but FR-5 requires it to repair them. The other findings are framing and minor corrections. I checked these claims myself and found them accurate: the cited line ranges, the `createWorktree` argv, the `launchAgentPane.place()` sequence, the `resolveWorkspaceRepoRoots` branch-prefix rule (it matches `create.ts`), the fact that `pan worker run` is forwarded to the host (`self-cli-verbs/misc.ts:10`), and the claimed first-push behaviour (isolated Git probe below).

## blocks-the-design: Missing upstream config is skipped, not repaired

Evidence: FR-5 and the narrative of `repair-upstream-on-launch` both say that on an exact branch match, "missing/wrong/multiple values" are normalized. The same narrative also lists "config-read failures" as skips. The PRD's "Agent launch repair" section is more specific: "A failed read (missing cwd, spawn error, non-repository, or nonzero `branch --show-current`/config read) is a skip". `git config --get-all <key>` exits **1** when the key is absent. I checked this in an isolated repo: `git config --get-all branch.nope.merge; echo $?` printed `exit=1`. An implementer who follows the text as written (for example, with a `gitOrNull` read that skips on null) will never repair a branch that has no `branch.<b>.remote`/`merge` at all.

This state can occur in practice:
- `src/cli/commands/workspace-create.ts:262` creates workspaces through `src/lib/worktree.ts:100` (`worktree add -b <branch> <target>` from local HEAD). That path sets no upstream, and the plan does not change it.
- The plan adds a new path to this state. `createWorktree` runs `worktree add --no-track` and then `configureFeatureBranchUpstream`. If the config write runs out of lock retries, `createWorktree` returns failure, but nothing removes the worktree (`create.ts` has no `removeWorktree` on the failure path). The branch is left checked out with no upstream.

The acceptance criteria do not catch this. `repair-upstream-on-launch.ac1` and `.ac2` test only the `origin/main` case. `.ac3` tests skips. No criterion checks a matching branch with absent keys, so the defect would pass every planned test.

Smallest change: in WI-2 and the item narrative, state that a `git config --get-all` exit code of 1 means "key absent, so normalize". Only other nonzero codes, spawn errors, and failures of `branch --show-current` are skips. Add an acceptance criterion: "Given the expected feature branch is checked out and `branch.<b>.remote`/`branch.<b>.merge` are absent, launch writes `origin` / `refs/heads/<b>` before `startAgent`". Use the same exit-1 rule in `configureFeatureBranchUpstream`'s re-read after a lock retry.

## sharpens-framing: The non-goal about downstream readers reads backwards

Evidence: the PRD Non-goals list and the xBRIEF `NonGoals` both say: "Changing downstream `@{upstream}` consumers other than `delegation-push-check.ts`, task completion math, Git guards, or plan-artifact push semantics." Read literally, this says task completion math, Git guards, and plan-artifact pushes are changed. The plan changes none of them. I checked each one. `continue-state.ts:393-401` (`unpushedCommitCount`) throws "has no upstream — push it" before the first push. `plan-artifact-commit.ts:277` skips with "has no upstream". The push guard (`launcher-git-guard-destructive.ts:174-181`) checks `HEAD`'s destination for a plain push, which is the feature branch.

Smallest change: reword it as "Changing any downstream `@{upstream}` consumer except `delegation-push-check.ts` (task-completion math, Git guards and plan-artifact pushes stay as they are)". Also add one line saying that `pan task done` refuses with "no upstream — push it" until the first plain push. This is expected behaviour, not a regression.

## sharpens-framing: launch.ts is not every issue pane's chokepoint

Evidence: the PRD calls `launchAgentPane` the chokepoint for every issue agent, and FR-5 says "Before any issue-scoped agent pane starts". But `src/cli/commands/spawn.ts:160-186` (`pan spawn`, the foreman's item workers) calls `backend.workspaceFor`/`startAgent` directly. Its own comment at line 168 says it bypasses `launchAgentPane`. Those panes run in item worktrees on item branches, so the gap probably does no harm. Still, FR-5 as written overclaims.

There is a second gap. When an issue agent launches with `cwd` set to a polyrepo sub-repo instead of the wrapper, `computeWorkspaceRepoRoots` finds no nested roots. It falls back to a single `degradedPolyrepo` root, which the plan skips (`project-repos.ts:224-236`). So legacy polyrepo members are repaired only by launches whose cwd is the wrapper.

Smallest change: narrow FR-5 to "every pane started through `launchAgentPane` with an `issueId`", and list `pan spawn` item panes and sub-repo-cwd launches as known non-coverage.

## footnote: New module must reach Git through the mocked seam

Evidence: `tests/lib/workspace-manager.test.ts:13-27` mocks `child_process` and replaces `util.promisify` globally with `mockExecAsync`. `worktree-ops.ts:6,13` imports from `'child_process'` and calls `promisify(execFile)`. If the new module imports a different specifier or wraps `execFile` itself, its config writes run real Git against fake paths in the mocked polyrepo test. `createWorktree` then returns failure for reasons unrelated to the change. The narrative "Update mocked monorepo/polyrepo assertions" assumes the config calls go through the mock.

Smallest change: in WI-1, say that the module uses `promisify(execFile)` from `'child_process'`/`'util'` (the specifiers the existing suite mocks), or that the suite must `vi.mock` the new module and assert its calls.

## footnote: Lane worktrees keep the same base-tracking defect

Evidence: `src/lib/lanes/worktree.ts:53` runs `worktree add -b <branch> <path> <base>` without `--no-track`. When `base` is a remote-tracking ref, the lane branch tracks it, and `lanes/reap.ts:174`, `lanes/views.ts:121` and `lanes/report.ts:100` then count `@{u}..HEAD` against the base. The Non-goals do not mention it.

Smallest change: add "lane worktrees (`src/lib/lanes/worktree.ts`)" to the Non-goals, or file a follow-up, so the omission is deliberate.

## footnote: First-push claim verified

Evidence: in an isolated scratch repo (`GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1`), I ran `worktree add --no-track -b feature/x … origin/main` and set `branch.feature/x.{remote,merge}`. Before the push, `@{u}` failed. `rev-list --count HEAD --not --remotes=origin` printed `1`. A plain `git push` created `feature/x`. Afterward `@{u}` resolved to `origin/feature/x`. No change needed. This confirms AC-2 and the WI-3 fallback count.
