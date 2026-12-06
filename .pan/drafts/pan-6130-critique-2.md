plan-digest: 1584d6c20acdafeedd03ddf649364d8cede7863c93f68366266c63c7ede8c215

## sharpens-framing: saved plan title is not necessarily the issue title

PRD D2 and FR-3 promise `<ISSUE-ID>: <issue title>`, while D3 and WI-1 read only `plan.title` through `findPlan`. `src/lib/xbrief/io.ts:509-524` resolves a local spec; `src/dashboard/server/services/issue-data-service.ts:1010-1015` holds the separately fetched tracker title. The eight matching samples cited in D3 establish no invariant if the issue is renamed after planning. An implementer following the xBRIEF will publish the old plan title and still believe FR-3 is satisfied. Smallest change: state explicitly in D2, FR-3, and the docs that the saved plan title is the source and can be stale, or specify a current-title source and a test for a renamed issue.

## sharpens-framing: finished checks can still have no ready clock

WI-7 skips zero-time `completedAt` values and returns `null` if no valid completion remains (`src/lib/cloister/batch-window.ts:65-77` is the function being changed). A completed CheckRun with only the zero time, or a successful StatusContext with no `completedAt` (`src/lib/overdeck/pr-listing.ts:44`), therefore has no `readyAt` even after all checks finish. The proposed text for `features/merge-batches.mdx` says “ready N ago” appears once every check has finished, which overstates the rule. Smallest change: say it appears once every check has finished and at least one valid completion timestamp is available; add that case to WI-7's tests if the behavior matters to the clock contract.
