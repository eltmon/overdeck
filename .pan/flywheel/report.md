# Flywheel report: Performance wave 2 and follow-ups

Order book `2026-12-12-performance-wave-2-and-follow-ups` (Lane A, concurrency 2). Run ended 2026-12-13.

## Shipped

All 9 items merged, deployed with `pan reload`, verified live by `buildCommit`, and closed out.

| Issue | PR | What changed |
| --- | --- | --- |
| PAN-6468 | #6491 | Antigravity sign-in mode: the model picker lists only models agy serves, and a keyring timeout no longer reads as a sign-out. |
| PAN-6479 | #6492 | Ended the transcript-cache thrashing (max=100, maxFiles=8) that cold-read 2.78 GB of live Codex transcripts every 2 s, driving the dashboard to 83% main-thread CPU and 1.7 GB RSS. |
| PAN-6481 | #6493 | `GET /api/lanes` no longer times out; the self-expiring 3 s memo that drove about half of all git spawns is gone. |
| PAN-6482 | #6495 | The system-health inotify sampler is bounded and reports the same values; `sampledAtMs` ordering fixed. Shipped by supervised handoff (deacon, TENET-10). |
| PAN-6480 | #6496 | `GET /api/agents` went from over 30 s (timeout) to 4.5 s on the live build: no scan of all 4,574 historical agent dirs, no 349 sequential `glab` calls. |
| PAN-6461 | #6498 | Settled the 9 open CodeRabbit findings on PAN-6437 (PR #6460). |
| PAN-6485 | #6500 | `GET /api/issues` no longer ships 4.1 MB of descriptions in the list, and expanded nested lanes in ConversationList are virtualized. |
| PAN-6483 | #6501 | Removed the multi-worktree git storm (211-286 per minute), the 8.65 MB `agent.turn_diff_completed` WebSocket bursts, the `activity.entry` drops, and the boot `du` storm. |
| PAN-6484 | #6503 | Faster `getAgentCostStats`, no 6,866-dir `costReconcileSweep` walk or per-file IPC flush, chunked `scanConversations`. Review caught a real rounding bug in the new `cost_agent_rollup` seed (1.95 vs 1.96) before merge. |

## In flight

Nothing.

## Parked / needs the operator

- Remove the lane and trigger CPU gates too? (The browser gate was already removed in PAN-6435.)
- PAN-6464 needs a supervised handoff (pipeline machinery): re-review after a post-approval re-push.

## Notes from this run

- PR #6496 failed once on a Vitest `EnvironmentTeardownError` ("Closing rpc while onUserConsoleLog was pending") from `conversation-messages-read-by-id.test.ts`: every test passed, but the shard exited 1. It cleared on the next push.
- PR #6503 first failed the dashboard server typecheck ratchet (14 errors against a baseline of 12). The work agent fixed it after one `pan tell` with the reproduce command.
- The scratchpad merge watcher counted CodeRabbit's COMMENTED review at the head as the head's verdict and never merged. It now reads only Overdeck's own review.
