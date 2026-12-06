plan-digest: 22f27059805fb50606b1ca3ec5fa2e839e466d225e60098df024e42d256cc137

## blocks-the-design: Transient reads become cached absence

WI-1's `loadGitStatus` returns `null` for every rejected `git status`, including a timeout, and WI-4 caches the whole result of `getContainerStatusAsync`. The existing container reader catches every error and returns a successful `{}` at `src/dashboard/server/routes/workspaces.ts:623-624`. `createSettledTtlPromiseCache` stores any fulfilled value for its TTL (`src/lib/concurrency.ts:69-83`). A brief git or Docker failure therefore makes the agents listing and workspace detail show a missing checkout or no containers for ten seconds after the tool recovers. This repeats the transient-failure problem WI-11 is meant to fix for branch maps. Have the readers distinguish genuine absence from a failed probe and reject or retain the last good value on transient failure; add a retry-after-failure test for both cached readers.

## blocks-the-design: One tmux error marks every pane exited

WI-7 catches a failed `tmux list-panes -a`, sets `rows = ''`, then `tmuxProbesFromPaneRows` marks every listed session `dead: true`. Today `probeTmuxPanes` reads each session separately (`src/dashboard/server/services/backend-inventory.ts:151-175`), so one pane-read failure affects one session. The shared read door publishes and caches the resulting state for five seconds (`src/dashboard/server/services/backend-inventory.ts:412-433`). A single bulk command failure would report every tmux agent as exited. On bulk failure, retain the prior inventory or fall back to the existing per-session probe; test a rejected bulk read with known live sessions.

## blocks-the-design: Stack health stays stale after a stack operation

WI-4 passes `{ fresh: true }` only to `getContainerStatusAsync`, while it still calls `getWorkspaceStackHealth` separately with no containers argument. That function accepts any existing Docker lifecycle snapshot without checking its age (`src/lib/workspace/stack-health.ts:456-471`). After a start, stop or rebuild, the route can return freshly read `containers` beside `stackHealth` computed from pre-operation containers, contrary to FR-4's fresh-after-operation rule. Refresh or supply the same post-operation lifecycle data to the health call, and test the two response fields together after a completed operation.

## sharpens-framing: No-good-map fallback contradicts FR-11

FR-11 says a transient branch-list failure with no last good map returns an empty map. WI-11 instead returns `(await readLegacy(projectPath)).branches` after a transient exact-list failure, and its cache uses that map when `lastGoodBranchMaps` is empty. On Git 2.41+, the legacy path reports only 0/1 ahead counts (`src/lib/overdeck/feature-branch-cache.ts:96-121`), so a first read can expose approximate counts even though FR-11 promises empty. Choose the intended first-read behavior, make the requirement and snippet agree, and add a transient-exact-failure test with no prior good map.

## sharpens-framing: New-worktree timing test conflicts with slots

WI-8 says a new worktree measured when it first appears is not measured again until 15 further minutes. Its `nextWorktreeSlot` schedules the next fixed slot, which may be sooner: for `tickStart = 900000` and assigned slot 10, the formula returns `1500000`, only 10 minutes later. The collector's worktree loop follows that formula after every read (`src/dashboard/server/routes/resources/disk-breakdown-service.ts:397-402` is the replacement site). Change that test to assert one measurement per fixed slot in each 15-minute cycle, including the partial first cycle, or change the scheduling rule if a full 15-minute delay is required.
