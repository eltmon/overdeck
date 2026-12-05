plan-digest: 31badbc7ef76e75b67f880fad9a883277a72907b45f35c0f607e95761fec1a5a

## blocks-the-design: PLAN READY can mean an unfinished draft

The PRD's FR-4 and WI-1 explicitly return `PLAN READY` for `phase === 'plan'` even when `planComplete` is false, and require a test for that case (`.pan/drafts/PAN-6067.md`, lines 54, 165, 176). The lane does not prove completion: `deriveState` returns `planned` from `specExists` (`src/lib/overdeck/derived-issue-state.ts`, lines 229–236), and `specExistsFor` checks for a spec filename without reading its status (lines 535–542). The separate `planningComplete` read requires a finished status (`src/dashboard/server/services/issue-data-service.ts`, lines 186–190); `isPlanningComplete` explicitly rejects a `draft` plan (`src/lib/xbrief/__tests__/io.test.ts`, lines 626–632). An interrupted planner can therefore leave a draft spec, no pane, and a Plan-lane row that falsely says PLAN READY or PLAN RELEASED. Make readiness require `planComplete` in both lanes; give the unfinished, pane-free case an honest non-pulsing verb and test it.

## blocks-the-design: WORK STOPPED lacks proof of a stopped run

WI-1 treats any `work`/`strike` record as proof the agent ran and returns `WORK STOPPED` for every remaining case (`.pan/drafts/PAN-6067.md`, lines 143–168). Yet `spawn.ts` saves a work agent with `status: 'starting'` before launch (`src/lib/agents/spawn.ts`, lines 715–740), and the remote path does the same before its lifecycle transition (`src/dashboard/server/routes/agents/spawn-helpers.ts`, lines 155–179). During a normal launch, a pane-free Work row will falsely read WORK STOPPED. With no record, a branch ahead of main also derives `working` (`src/lib/overdeck/derived-issue-state.ts`, lines 229–232), so the fallback labels never-started manual work as stopped. The proposed PAN-5986 test cements the first error. Require evidence of an actually stopped work run before using WORK STOPPED; distinguish launching and never-started states in the helper and row tests.

## sharpens-framing: Work tile counts issues but says agents

FR-6 specifies `Map` entries keyed by issue and counts entries with `workActive`, while the tile subtitle becomes `active work agents` (`.pan/drafts/PAN-6067.md`, lines 50, 57, 236–239). `BackendPane.role` includes separate `work`, `worker` and `strike` panes (`packages/contracts/src/backend-pane.ts`, lines 11–22), so two active agents on one issue produce tile value 1. Make the subtitle describe active issues, or change the metric to count distinct active agent panes and adjust the requirement and tests.

## sharpens-framing: Recovery instructions assume a saved session

WI-5 says WORK STOPPED users should run `pan resume <id>` to resume its saved session (`.pan/drafts/PAN-6067.md`, line 247). The planned verb covers any work agent record without a pane, but `assertCanResumeSession` requires a saved, resumable session (`src/lib/work-agent-lifecycle.ts`, lines 194–200, 240–243); the CLI itself suggests `pan start` when there is no saved session (`src/cli/commands/resume.ts`, lines 34–51, 59–65). Have the troubleshooting text tell users to follow `pan show`'s recommended action, with `pan resume` only when the saved session is resumable.
