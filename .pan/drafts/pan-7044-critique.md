plan-digest: a0b20584517c6a367180ae14189c8f6d5ee1fe845b9ed0cb24ed560348c34c59

## sharpens-framing: Read-only lock guarantee is too broad

FR-3 says "No read-only path takes the write lock," but the proposed default makes every unmodified `transaction()` take it even when its callback returns without writing. For example, `claimHeldKickoff` returns `null` at /home/eltmon/Projects/overdeck/workspaces/feature-pan-7044/src/lib/overdeck/conversation-kickoff-store.ts, lines 18–22; `scheduleAutoMergeWithResult` returns an existing entry at /home/eltmon/Projects/overdeck/workspaces/feature-pan-7044/src/lib/overdeck/merge-sync.ts, lines 331–340. The PRD's own caller table acknowledges such paths. Narrow FR-3 to the two named guarantees (`expireDue` with nothing due and `readCostAgentRollupSnapshot`), or include each read-only return path in the lock-free design.

## sharpens-framing: HTTP criterion is checked at service level

PRD acceptance criterion 3 and the xBRIEF say `POST /api/bot-tasks` returns 201 under the competing write. WI-3 instead adds a test that calls `svc.send(...)` directly in /home/eltmon/Projects/overdeck/workspaces/feature-pan-7044/src/dashboard/server/routes/__tests__/bot-tasks.test.ts; the HTTP route delegates to it at /home/eltmon/Projects/overdeck/workspaces/feature-pan-7044/src/dashboard/server/routes/bot-tasks.ts, lines 49–60. Either state the criterion as a service result, or add a route-level request test if HTTP 201 is the intended gate.
