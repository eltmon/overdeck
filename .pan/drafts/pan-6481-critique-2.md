plan-digest: dbf8cb9b2e7cdfd06528c9753e7233b72b51110e83b91015601335420a2a00b4

## blocks-the-design: git concurrency is limited per filter

PRD work item 5 runs `withConcurrencyLimit(..., 6)` inside each `buildLaneViews`. That helper creates a new counter for every call (`src/lib/concurrency.ts`, lines 1–37); the proposed module cache deduplicates only the same `cwd` (`.pan/drafts/pan-6481.md`, lines 255–294). Twenty simultaneous run filters with six distinct checkouts each can therefore start 120 `git status` processes on the single-threaded FUSE mount. This recreates the contention the change is meant to remove. The repository already has `createPromiseConcurrencyLimiter` for a shared limit (`src/lib/concurrency.ts`, lines 97–113). Put one module-level six-process limiter around the actual git read, and test concurrent reads of distinct `cwd` values across filter builds.

## blocks-the-design: failed git reads bypass the reuse budget

The proposed `readLaneGitFacts` returns `null` on a git error or 10-second timeout (`.pan/drafts/pan-6481.md`, lines 205–219). `readLaneGitFactsCached` stores an entry only when `facts` is non-null (lines 269–294). A checkout whose status keeps timing out thus starts another git process on every build and filter, despite the stated one-read-per-minute budget. Overloaded FUSE is exactly where this path matters. Cache a real failed read as `null` for a short, bounded cooldown keyed by the fingerprint, then retry; test repeated failures and recovery after the cooldown or a fingerprint change.

## sharpens-framing: settled git reads expire after five minutes

FR-3 says a settled read expires after five minutes (`.pan/drafts/pan-6481.md`, line 66). The exact text prescribed for `reference/lanes.mdx` says settled lanes are re-read only when the checkout changes (line 611), and the changelog says they reuse the read until the checkout changes (line 619). Both omit the timed refresh and would misstate the shipped policy. Say that settled reads are refreshed at most five minutes after the previous read, or sooner when the fingerprint changes. The same reference paragraph should say an external report appears after the next build, since Decision 5 allows 20 seconds plus one build.
