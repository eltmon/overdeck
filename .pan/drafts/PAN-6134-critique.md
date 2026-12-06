plan-digest: 51ab19eb41f6c4e0701aada99e1d810b13e02012ed9b84767a5d1312dea50869

# PAN-6134 plan critique, round 1

I re-checked the plan's core claims against commit `297e900413c`, and they hold:

- **Line references.** The cited ranges are accurate: `worktree-ops.ts` 154-163, `create.ts` 221-286, `launch.ts` `place()`, `project-repos.ts` 185-253, `concerns.md` 207-214 and `WORKSPACE-DEPENDENCIES.md` 157-167.
- **Push mechanism.** I ran an isolated Git 2.43 probe with `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1`. With `--no-track` plus the same-name config, `@{u}` is unresolved. A plain `git push` then creates `origin/feature/x` (exit 0), and `@{u}` resolves to `origin/feature/x`.
- **Agent git guard.** The guard allows that plain push. A push with no refspec is checked as `HEAD`, and the destination is the current non-default branch (`src/lib/launcher-git-guard-destructive.ts` lines 79-107 and 171-177).
- **Isolated agents.** Agent isolation P26 allows push from the sandbox. Isolated agents forward every `pan` verb to the dashboard (`src/cli/isolated-forward.ts` line 66 onward), so the launch repair runs on the host. The one exception is when the dashboard is unreachable: then the verb runs locally inside the sandbox, but a pane launch from there has no backend anyway.

The findings below are the gaps.

Disclosure: I read one file under `.overdeck/`, `.overdeck/context/codebase/concerns.md`, because the PRD cites it and WI-3 edits it. I did not read `continue.json`, `spec.vbrief.json` or any transcript.

## blocks-the-design: Delegation push check silently passes on unborn upstreams

**Evidence.** `src/cli/commands/delegation-push-check.ts` lines 33-39 guards `pan worker run --machine` (`src/cli/commands/worker-remote.ts` line 48). It counts `git rev-list --count @{u}..HEAD`, and when that command fails it returns `{ ok: true, note: "This branch has no upstream; … starts from origin's default branch state." }`.

- **Today.** A workspace branch tracks `origin/main`, so the count is the number of unmerged feature commits. A fresh workspace with local commits is refused, and the operator is offered `--push-first` or `--ignore-unpushed`.
- **After this plan.** Every new or repaired workspace has an unresolvable `@{u}` until its first push. The same command now passes with only a note, and the remote worker starts without the local commits. This is a wrong result the plan introduces, and its Non-goals declare this reader out of scope ("Changing downstream `@{upstream}` readers").

The repository already has the right fallback. `src/lib/overdeck/conversation-change-commits.ts` lines 151-163 (`readLocalShas`) falls back from `@{u}..HEAD` to `rev-list HEAD --not --remotes` when there is no upstream.

**Smallest fix.** Add a step to WI-2, or a small WI-2b. When `@{u}` fails but `branch.<current>.merge` is set (the unborn case), `checkUnpushedCommits` counts `git rev-list --count HEAD --not --remotes=origin` instead of returning ok. Add an AC: a fresh workspace with one local commit and no push is refused by the delegation push check. Move `delegation-push-check.ts` from Non-goals into scope.

While at it, list the other `@{u}` readers in the PRD with their unborn-upstream behavior, so the "unchanged" claim is checked rather than assumed:

- `continue-state.ts` line 393 throws "push it first", which is correct.
- `git-state.ts` lines 79-82 fall back to `origin/HEAD`, which is fine.
- `conversation-change-commits.ts` falls back to `--not --remotes`, which is fine.
- `delegation-push-check.ts` is the one that is wrong.

## sharpens-framing: Launch abort on config-lock contention needs a retry

**Evidence.** Every worktree of a project writes one shared `.git/config`, and `git config` takes `config.lock` without retrying.

- With a pre-existing `config.lock`, a write printed `error: could not lock config file …/.git/config: File exists` and exited 255.
- I ran 20 parallel `git config branch.fN.remote origin` writes against one scratch repo, three rounds. 9, 8 and 10 writes failed with that error.

I did not find a code path that fans `launchAgentPane` out concurrently for one project. The `Promise.all` sites in recovery, resume and dispatch do not launch panes in parallel. So a collision needs two independent launches, or a launch and another issue's workspace creation, inside the same few milliseconds. Decision 3 / FR-7 turns that transient into an aborted agent launch. The creation path has the same exposure: with `--no-track`, `worktree add` writes no config, but `configureFeatureBranchUpstream` now makes two separate locking writes.

**Smallest fix.** On a `could not lock config file` failure, retry a few times with a short backoff, for example 5 tries 50–200 ms apart. Then re-read and count "already correct" as success. FR-7 applies only after the retries are exhausted or for a non-lock error. The test must use `vi.useFakeTimers()` with `advanceTimersByTimeAsync`, per the repo's fake-timers rule.

## sharpens-framing: Three more places state the old origin/main invariant

**Evidence.** WI-3 updates only `concerns.md` and `WORKSPACE-DEPENDENCIES.md`. Three other places still assert the behavior this issue removes:
- `src/lib/overdeck/feature-branch-push.ts` lines 4-6 (module header): "A workspace's `feature/<id>` branch tracks `origin/main`, so a bare `git push` fails … `-u` would retarget `@{u}`".
- `src/lib/overdeck/planning-promotion.ts` line 839: "PAN-4683: the branch tracks origin/main, so push it with an explicit refspec."
- `docs/XBRIEF.md` line 94: "(the branch tracks `origin/main`, so the upstream is left unchanged)".

I grepped `src`, `docs`, `roles`, `sync-sources`, `configuration`, `reference` and `features` for `tracks origin/main`, ``tracks `origin/main` ``, `HEAD:refs/heads` and `upstream branch does not match`. Nothing else matched outside `concerns.md` and the drafts.

**Smallest fix.** Add the three files to WI-3 `files_scope` and AC-9, and reword each one to say the branch tracks its same-named remote branch. The explicit-refspec push in `pushFeatureBranch` stays valid, so only the comments and docs change.

## sharpens-framing: pan strike has the same defect and is not listed

**Evidence.** `src/cli/commands/strike.ts` lines 222-225 runs `git worktree add -b strike/<id> <ws> origin/<base>`, so with Git's default `branch.autoSetupMerge`, `strike/<id>` tracks `origin/main`. Launch repair skips it, because `strike/<id>` never equals `sourceBranch` (`feature/<id>`).

The impact is low. The strike prompt pushes with an explicit refspec (line 303) and forbids `pan done`. Even so, Decision 7 and Non-goals list custom scripts, scratch/main and Fly but not strike, so an implementer cannot tell whether strike is in scope.

**Smallest fix.** Name `pan strike` in Non-goals, or add `--no-track` plus `configureFeatureBranchUpstream` there as a WI-1 step. Either way, say which.

## sharpens-framing: Real-Git tests must isolate global Git config

**Evidence.** NFR-4 requires independence from the operator's Git config but names no mechanism. The suite WI-1 extends, `tests/unit/lib/workspace-manager/create-worktree-fetch.test.ts` (lines 10-17), sets only `user.email` and `user.name`, and `createWorktree` inherits `process.env`.

FR-3's plain-push result holds for `push.default` `simple` (the default), `upstream` and `current`. With `matching`, the agent git guard refuses a bare push (`launcher-git-guard-destructive.ts` lines 173-175), and with `nothing` Git refuses it. So a developer's or CI's global setting can change AC-2.

**Smallest fix.** In the WI-1 and WI-2 real-Git tests, set `process.env.GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` in `beforeEach` and restore them in `afterEach`. In WI-3, note that the plain first push relies on Git's default `push.default=simple`.

## sharpens-framing: Define read failures as skips and re-run the existing launch suites

**Evidence.** After the change, every `launchAgentPane` call that carries an `issueId` runs the repair. Ten test files reference `launchAgentPane` (`grep -rln launchAgentPane tests | wc -l` → 10). Several pass `issueId: 'PAN-1'` with a cwd that does not exist, for example `tests/unit/lib/terminal-backends/launch-cpu-class.test.ts` lines 23-24 (`cwd: '/w/feature-pan-1'`).

The monorepo fallback in `computeWorkspaceRepoRoots` returns `dir = workspacePath` with no existence check. `execFile('git', …, { cwd })` on a missing directory rejects with a spawn `ENOENT`, and the plan does not say whether a failed read is a skip or an FR-7 failure. The repair also calls `resolveProjectFromIssueSync`, which reads the real `~/.overdeck/projects.yaml` inside those suites.

**Smallest fix.** State in WI-2 that any failed read is a skip: a missing cwd, a spawn error, or a non-zero exit from `branch --show-current` or `config --get`. Only a failed write on an exact branch match triggers FR-7. Add `tests/unit/lib/terminal-backends/launch-*.test.ts` to WI-2's `verify_commands`. In suites that do not test the repair, mock its module.

## footnote: Multi-valued branch merge config breaks a plain set

**Evidence.** In a probe with two `branch.f.merge` values, `git config branch.f.merge refs/heads/f` exited 5 ("cannot overwrite multiple values with a single value"). `git config --get` returned only the last value with exit 0, so a read-then-skip can mistake that state for correct. `--replace-all` exited 0 and left one value.

**Smallest fix.** Write with `git config --replace-all <key> <value>`. Read with `--get-all`, and treat more than one value as wrong.

## footnote: NFR-5 does not bind at current file sizes

**Evidence.** `scripts/lint-file-size.sh` only gates files over `CEILING=1000` lines or files with an allowlist row. `launch.ts` has 566 lines and `worktree-ops.ts` has 571, and neither has a row in `scripts/file-size-allowlist.txt`.

**Smallest fix.** None required. The separate module is still right, but cite cohesion as the reason rather than the ratchet.
