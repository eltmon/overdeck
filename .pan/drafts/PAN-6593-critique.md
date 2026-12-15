plan-digest: f383db82540c2bd125d4cebec9d50cdc642d6aaf2b509fa89db5f91d5fa92f9f

## blocks-the-design: The 120-minute job can cancel before the wait reports failures

The PRD defines the window as 150 rounds × 30 seconds and requires an exit-3 message for every pending package (FR-1/FR-4, `.pan/drafts/PAN-6593.md`, lines 17 and 100–104). The existing HEAD check allows 30 seconds per package (`scripts/npm-publish-retry-safe.sh`, lines 110–114), and WI-3 keeps those checks serial within each round (`.pan/drafts/PAN-6593.md`, lines 187–225). Four listed packages whose tarballs time out consume up to 4 × 30 × 150 seconds = 300 minutes, before `npm view` time. WI-5 sets the whole job to 120 minutes (`.pan/drafts/PAN-6593.md`, line 253), so GitHub cancels the wait before it prints the promised per-package recovery messages. D-6 acknowledges the slow-HEAD case but D-7 still treats 75 minutes as the upper bound. Resolve this by specifying a wall-clock deadline that leaves room for recovery output before the job timeout, with accurate check counts, or by bounding/concurrentizing the per-package probes so 150 rounds fit the job budget.

## sharpens-framing: Tarball troubleshooting keeps the old 45-minute limit

`docs/RELEASING.md`, line 328, says a tarball failure occurs after “the same 45-minute poll.” WI-6 enumerates edits to lines 172, 228, 255, 305 and 307 only (`.pan/drafts/PAN-6593.md`, lines 281–289), and its negative grep checks `up to 45 minutes` but misses `same 45-minute poll` (line 305). The planned documentation would give conflicting time limits. Add line 328 to WI-6 and its acceptance check; describe the shared 75-minute wait there.

## sharpens-framing: The release skill still names only three packages

`sync-sources/skills/pan-release/SKILL.md`, lines 107–109, says the workflow publishes core, contracts and desktop. WI-7 edits only lines 79–81 and 114–117 (`.pan/drafts/PAN-6593.md`, lines 291–296), while its new wording says “all four packages.” Update the opening package list to include `@overdeck/okf`, noting its existing unpublished-package skip, so the skill gives one consistent account of the release.
