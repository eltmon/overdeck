plan-digest: 62f14ba674311fb756f94040f00ce8c08ae1e95bec63df1725b450443ceb0994

## blocks-the-design: issue prefix eats adjacent letters

The regex prescribed in `.pan/drafts/pan-6130.md`, line 99, only rejects a digit after the issue id. Re-running that exact regex in Node gives `PAN-1A fixes => A fixes` and `PAN-1ish => ish` for issue `PAN-1`. WI-1 would create `PAN-1: A fixes` from a legitimate issue title, and WI-3 would display `A fixes` from a legitimate PR title. Require an actual end, whitespace, or specified separator after the id (with a paired closing bracket for the bracket form), and test adjacent letters as well as adjacent digits.

## sharpens-framing: old PR title fallback depends on the tracker cache

D8 in `.pan/drafts/pan-6130.md`, line 58, says the board fix shows existing bare-id PRs' issue titles. The proposed `carTitle` in lines 139–147 can only do so when `deps.issueTitle` returns a title. The production dependency in `src/dashboard/server/services/merge-train-board.ts`, lines 630–635, calls `getTrackerIssue`, which reads `lastFetchedIssues` and backfilled rows only (`src/dashboard/server/services/issue-data-service.ts`, lines 1010–1026). If that cache lacks the issue, the old bare-id PR still displays its id. The repository already has `resolveMissingIssueTitles` in `src/dashboard/server/services/issue-title-fallback.ts`, lines 115–147, for this missing-title case. Either define D8 as a cache-present guarantee and align the user-facing wording, or specify a bounded fallback that meets NFR-2's no-new-read constraint.

## sharpens-framing: squash subjects have another consumer

D7 in `.pan/drafts/pan-6130.md`, line 57, says `src/lib/flywheel/health.ts` is the only subject parser. `src/cli/commands/release.ts`, lines 252–260, reads commit subjects for release notes; lines 291–307 classify them by a leading `feat`, `Add`, `fix`, `Fix`, or `perf`. Every new `PAN-1: Fix x (#N)` subject falls into its `internal` bucket. State this release-note effect in D7, and either accept it explicitly or add a work item and test for recognizing issue-id-prefixed squash subjects.
