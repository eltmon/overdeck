plan-digest: 6aecf5665d14b851fcd041b80d0579540837c28c54b1166b8031bb3ffb73150e

## blocks-the-design: Cold book reads never acquire merge facts

The PRD makes `peekMergeLanding` return null until a PR listing has settled (PRD lines 58–65, 84), and WI-3 makes `readBookSpanningLandings` use only that peek (line 160). Both listing maps start empty in a new process (`src/lib/overdeck/pr-listing.ts:117`; `src/lib/overdeck/gitlab-mr-listing.ts:58`). `GET /api/orders` calls `readBookSpanningLandings` at `src/dashboard/server/routes/orders.ts:482–502` without starting a listing read. Thus a cold dashboard can keep showing a merged prerequisite as waiting; repeated order reads cannot fill the cache. The same gap reaches `readActiveOrderBookView` at `src/lib/flywheel/order-book-summary.ts:55–57`. Define an out-of-band listing warmup or another already-populated merge-fact source for these reads, and test a cold process with no prior PR listing.

## blocks-the-design: Cached labels can release a reopened epic

D7 says an open issue with `closed-out` keeps the tracker rule (PRD line 49), and FR-2 gives epics the same exception. But `checkOpenPrerequisites` checks cached `epic`/`closedOut` flags before the merge read and stops immediately on `merged` (PRD lines 118–125). `readIssueNow` is reached only after that fast path. `liveOrderIssueLookup` reads the shared issue cache (`src/lib/orders/resolver.ts:105–120`), so a newly reopened issue or one newly marked epic can still look ordinary while the old PR is merged. The start door then releases a dependent contrary to FR-2/D7. Check current tracker metadata before accepting the merged fast path, or supply a fresh authoritative signal for these exception flags; cover a stale cached ordinary row whose live row is epic or reopened.

## blocks-the-design: GitHub open listing cannot prove no other PR

FR-1 and the PRD's judge require *no other open PR* (PRD lines 24, 82). The proposed door uses `readRepoPullRequests` and only invalidates its open cache (PRD line 85). That reader stops after 100 open rows (`src/lib/overdeck/pr-listing.ts:191–192, 212–235`) and settles the result even when the 100-row cap is reached (`src/lib/overdeck/pr-listing.ts:239–257`). An older open PR for the issue can be beyond the page while its merged PR is in the closed page; the judge will incorrectly return `merged`. Treat a capped open listing as incomplete and fetch enough pages or verify the issue's open PRs separately before release. Add a test with the matching open PR beyond row 100.

## blocks-the-design: GitLab door can accept a newly opened MR from stale cache

The PRD calls the start door a live merge check but explicitly allows the GitLab listing to be up to 30 seconds old (PRD line 48). `readRepoMergeRequests` uses a settled cache (`src/lib/overdeck/gitlab-mr-listing.ts:50–55, 103–113`), and its underlying open listing has a 30-second TTL (`src/lib/overdeck/gitlab-mr-rows.ts:53–56, 101–104`). If another issue MR opens after the last read, the door can still see the earlier merged MR and release its dependent despite FR-1. Refresh or directly verify the open side at start admission, while retaining the cached listing for book reads. Test a second MR opened between the cached read and the start attempt.
