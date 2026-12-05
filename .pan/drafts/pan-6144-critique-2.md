plan-digest: 822ea137e3b2ad024a62f8c83fee2a17156d212ee42ee25b7e753682bc30b26e

## blocks-the-design: Missing exhaustive journal label

`src/lib/cloister/pipeline-journal.ts:36-53` defines `PipelineJournalEntryType`, and `src/lib/flywheel/board.ts:35-87` declares `JOURNAL_ACTIVITY_LABELS: Record<PipelineJournalEntryType, string>`. WI-1 adds `planning.finalized` to the union while explicitly changing nothing else in that file, and no work item touches the label map. The required `npm run typecheck` will reject the missing key. Add `src/lib/flywheel/board.ts` to WI-1's scope and add a plain-language `planning.finalized` label and a focused mapping assertion.

## blocks-the-design: Finalize entry can hide an in-flight review from pause

`src/lib/cloister/pipeline-journal.ts:263-272` makes `lastPipelineEntry(workspace)` return the newest non-`stack.*` entry. `src/lib/agents/issue-pause.ts:180-188` treats a review as in flight only when that last entry is `review.requested`, `review.dispatched`, or `review.redispatched`; `src/lib/agents/issue-pause.ts:147-155` then stops review agents on issue pause only in that case. A `planning.finalized` append after a review dispatch becomes the last entry, so pausing that issue skips its live review agents. The PRD explicitly says not to classify `planning.finalized` as housekeeping, and WI-2 writes it unconditionally on finalize. Define a review-aware lookup for `reviewInFlight` that finds an open review run despite unrelated later entries, and test the sequence `review.dispatched` → `planning.finalized` → issue pause.
