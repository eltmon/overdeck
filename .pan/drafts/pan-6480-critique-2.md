plan-digest: 48109fd7de4e58c9dcf6a5ac6ee2d2b29cf0e140aed4c446e113a5dee19ead43

## blocks-the-design: unknown old agents with open PRs disappear

The PRD explicitly accepts this in Decision 2, line 118: an issue absent from `getCachedTrackerIssues()` and stopped over seven days ago is dropped before PR derivation. That loses an agent whose PR is still in review. The current route keeps such an agent when the derived state contains an in-play PR ([listing.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6480/src/dashboard/server/routes/agents/listing.ts), lines 130–142); the proposed prefilter returns `null` first (PRD lines 560–584). The tracker cache also omits backfilled rows even though `getTrackerIssue` can find them ([issue-data-service.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6480/src/dashboard/server/services/issue-data-service.ts), lines 911–918 and 1010–1026). Require a bounded open-PR check before discarding unknown old agents, and add a regression case with a backfilled or cache-unknown open issue and an in-review PR.

## sharpens-framing: real-file fixture needs an agent role

Work item 15 specifies `state.json` fields `issueId`, `status`, and `lastActivity` for the 4,500 historical files and does not name `role` (PRD line 687). The real `listAgentStatesAsync` parses each file through `parseAgentState`, which discards a state without a valid role ([agent-state-read.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6480/src/lib/agents/agent-state-read.ts), lines 348–359 and 439–459). State explicitly that every real-file fixture has `role: 'work'` or another valid role, including the candidate and remote files, so the test actually measures 4,511 parsed states.

## sharpens-framing: cold request has no timeout criterion

The route always starts with `listAgentStatesAsync`, which stats every eligible `state.json` and reads it on a cache miss ([agent-state-read.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6480/src/lib/agents/agent-state-read.ts), lines 439–458). Work item 15 logs the cold build but asserts nothing about it (PRD line 689), although the issue is a request timeout and the plan retains this cold scan. Add a cold-build acceptance bound below the endpoint's 30-second timeout to the slow real-file test. If it fails, the plan must address that scan before claiming the timeout is fixed.
