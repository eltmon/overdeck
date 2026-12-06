plan-digest: e0aa6538b11b1c20d8096c53398be548ceacf50807ad1ca3ba4088304298571b

## blocks-the-design: Valid final records are silently lost

The proposed reader never yields bytes after the last LF (PRD lines 167–172), and WI-4 explicitly tests that an assistant record without a final LF is not recorded (PRD lines 278–280 and 350–352). A JSONL file can end with a complete JSON object without an LF. Today's `extractCostEvents` uses `content.split('\n')` and parses that final object (`src/lib/costs/reconciler.ts` lines 321–329), so this changes a previously importable request into one that every backfill silently misses forever if the file never grows. Withholding a skip verdict only repeats the omission. Have the per-file routine parse and record a syntactically complete EOF record, while withholding the skip verdict until the file is stable or LF-terminated; add a test that reruns an unchanged, valid EOF record.

## blocks-the-design: Mixed fallback keys can double-count sidechain usage

The PRD says the parent transcript can embed subagent records (PRD line 428), and says some K3 usage records have no `requestId` but do have `message.id` (PRD lines 442–444). WI-1 leaves the top-level copy's request id undefined (PRD line 118), while WI-6 gives the subagent copy `message.id` (PRD lines 370–373). `recordInto` assigns distinct parent and subagent source paths (PRD lines 328–335). Both stores deduplicate by request id when present, otherwise by source file (`src/lib/overdeck/cost-batch.ts` lines 122–126; `src/lib/overdeck/cost-archive-keys.ts` lines 11–18). Thus the same request can become one source-keyed parent row and one request-keyed subagent row. Define and test one identity for a request-ID-less sidechain record across both paths, for example by excluding a proven parent-embedded sidechain copy when its subagent transcript is scanned. The WI-6 fixture must include that parent copy.

## sharpens-framing: An async complete-line reader already exists

`readCompleteJsonlLines` in `src/lib/conversation-search/chunker.ts` lines 283–345 already uses `createReadStream`, splits on LF, reports byte offsets, and omits trailing bytes. The PRD inventories only the synchronous cost scanner before specifying another async line splitter (PRD lines 74–75 and 139–172). Its existing reader lacks the proposed oversized-line policy and test chunk size, so reuse is not automatic. Record why a separate cost reader is needed, or extend the existing reader with the missing behavior, to avoid two drifting implementations of the same framing rules.

## sharpens-framing: Partial success loses the session count

WI-5 moves `sessionsWithNewData++` into `applyFileOutcome`, called only after `reconcileClaudeTranscriptFile` returns (PRD lines 301–307 and 339–345). The same item explicitly tests a later batch throwing after the first 1,000 events were imported (PRD lines 350–354). That result will report `eventsImported: 1000` and `sessionsWithNewData: 0`; today the reconciler increments the session count before writing (`src/lib/costs/reconciler.ts` lines 786–788). Count the file once on its first extracted or successfully recorded batch, including when a later batch fails, and assert this in the partial-failure test.
