plan-digest: 3748c85d9cfbe5c666289e0f408317de5ea4821cf64107e31a660a2a0ad5fe5a

## blocks-the-design: workspace creation makes an old spec look finalized

The PRD's D4 and FR-2 treat a matching spec's `mtimeMs >= planner.startedAt` as proof that this planner finalized. The start route writes `startedAt` before calling `spawnPlanningSession` (`src/lib/overdeck/planning-sessions.ts:398-406, 480-485`); that function creates the workspace afterward (`src/lib/planning/spawn-planning-session.ts:449-496`). Workspace creation checks out a feature branch from the default branch with `git worktree add` (`src/lib/workspace-manager/worktree-ops.ts:154-160`). If the branch already contains an older spec, checkout gives that file a new modification time after `startedAt`, even though this planner has not finalized. Its idle prose question then loses `agentTurnEnded`, directly violating FR-3. The planned “spec predates the planner” unit test does not exercise this sequence. A spec written by `completePlanningArtifacts` also gets the new mtime before subsequent commit and completion steps (`src/lib/overdeck/planning-promotion.ts:700-710, 810-814`), so a failed finalize can produce the same false handoff.

Use the existing `planning.sync` event with `status: 'completed'` as the finalize evidence, tied to this planning run, or write an equivalent durable completion marker only after successful finalize. Keep the work-agent start check if desired. Add a test that starts the planner before checking out an older spec and confirms its idle turn still appears.

## blocks-the-design: resumed planners use the wrong start time

The proposed predicate compares against `AgentState.startedAt`. The state type explicitly says `startedAt` is the first spawn, while `launchStartedAt` dates the current launch and `lastResumeAt` dates a successful resume (`src/lib/agents/agent-state-read.ts:82-89`). `resumeAgent` reuses the saved state and sets `lastResumeAt` rather than replacing `startedAt` (`src/lib/agents/resume.ts:672-685`); it supports plan agents (`src/lib/agents/resume.ts:446-455`). A planner resumed to revise a plan can therefore be idle with a real prose question while the prior plan's spec or work-agent state still dates after its original `startedAt`. FR-3 is lost again. The repo already computes a later launch time from `startedAt` and `lastResumeAt` for conversation rows (`src/lib/overdeck/conversation-row-timing.ts:80-94`).

Bind handoff evidence to the current launch generation, including `launchStartedAt` for a relaunch still in progress. Add a resume/replan test with an older finalized spec and a new idle prose question.

## sharpens-framing: finalized planners can still be sent to Jev

WI-3 says to document that a finalized planner's turn end “is not sent to Jev.” The enrichment poller schedules Jev only for `agentTurnEnded` (`src/dashboard/server/services/agent-enrichment-service.ts:308-312`), so this change stops that route. The separate parked `idle-running` route includes plan agents because its exempt roles omit `plan` (`src/lib/parked/resolver.ts:74-86, 335-349`) and schedules Jev independently (`src/lib/parked/resolver.ts:264-269`). The current Jev documentation already names both routes (`configuration/jev.mdx:98-104, 120-125`).

Limit the new sentence to the enrichment turn-end route, or explicitly change and test the parked route if the intended promise is that no finalized planner transcript reaches Jev.
