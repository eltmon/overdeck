plan-digest: 86a2305d32a37ce0f21b97819888eb6c9682724c51ce198e7a3e857a9be63189

## blocks-the-design: Failed liveness probes can archive live successors

The PRD's WI-5 treats a session absent from listLiveConversationSessions() as safe to archive. On a tmux host, that function returns a set even when both probes fail: tmuxSessionNames() turns a missing or failed tmux probe into [] ([conversation-liveness.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853/src/lib/overdeck/conversation-liveness.ts), lines 58–64), and the Herdr lookup also catches failure as [] (lines 122–131). A backend outage therefore looks like an empty live set and WI-5 stops every matching active successor. Make the liveness source preserve “unknown” when neither backend can establish absence, and have close-out keep those rows. Add a test for failed tmux and Herdr probes.

## blocks-the-design: Transcript staleness is mistaken for a finished turn

WI-5 archives a live session when transcriptWorking is false and the runtime state is null. Its proposed source, summarizeConversationActivity, forces isWorking false after 180 seconds without a transcript write, even if lastTurnCompletedAt is absent ([activity-summary.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853/src/dashboard/server/services/conversation/activity-summary.ts), lines 19–21 and 124–150). The PRD explicitly permits a null runtime state when the dashboard is down. A long active tool call or model turn can therefore be stopped by pan close. Require affirmative turn-completion evidence for a live session; treat stale activity without a completion marker as unknown. The existing isAtTurnBoundary rule ([liveness.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853/src/lib/agents/liveness.ts), lines 92–103) shows the repository's positive-boundary standard. Test a live, stale, incomplete transcript with a null runtime state.

## blocks-the-design: Worktree use check omits unarchived rows

WI-6 defaults unarchivedCwds to listConversations().map(c => c.cwd) (PRD line 468), but listConversations() excludes unarchived rows named agent-%, planning-%, and specialist-% ([conversations.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853/src/lib/overdeck/conversations.ts), lines 553–571). A stopped row in one of those groups can retain the same cwd without a process for pidsWithCwdUnder to find; WI-6 would remove its worktree despite D6's “no unarchived conversation” condition. Read all unarchived local conversation cwd rows for this guard, or explicitly narrow and justify D6, then test a stopped excluded-name row.

## sharpens-framing: Route-scope test still asserts admin

WI-2 changes archive to operate and says route-scopes.test.ts passes without naming a test edit. That test currently asserts requiredScopeFor('POST', '/api/conversations/conv-1/archive') is admin ([route-scopes.test.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853/src/dashboard/server/__tests__/route-scopes.test.ts), lines 50–64). Change this assertion to operate and add the matching unarchive assertion in WI-2; otherwise its required verification fails.
