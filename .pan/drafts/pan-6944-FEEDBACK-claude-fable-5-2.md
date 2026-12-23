# PAN-6944 PRD review — claude-fable-5-2

- **Reviewed:** `.pan/drafts/pan-6944.md` at `09032f75144` (source references checked against the same tree, whose parent is the `a0efd2dbc0b` the PRD cites).
- **Against:** GitHub issue 6944 and the source in this worktree.
- **Date:** 2026-12-20.
- **Method:** read the PRD and the issue, checked about 100 symbol and line references with grep, then read the merge door, merge-set gate, merge verification, derived issue state, git guard, verification runner, order-book eligibility and workspace code the PRD builds on. Nothing was run. No second reviewer was used.

## Verdict

**Revise before planning. Not ready to implement.**

The direction is right and the scope matches the issue. The glossary, the numbered requirements, the worked example and the one-to-one acceptance criteria are all in place, and the code references are accurate with four small exceptions (see "Reference check").

The PRD is not ready because five of its central claims do not hold against the source as written. An executor that follows the given before/after snippets would ship a merge door that still takes the one-PR path, a git guard patch that never runs for a member worktree, and a release wait that no server code enforces. Each is fixable with a bounded PRD edit. Findings F1 to F5 block planning. F6 to F10 should be settled in the same revision. The rest are smaller.

## What already holds up

These need no re-check.

- **Scope.** All seven proposal points and all four "Done when" bullets of the issue are covered. The deferrals (nested polyrepos, saved groups, remote and container workspaces, swarm slots, strikes) are reasonable and stated.
- **Known downgrade paths.** The PRD correctly names the two existing weaknesses in set completeness: `requireCompletePolyrepoMerge` accepts a missing merge set (`src/lib/cloister/merge-verification.ts` line 107, `if (!mergeSet || mergeSet.repos.length <= 1) return mergedResult`), and `resolveMergeSetMembers` counts `no-changes` as landed (`src/dashboard/server/routes/workspaces/polyrepo-merge-members.ts` line 75). Item 7 forbids both.
- **Verification base.** The item 6 "Current" line is exact (`src/lib/cloister/verification-runner.ts` line 394), and the diagnosis is right: one `changedBase` and one project's gates serve every root.
- **First-clone substitution.** `registeredCheckout` falls back to `repos[0]` (`src/lib/git/trusted-git-env.ts` line 88). Item 1's "never substitute the first clone" targets a real behavior.
- **`add-repo` compatibility.** Today a project-only `pan workspace add-repo <ws> --project <key>` on a single-repo project fails with "does not use polyrepo workspace" (`src/cli/commands/workspace-maintenance.ts` lines 240–244), so reusing that shape for attach breaks no working script on single-repo homes. See F13 for the one polyrepo edge.
- **Intra-issue release ban.** Refusing a release dependency inside the same issue is consistent with whole-set approval and with the issue's example, where the library is its own ticket.

## Blocking findings

### F1. The merge door still takes the one-PR path, and the PRD's own partial-merge example is refused

**Problem.** Item 7 replaces one predicate and says the full multi-repo path then applies. It does not, for four reasons.

**Evidence** (all in `src/dashboard/server/routes/workspaces/merge-ops.ts` unless noted).

1. Line 418 enters the multi-repo branch only when `isPolyrepo && projectConfig?.workspace?.repos`. A single-repo home has no `workspace.repos`, so after the PRD's swap at line 410 the code still falls through to "Monorepo / single-repo merge" at line 718, which merges `monorepoMergeSet?.repos[0]` and runs `postMergeLifecycle`. That is the one-PR closure FR-7 forbids.
2. Lines 498, 504, 634 and 648 locate each member at `join(workspacePath, repo.repoKey)`. For the home that path is `<workspace>/service`, which does not exist, so the door reports "Workspace repo service is missing". Members under `.members/` are not found either. The PRD names only `src/lib/rebase-helper.ts` line 74 for this pattern. `src/lib/review-artifacts.ts` line 72 has it too.
3. Lines 601–604 run post-rebase gates with the home `projectConfig`, the home `workspacePath` as cwd and the home workspace env for every member. Line 631 reads `ci: none` from the home config's `repos` list.
4. Lines 246 and 278 refuse with "Already merged" when `getDerivedIssueState` says `merged`. For a non-polyrepo project that state comes from the home repo's PR alone: `readPrWithGh` picks `choosePrForBranch(await listRepoPullRequests(projectPath), branch)` (`src/lib/overdeck/derived-issue-state.ts` lines 440–446) and `deriveState` returns `merged` on `facts.prMerged` (line 212). In the PRD's outcome step 4, service merges first. From then on the issue derives as merged, and the retry of the deploy merge is refused. The PRD never cites `derived-issue-state.ts`.

Also, the merge queue is keyed by the home prefix (`getCurrentMerge(projectKey)`, `enqueueMerge(projectKey, …)`, lines 282–296). A spanning merge writes to the member project's target branch without holding that project's queue.

**Fix.**
- Add a work step for the derived state: a spanning issue is `merged` only when every required member PR is merged, and it exposes "1 of 2 PRs merged" as a distinct fact. List every reader that acts on `state === 'merged'` (the door at 278, close-out, the reaper, the out-of-band sweep) and state the required behavior for each.
- Replace the single before/after at line 410 with the full list: the gate selection at 265, the branch condition at 418, the four `join(workspacePath, repo.repoKey)` sites, the per-member gate config at 601–604 and `strictPipeline` at 631. Say that member directories come from the trusted roots.
- Decide the queue rule: take the merge slot of every member project in a fixed order (project key order) before the first merge, or state why the home slot is enough.

### F2. Closure can still bypass the complete-set proof

**Problem.** Item 7 says the same proof applies before tracker closure and cites `merge-verification.ts` lines 101–118 and 148. Three branches of `verifyMergedBeforeLifecycle` return `merged: true` without reaching `requireCompletePolyrepoMerge`.

**Evidence** (`src/lib/cloister/merge-verification.ts`).
- Lines 163–182: a caller that passes `verifiedMergedRepos` (UAT batch promote) gets `merged: true` from ancestry of the listed repos only.
- Lines 219–226 and 256–264: `verifiedMergedRef` is accepted on `git merge-base --is-ancestor <ref> origin/main` in the home `projectPath`. The target is hard-coded to `origin/main`, which is wrong for a member whose default is `development`.
- Lines 229–232 and 266–268: `allowVerifiedNoPrMerge` accepts "no PR found".
- Line 184 onward resolves one `owner/repo` from the issue ID, so the PR oracle reads the home repo only.

**Fix.** Name these branches in item 7. For a spanning issue, each must either run the complete-set proof or refuse. Add a test "verified ref or batch evidence for one member cannot close a spanning issue" to `tests/integration/member-close.test.ts`.

### F3. The git guard patch never runs for a member worktree

**Problem.** Item 4 inserts a check inside `BRANCH_CHECK_SH`. The guard exits before that block for anything outside one directory.

**Evidence** (`src/lib/launcher-git-guard.ts`).
- `buildGitGuardLines(agentId, guardRoot, …)` takes one root. Its only caller passes `config.workingDir` (`src/lib/launcher-generator.ts` line 403).
- Lines 686–695: a target that is not `$_OVERDECK_GUARD_ROOT` or below it runs `exec "$_OVERDECK_REAL_GIT" "$@"`. The branch check at line 696 comes after.
- The PRD puts members at `<home-workspace-parent>/.members/<key>/feature-<issue>`, a sibling of the guard root. So commit, merge, cherry-pick, rebase, stash and `reset --hard` in a member worktree all pass unguarded.
- The push guard covers other checkouts only of the one repository in `_OVERDECK_GUARD_COMMON` (lines 612 and 690). A push from a member worktree, or from the member project's primary clone, to its default branch is not checked.
- The snippet's `$member_top` is never defined, and a single value cannot describe two or more members. As written, `[ "$_overdeck_top" != "$member_top" ]` would also refuse the home.

The basename convention itself is fine: a member directory named `feature-svc-42` yields the expected branch `feature/svc-42` at lines 271–284 once the check is reached.

**Fix.** Rewrite the item 4 guard step:
- `buildGitGuardLines` accepts a list of guarded roots and a list of common git dirs, written into the shim at launch from the trusted member roots.
- The root test at lines 687–695 matches any listed root. The push test matches any listed common dir.
- A commit, push, merge or cherry-pick whose common dir is a member's but whose toplevel is not that member's assigned worktree is refused. This covers the member project's primary clone.
- Give the before/after for lines 607–620 and 686–696, not for line 294.

### F4. No server code enforces order-book prerequisites, so the release wait has no enforcement point

**Problem.** Item 5.3 adds a release condition to `evaluateOrderDispatchEligibility` and says to feed it to "the actual dispatch paths in item 3". Those paths do not evaluate prerequisites today.

**Evidence.**
- Grep finds one non-test caller of `evaluateOrderDispatchEligibility`: the dashboard frontend, `src/dashboard/frontend/src/components/orders/itemStatus.ts` line 113.
- Grep finds no server use of `prerequisite-unmet` outside `src/lib/orders/eligibility.ts`. `AutonomousWorkDispatchInput` (`src/lib/cloister/autonomous-work-dispatch.ts` lines 17–23) carries `activeBookMember` and no prerequisite field. The spawn route only passes `offBook` through as a flag (`src/dashboard/server/routes/agents/spawn-issue.ts` lines 248 and 915).
- The picker is the Flywheel loop skill. `sync-sources/skills/pan-flywheel/SKILL.md` line 190 tells the agent to pick an issue whose "prereqs are terminal". `src/lib/cloister/flywheel.ts` lines 1–16 confirm the Flywheel is a conversation running a skill, with no server-side run.

So acceptance criterion 5 ("zero starts before the qualifying tag") rests on an agent reading a prompt, and an operator `pan start SVC-42` would start the consumer. Item 5.4's "use normal pickup for a pending issue" names no callable function, because pickup is the skill's decision. Item 9's "No change to agent policy or bundled rules" contradicts this: the skill must learn about release waits.

**Fix.**
- Add a server refusal at the start door (`pan start` and the spawn-issue route): an issue in an active book with an unmet release prerequisite is refused with the "Waiting for library tag v2.4.0" text, unless the operator passes an explicit override. State whether ordinary prerequisites get the same refusal or stay skill-enforced, so the two kinds do not diverge silently.
- Add `sync-sources/skills/pan-flywheel/SKILL.md` and `sync-sources/skills/pan-orders/` to the work items. A commit that edits the Flywheel skill needs a `Prompt-Change:` trailer or `lint:prompt-trailer` fails.
- For a book-level wait, define resumption as "the next Flywheel tick finds the item eligible". Then "resume once" follows from the existing in-flight check, and the wakeup reservation in 5.4 is needed only for task-level waits (see F7).

### F5. Returning several repos from the project resolver flips the wrapper-layout assumption across the codebase

**Problem.** Item 1 changes `resolveProjectReposFromResolvedIssue` to return one entry per member. Many callers treat "more than one repo" as "polyrepo wrapper layout", where the workspace root is not a code repository and each repo sits at `<workspace>/<repoKey>`. A spanning issue has more than one repo but a home that is itself the workspace root.

**Evidence.**
- `computeWorkspaceRepoRoots` (`src/lib/project-repos.ts` lines 206–241): with `repos.length > 1` it looks for `join(workspacePath, repo.repoKey)` and, finding none, returns the workspace root flagged `degradedPolyrepo`, which head snapshots treat as unreadable.
- `buildMergeSetForIssue` sets `workspaceType: repos.length > 1 ? 'polyrepo' : 'monorepo'` (`src/lib/merge-set.ts` line 64). `withConfiguredRepos` does the same at line 101.
- The verification runner derives `isPolyrepo` from the roots and then disables the clean-target-merge skip (`src/lib/cloister/verification-runner.ts` lines 270 and 287).
- Two different predicates are in use: the configured `workspace.type === 'polyrepo'` and the shape test (`repos.length > 1`, `root.isPolyrepo`, `workspaceType === 'polyrepo'`). Grep counts 82 such checks in 61 non-test source files, including `sync-main.ts`, `review-context.ts`, `review-run-head.ts`, `verified-head.ts`, `workspace-pr-head-sync.ts`, `uncommitted-work.ts`, `closed-issue-workspaces.ts`, `workspace-manager/remove.ts`, `slot-merge.ts` and the merge-train services. A spanning issue satisfies the shape test and fails the config test, so the two groups of callers disagree about it.

The PRD says "keep the existing multi-repo representation and distinguish registered members by the host record and plan" (item 6) but lists fewer than ten of these sites.

**Fix.** Make the layout explicit, and make the audit a work step.
- Add a field such as `layout: 'single' | 'wrapper' | 'members'` to `WorkspaceRepoRoot` and to the merge set, set by item 1. State that `isPolyrepo` keeps meaning "wrapper".
- Add a table to item 1 that lists every file from the grep with one decision each: "use roots unchanged", "branch on layout" or "refuse a spanning issue here". The executor must not make these calls.
- `removeWorkspace` (`src/lib/workspace-manager/remove.ts` lines 53–75) removes worktrees only for `workspaceConfig.type === 'polyrepo'`, from the home config. Item 7 cites line 23 but not this branch.

## Findings to settle in the same revision

### F6. The PRD adds stored state that the project's core rule forbids, and membership is recorded four times

**Problem.** `CLAUDE.md` states: "Overdeck stores no status it can derive", and the pipeline journal "is the one piece of stored pipeline state". `polyrepo-merge-members.ts` lines 8–11 repeat it: "nothing stores a verdict". The PRD adds, without a stated reason:

- a host membership record (`issue-members/<issue>.json`), with `preparing` and `ready` states (item 1, item 2);
- `plan.memberProjects` (item 4) and `memberProjects` on the book item (item 3, item 5), next to the merge set, so membership lives in four places despite the item 1 title "Represent membership once";
- a host wait record with the first accepted tag object (item 5.2);
- a wakeup reservation (item 5.4);
- recorded landings with merge commit and reviewed head, and a durable completion marker (item 7).

Item 1 then needs a rule for three-way disagreement ("cross-check the host record, plan and merge set"), which is the cost of the duplication.

**Fix.** For each record, either derive it or justify it in one sentence and give its exact path and TypeScript shape.
- Membership: name one authority. Git already records it: each member clone lists a worktree at the deterministic path on `feature/<issue>`. The book item's `memberProjects` is a request, and the plan's list is a copy checked at finalize. If the host record stays, say why git worktree state is not enough (the `preparing` phase is the likely reason) and state that the other three never override it.
- Landings: the forge already answers which PR merged and with which commit. `resolveMergeSetMembers` re-reads it on every attempt, which is how a half-landed polyrepo set resumes today.
- Completion marker: say why reading tracker state under the issue lock is not enough.
- Give the path through `getOverdeckHome()`, not "the host's Overdeck data directory".

### F7. Release resumption names mechanisms that do not exist

**Evidence and gaps.**
- **Landing commit.** Item 5.2 requires "the producer's … recorded landing commit". `MergeSetRepoState` has no merge-commit field (`src/lib/merge-set.ts` lines 15–30). A producer such as LIB-7 is an ordinary single-repo issue whose workspace is gone after close-out. The PRD must name the source. The forge has it: the merged PR for `feature/lib-7` in the producer's repository.
- **Suspend and resume.** Item 5.3 says "suspend the worker and release execution capacity", and 5.4 says "normal work resume for a pending task". Grep finds no suspend primitive for a work agent. An idle agent with unpushed commits gets a nudge after 20 minutes (`src/lib/cloister/deacon-lite.ts` lines 71–78), so a task-level wait would be nagged hourly unless the stuck check learns about waits.
- **Acknowledgment.** "Mark delivery only after acknowledgment" (5.4) names no protocol.
- **Lane slot.** Outcome step 1 says a book-level wait takes no lane slot. For a task-level wait the PRD says both "release execution capacity" and "keep book ownership and budget accounting". It must say whether the lane slot is held.
- **Tag and package.** 5.5 says a missing package leaves the task incomplete "for retry" but defines no retry owner, delay or limit. Registries often lag the tag by minutes.
- **Tag ancestry.** The proof "landing commit is an ancestor of the tag" fails for a release cut from a release branch with a cherry-pick. State that this case is unsupported and what the operator sees.
- **The DAG change.** `getDispatchableItems` has two callers, swarm dispatch and restart (`deacon-swarm.ts` line 820, `lifecycle-restart.ts` line 886). Swarm slots are out of scope, so the in-scope enforcement point for a single work agent is the claim check, not the DAG filter. The snippet is correct but is not where the wait is enforced.

**Fix.** Split release waits into two levels.
- **Book-item waits (keep in this change).** They satisfy the issue's "Done when". With F4's start-door refusal they need no suspend, no wakeup reservation and no acknowledgment. Record the accepted tag commit in the consumer's pipeline journal at start and pass it to the work prompt.
- **xBRIEF-item waits (defer, or specify fully).** If kept, the PRD must name the function that parks a work agent, the function that resumes it, the stuck-check exemption, the lane rule and the `pan done` behavior with a waiting item.
- State the package retry rule, for example a `verify_commands` entry on the consuming item (the field exists, `src/lib/xbrief/types.ts` line 68) that the agent reruns with a stated limit before it reports a block.

### F8. Each member project's own merge automation can see the member PR (open question, partly verified)

**Evidence.** Per-project readers map a branch name to an issue ID inside each registered project:
- `listScheduleCandidates(projectPath)` reads the project's open PRs and builds a candidate from `row.headRefName` (`src/dashboard/server/services/auto-merge-scheduler.ts` lines 183–209). The scheduler loops over every registered project (lines 354–360).
- The ready set does the same (`src/lib/overdeck/ready-set.ts` lines 236–249). For a GitHub single-repo project the row itself decides readiness (lines 283–292 and the module header).
- Batch promotion merges in the project root (`src/lib/cloister/uat-promote.ts` lines 863 and 954) and proves the merge through the `verifiedMergedRepos` branch named in F2.

So the `deploy` project's scheduler and train will list `feature/svc-42` as issue SVC-42. I did not trace the gate to its end, so I cannot say whether it merges the deploy PR alone or refuses. The PRD does not mention the merge train, the ready set or UAT promotion, while FR-7 says "all merge and closure paths".

**Fix.** Trace these three paths and record the result in the PRD. Then choose one: refuse attachment when a member project has the merge train or UAT promotion enabled (cheapest for a first version, and consistent with the PRD's "explain an unsupported mode before allocating resources"), or name the sites and the required behavior. Add `src/lib/cloister/manual-merge-reason.ts` to item 7, since it decides the manual-merge rule the PRD refers to.

### F9. Member worktrees are created but never provisioned, and most harnesses cannot be given the extra directories

**Evidence.**
- Item 2 extends `createWorktree` only. Home workspace creation also renders the devcontainer, writes env files and installs dependencies (`src/lib/workspace-manager/create.ts` lines 160, 374–379 and 600–617; `src/lib/workspace-manager/dependency-install.ts`). Without an install step the member project's own test command fails in item 6.
- Item 4 says to "supply those additional directories at launch, including `computeCodexCommandTokens`". Grep finds extra-directory support for one harness only: `kimiCodeAddDirs` (`src/lib/launcher-generator.ts` lines 128 and 899). `src/lib/launcher-codex-command.ts` has no such option. The project supports eleven harnesses.
- "Container workspaces" are deferred, but the PRD gives no test for what makes a member project one.

**Fix.**
- Add a provisioning step to item 2: dependency install through `dependency-install.ts` per member, env file handling, and an explicit refusal (before any worktree is created) for a member project whose config needs Docker or a devcontainer. Name the config fields that trigger the refusal.
- Add a harness table to item 4: for each harness, the flag or config that grants a directory, or "refused before launch". List the first-version harnesses by name.

### F10. The per-member verification extraction is underspecified

**Evidence.** The PRD's "Change" is a three-line loop calling `verifyMember`. The code between the cited lines is home-rooted in several ways: `findProjectByPath(workspacePath)` selects the home config (`verification-runner.ts` line 268), the placeholders `WORKSPACE_PATH`, `PROJECT_PATH` and `COMPOSE_PROJECT` are built from the home (lines 386–408), and the CI verdict head assumes a primary member (line 423).

**Fix.** List which blocks run once per member (target sync, gate selection, tests mode, placeholders, gate execution, CI verdict lookup, test-skip and contract gates) and which run once per issue (cycle counting, the journal entries, the feedback file, the aggregate outcome). Say where a member's result is stored and how one feedback file names failures from two projects.

## Smaller findings

### F11. One branch for nine items, with no named switch, and two open issues absorbed

- "Keep attachment disabled until the full lifecycle passes item 9" names no config key or flag. Name it, and say which entry points read it.
- The change spans workspace creation, order books, xBRIEF, the guard, verification, review, merge, close-out and the dashboard, and several touched files are large (`merge-ops.ts` is 1,825 lines; the file-size guard applies). Consider an epic with three shippable parts behind the switch: spanning core (items 1, 2, 4, 6, 7, 8), cross-project books (item 3), release waits (item 5). If it stays one issue, say so and say why.
- Issue 6943 (cross-project PRD lookup) is open with no PR. "If that fix lands first, extend its lookup" leaves the order to the executor. Decide: this change implements 6943 and closes it, or 6943 is a stated prerequisite.
- Issue 6303 offers two options (scope reads to the caller's project, or document cross-project reads). The PRD picks the first while FR-4 lets a book hold issues from several projects. State the rule that reconciles them: which caller may read a book that contains an issue from another project.

### F12. Required surfaces are missing from the work items

- `changelog.d/pan-6944.md` (`CLAUDE.md`, "Changelog entries").
- For the new `GET` and `POST /api/issues/:id/members`: an entry in `src/dashboard/server/route-scopes.ts`, a no-loss-matrix row and the route-list contract checks in `scripts/contract-gates.json`.
- MCP tools: `add_order_book_issues` and `update_order_book_issue` build their own argument schemas (`src/lib/mcp/tools-orders.ts` lines 243–310). The PRD cites only `withProject` at line 32, so agents could not set `releasePrereqs` or `memberProjects`.
- Skills: `sync-sources/skills/workspace-add-repo`, `pan-orders`, `pan-workspace` and `write-xbrief` describe the commands and the plan schema this change alters. Item 9's "No change to agent policy or bundled rules" should become a list of the skills that change.
- `docs/WORKSPACES-AND-PROJECTS.md`, `docs/MERGE-WORKFLOW.md` and `docs/PIPELINE-GATES.md` describe the behaviors items 2, 6 and 7 change. Item 9 lists three other docs.

### F13. Attach edge cases

- **No way out.** A required member with no diff is "an incomplete task" (item 6), and the set freezes on the first claim or PR (item 2). If the work turns out not to need a member, the issue can never merge. Add an operator detach for a member with no commits and no PR, followed by re-finalization.
- **Self-attach on a polyrepo home.** The item 2 rule (`options.project && !repoNames.length && !options.group && !options.new`) also matches a polyrepo home's own key. Attach only when the key differs from the resolved home.
- **`pan start`.** The issue says a ticket "can start with worktrees in two registered projects". Item 2 covers `pan workspace create` and `add-repo` but not `pan start` or the spawn-issue route. Say how members are given at start, or that the book item's `memberProjects` is the only automatic path.
- **Dot directory.** Sixteen source sites read the `workspaces/` directory. Most filter on a `feature-` prefix, so `.members` is probably ignored, but add a checkpoint to confirm the unfiltered ones (`deacon-workspaces.ts` line 26, `disk-breakdown/measure.ts` line 258, `resource-discovery.ts` line 641).

### F14. The authorization model is not defined

The PRD says "check both project permissions", "authorized project picker" and "caller scope" without saying what a permission on a project is. State the rule per token role. A workable one: operator, conversation and Flywheel tokens may attach any registered project; an isolated agent token may not attach, and `isolatedAgentFence` (which limits such a token to its own issue's sessions) decides reads.

### F15. Helper names in snippets have no signature

The "Change" snippets call `attachRegisteredProject`, `createHomePrdLookup`, `releasesSatisfied`, `recordMemberArtifact`, `requireMemberConfig`, `verifyMember` and `requiresMergeSet`, and item 8 names `MemberChanges`. None has a signature, return type or home module. The host record and wait record have field lists in prose but no interface. Add a short "New symbols" table: name, file, signature, one-line contract.

## Reference check

About 100 references checked. Every cited file exists and every cited symbol is present. Four are imprecise.

| PRD text | Actual |
| --- | --- |
| `src/lib/orders/validate.ts` lines 233–244 (`validateBookForStart`) | `validateBookForStart` starts at line 107. Lines 233–244 are the `missing-prd` loop of the validator above it. |
| `src/dashboard/server/routes/issues.ts` line 324 (`postIssueStartPlanningRoute`) | Line 322. |
| `BranchReviewPage.tsx` lines 89–90 (`branchReviewPath`) | Lines 89–90 are a `navigate({...})` call. `branchReviewPath` is imported at line 14 and used at line 41. |
| `src/lib/cloister/reap-issue-residue.ts` lines 83–109 (`requireBranchCovered`) | `requireBranchCovered` is an option passed to `verifyBranchMergedImpl` at line 96, not a function. |

One citation is accurate but misleading: `src/lib/launcher-codex-command.ts` line 67 (`computeCodexCommandTokens`) exists and has no extra-directory option (see F9).

## Suggested order for the revision

1. Decide F11 (one issue or three parts, the switch name, the fate of 6943 and 6303).
2. Settle F6 (one membership authority) and F5 (explicit layout plus the site table), because items 1, 6 and 7 depend on them.
3. Rewrite the merge and closure steps for F1 and F2, and record the F8 trace.
4. Rewrite the guard step for F3.
5. Rework item 5 for F4 and F7 (start-door refusal, book-level waits first).
6. Add F9, F10, F12 to F15, and correct the four references.
