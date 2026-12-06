plan-digest: 29684baa0b6bdcd36ef1021e34d329b2422c15d8b1cdbf27b824ffc4c1b285d6

## blocks-the-design: archive append has no size bound

The 1,000-row limit applies only to SQLite transactions. PRD WI-1 lines 109–124 builds every archive line in `lines[]` and joins the whole call into one string before `appendFileSync`; WI-5 lines 242–245 passes every collected pi event in one `recordAll` call. `collectPiCostEvents()` uses an unlimited default (`src/lib/costs/reconciler.ts`, lines 495–496, 538 and 577–580), while `src/lib/overdeck/cost-archive-keys.ts`, lines 21–25, documents that the existing archive already exceeds V8's 512 MiB string cap. A sufficiently large pi collection therefore fails before any SQLite transaction, despite the plan's bounded-write claim. Use the collector's existing `maxEvents`/`onBatch` mechanism or split `recordAll` input into bounded chunks; make FR-3 mean one append per bounded chunk, and test a collection larger than one chunk.

## blocks-the-design: preflight count cannot stay exact

PRD D8, line 52, says the dry-run count and progress percentage are exact; WI-7, lines 281–289, uses that count as the fixed progress denominator. The dry-run `checkDuplicate` and later write use separate calls and transactions (WI-3, lines 208–212). Meanwhile the live cost hook inserts into the same table through `src/lib/overdeck/cost-sync.ts`, lines 46–57. If a hook inserts one of the counted request IDs between passes, the write correctly reports it as a duplicate, but the announced count is too high and the source's final progress remains below 100%. Specify the preflight number as an estimate, and make the final progress line report the actual write-pass count even when it differs from the estimate. Add a test that inserts a matching request ID between the two passes.

## sharpens-framing: later-source elapsed time starts early

WI-7, lines 289–290, constructs all three write pacers before the sequential Claude, ohmypi and codex pass (`src/cli/commands/cost.ts`, lines 135–151). WI-2 defines elapsed time on the pacer. Unless that clock starts lazily, the first ohmypi and codex progress lines include time spent on earlier sources, so their per-source ETA is wrong and their five-second report can fire immediately. Require each source's elapsed clock to start at its first write, or construct its pacer immediately before that source starts; test a delayed second source.
