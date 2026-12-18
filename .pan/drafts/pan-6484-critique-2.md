plan-digest: 448aede71b17ded1fdf19f4a7bf3c5c30bcc5c3e0bf2d8abd23676ec80ae0996

## sharpens-framing: One-statement test counts the installer lookup

The proposed `getAgentCostStats` calls `ensureCostAgentRollup(db)` before preparing `agentCostStatsSql` ([PRD](.pan/drafts/pan-6484.md), lines 403–417). `ensureCostAgentRollup` calls `installState`, which prepares a `sqlite_master` query even when installed (lines 232–240 and 288–291). Thus a spy on `db.prepare` sees at least two prepares, contradicting WI-2's “exactly one statement is prepared” test (line 451) and `agent-cost-stats-read.ac2`. The existing `ensureCostSessionRollup` documents the same installed fast path as one `sqlite_master` read (`src/lib/overdeck/cost-session-rollup.ts`, lines 139–147). Change the test and acceptance criterion to count one *cost-stat SELECT* per call, while allowing the installer check; the single SQLite snapshot claim then remains testable.

## sharpens-framing: Share the Pi non-transcript names

WI-6 creates a second `NON_TRANSCRIPT_JSONL` set in `src/lib/costs/reconciler.ts` ([PRD](.pan/drafts/pan-6484.md), lines 651–663), but `src/lib/runtimes/storage/pi.ts`, lines 25–31, already owns that set for `findPiTranscriptPath` (lines 48–51). The proposed new set excludes `appserver-events.jsonl` while the existing resolver still treats it as a Pi transcript candidate. Export and extend the runtime-owned set, then use it in the reconciler, or specify why the two consumers must differ and test that difference. This keeps cost discovery and Pi session resolution consistent as the reserved filenames evolve.

## sharpens-framing: A stopped scan reports completion

The new runner breaks when `shouldStop` becomes true and returns accumulated counts as a normal `ScanResult` ([PRD](.pan/drafts/pan-6484.md), lines 1023–1055). WI-15 passes the rescan scheduler's `stopped` flag to it (line 1076), while the scheduler logs any resolved result as `scan complete` (`src/dashboard/server/services/conversation-rescan-scheduler.ts`, lines 33–45). A shutdown during a multi-chunk scan therefore reports a partial scan as complete. Return an explicit cancelled outcome or make the scheduler suppress the completion log when stopped; add a caller test for stopping after the first chunk.
