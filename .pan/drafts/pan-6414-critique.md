plan-digest: 50e26ac0b85e5186c1f792ed7c2a52daa9a27a4eeec8a4aa651157ea6bb8d759

## blocks-the-design: A record exists before the work session

The PRD's glossary and D1 treat a work-agent record as proof that a session has been created. In `src/lib/agents/spawn.ts:714-738`, `spawnClaimedAgent` saves `state.json` with `status: 'starting'`; it calls `launchAgentPane` only at lines 849-878, after other setup. The planned `show.ts` record gate therefore delegates to `healthCommand('ping')` during that interval. `src/lib/health.ts:150-153,202` still classifies the missing session `dead`, increments failures, and writes `health.json`. A delayed or failed launch makes the false verdict durable. Handle a `starting` work record with no confirmed session as launch pending in both `show --health` and `pingAgent`/the health check, without counting a failure, and add a regression test for that state.

## blocks-the-design: Missing records do not prove an issue never started

The PRD itself defines a stateless agent as “never started, or already cleaned up,” but WI-2 emits `no work agent yet — not started` whenever both work and planning records are missing. `src/lib/agents/removal.ts:10-24` removes agent state as normal cleanup, and `src/lib/agents/state-dir-removal.ts:161-175` deletes `state.json` while retaining transcripts. A completed or cleaned-up issue can therefore be reported as never started. Use a neutral no-record message unless existing issue or pipeline history proves the issue never started; update the JSON summary, docs, and tests to match.

## sharpens-framing: Bare numeric IDs cannot reach this branch

`src/cli/commands/show.ts:254-264` advertises bare numeric IDs but returns before the health branch if `resolveBareNumericId` fails. `src/lib/issue-id.ts:134-150,183-188` resolves a number only through an `agent-<id>/state.json`, which a planning-only issue lacks. Clarify that the new behavior requires a fully qualified issue ID, or extend resolution to the planning record with an ambiguity check and add a bare-number test.
