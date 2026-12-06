plan-digest: 80147fcbe2eaa4bbebd7d979301a76d4727ce966ec9a531675df198bd2deefc0

## blocks-the-design: Connection errors can authorize a mass repair

The PRD's WI-3 widens `NO_TMUX_SERVER` but retains its broad `error connecting to` branch. In `src/dashboard/server/services/conversation-lifecycle.ts:200-225`, that branch makes `legacyCensusKnown` true and makes an unlisted legacy tmux session `sessionGone`, even when the error is `error connecting to ... (Permission denied)` or another failure that does not prove the server absent. WI-7 then ends every such active row because it requires only `legacyKnown` (`.pan/drafts/PAN-5804.md:225-230`). `src/lib/runtime-census.ts:122-140` preserves the command error in `census.error`, so this is the actual path. Narrow the known-empty test to errors that prove no server or missing binary, and add a permission-denied/error-connecting test that leaves the repair pending.

## blocks-the-design: Repair can end a row released during its scan

WI-5 filters `released_to IS NULL` only when listing rows, then specifies `UPDATE conversations SET status='ended', ended_at=? WHERE name=? AND status='active'` (`.pan/drafts/PAN-5804.md:181-184`). WI-7 awaits transcript stats for candidates before that transaction (`.pan/drafts/PAN-5804.md:225-230`). During that gap, `releaseConversation` writes `released_to` before its transfer (`src/dashboard/server/services/conversation-release-service.ts:245-253`; `src/lib/overdeck/conversation-release.ts:26-27`). The row stays active, so the proposed status-only guard still ends a newly released row, violating FR-4's release exemption. Add the ownership and archive predicates to the UPDATE itself, and test a release between list and mark.

## blocks-the-design: Live Herdr agents cannot revive after a backend switch

WI-8 revives an ended agent row only if `view.listedAlive` and then `isAlive(ts).alive` (`.pan/drafts/PAN-5804.md:252-256`). On a tmux-selected host, the view counts Herdr inventory as alive (`src/dashboard/server/services/conversation-lifecycle.ts:186-196`), while `isAlive` returns the tmux verdict without checking Herdr (`src/lib/agents/liveness.ts:201-213`). An ended row whose agent remains live on Herdr therefore stays ended indefinitely, despite positive inventory evidence; the existing conversation liveness door explicitly covers this backend-switch case (`src/lib/overdeck/conversation-liveness.ts:16-22`). Make the agent confirmation probe the backend that listed the agent, through the existing liveness oracle, and test a live Herdr agent with tmux selected.
