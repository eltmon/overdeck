plan-digest: e1e191dc960ce6ea5d71ecc0f044be1d4b67a5be1c98d62b94a0f641983c834f

## blocks-the-design: Polyrepo sequence path misses the plan home

PRD WI-3 and `issue-state-project-root.ac3` require reading `rootA/.pan/backlog/sequence.md` after resolving a MIN issue to its project root. The route constructs that path directly at `src/dashboard/server/routes/backlog.ts:432`. But the sequence writer uses `getProjectPanPaths(projectRoot).panDir` at `src/lib/backlog/sequence-io.ts:9-10,121-122`, and `getProjectPanPaths` places `.pan` under the configured `pan_records.repo` at `src/lib/pan-dir/paths.ts:46-59`. The registered MIN project has `pan_records.repo: infra`, so its sequence is under `rootA/infra/.pan/backlog/sequence.md`. The planned test fixture would pass while the actual polyrepo route returns `inSequence:false` and default gate/planning. Resolve the sequence path through `getProjectPanPaths(projectRoot).panDir` and test the `infra/.pan/backlog/sequence.md` location.

## blocks-the-design: Cross-project sequence controls target the wrong checkout

PRD WI-3 changes only `GET /api/backlog/issue-state` to read the issue's project root (`src/dashboard/server/routes/backlog.ts:424-432`). `PickupGateControls` displays planning and gate controls when that response says `inSequence:true` (`src/dashboard/frontend/src/components/backlog/PickupGateControls.tsx:301-320`) and posts edits to `/api/backlog/sequence/planning` and `/api/backlog/sequence/gate` (`:189-208`). Both POST handlers still use `process.cwd()` to read and write sequence.md (`src/dashboard/server/routes/backlog.ts:237-253,282-296`). For an issue in another project's sequence, the controls appear but the edit fails with “issue not found” or edits a same-ID node in the dashboard project. Make the read and both mutation routes use the same issue-project and plan-home resolver, then test a cross-project gate and planning edit.

## blocks-the-design: The sequence ready field has a visible consumer

PRD Decision 5 and the xBRIEF NonGoals say no frontend reads top-level `/api/backlog/sequence` `ready`. The check disagrees: `BacklogDAG` renders `node.ready` as `✓ READY` on the node and side panel (`src/dashboard/frontend/src/components/backlog/BacklogDAG.tsx:161,231`), and its viewer fetches `/api/backlog/sequence` (`:557-564`). The classifier keeps readiness and planning separate: `state.ready` is the Ready label, while `state.planned` is spec existence (`src/lib/backlog/pickup.ts:88-99`). WI-2's `ready: state.planned` therefore marks an in-flight issue `✓ READY` even when it has no Ready label. Decide and document what top-level `ready` means, then align the DAG badge and add a test for `planned:true, ready:false`.

## sharpens-framing: Use the async project resolver in the route

WI-3 proposes a new dashboard-server call to `resolveProjectFromIssueSync`. Its implementation calls `loadProjectsConfigSync` (`src/lib/projects.ts:952-962`), while the same module's header says not to add synchronous callers in server-reachable code (`:37-58`) and provides the Effect-based `resolveProjectFromIssue` (`:1170-1175`). The existing `getProjectPanPaths` sync path is separate legacy work; this new route call adds a blocking config read on each issue-state request. Use the async resolver in the route's Effect flow and update the mock/test accordingly.
