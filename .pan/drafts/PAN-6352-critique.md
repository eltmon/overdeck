plan-digest: 1f416f856a7bc73bb98ca3affa5d299cb991395e72e0e628bda5e3571b007a02

## blocks-the-design: Previous-backend panes disappear from the inventory

PRD WI-5, line 204, starts solely from `listLiveAgentPanes()`. `src/lib/terminal-backends/inventory.ts`, lines 35–81, enumerates only the **currently selected** backend. A tmux session left running after a host switches to Herdr (or the reverse) is absent, so the banner misses a live Claude session and Move all cannot recover it. The repository already handles this case for conversations: `src/lib/overdeck/conversation-liveness.ts`, lines 125–150, combines Herdr agents with tmux sessions. Use a combined host-local inventory for this service, and test a live pane on the previous backend.

## blocks-the-design: Failed pane close still triggers an agent resume

PRD WI-6, line 255, calls `stopAgent(key)` then `resumeAgent(key)` for a live agent without checking the stop result, although the runner path at line 254 does check it. `src/lib/agents/termination.ts`, lines 213–217 and 250–260, says a failed backend close is returned as `{ outcome: 'failed' }` even while agent state is rewritten to stopped. Resuming then can leave the old-account process alive, fail over its pane name, or report a misleading result. Check the close outcome and retain a `move-failed` row without calling `resumeAgent` when closing failed; add that case to WI-6 tests.

## blocks-the-design: Busy sessions need a second click

PRD FR-6 and D-4, lines 43–49 and 68, skip a busy session and say the **next click** moves it after the refusal. WI-8, line 311, tells the operator “busy — moves when idle,” and the changelog at line 346 promises all sessions move with one click. There is no queued retry or idle transition action in WI-5/6/8, so the skipped session remains stranded after the sole click. Either queue a safe retry when it reaches a turn boundary, or change the feature promise and UI to state that the operator must click again; the former is needed for the stated one-click requirement.

## blocks-the-design: Failed moves vanish after a dashboard restart

PRD FR-6, line 49, says a failed session stays in the list with its error until a later move succeeds. WI-5, lines 220–223, stores that row only in a module-level map, and D-5, line 69, explicitly says a dashboard restart replaces it with a stopped-agent banner or ended conversation. A failed conversation then loses the account-switch action and the promised error row. Persist the minimal failure record across dashboard restarts, clear it on success, and test the list/retry behavior after reloading the service.
