plan-digest: 6dccefe24063bdc42f675208561f0d205c4bbc98cdd8deb44aea9f581d4efe9e

## sharpens-framing: CI speed bar is missing from acceptance

The PRD's NFR-2 requires the PAN-5747 case to be under 2,000 ms on CI where its duration is printed, but AC-7 requires only that the shard pass and the case avoid a timeout (.pan/drafts/PAN-6160.md, lines 60 and 173). The xBRIEF likewise verifies a local run under 500 ms but has no CI duration check. With the proposed 30,000 ms timeout, a 3,000 ms CI run would satisfy AC-7 while missing NFR-2. Add the under-2,000 ms check to AC-7 and the xBRIEF's post-PR verification step, with an explicit disposition if CI does not print the case duration.

## sharpens-framing: memoization leaves cold lookups linear

The proposed gateScopes Map avoids repeated calls, but each new key still calls requiredScopeFor, which scans ROUTE_SCOPES with find (src/dashboard/server/route-scopes.ts, lines 483-491). The test visits route-derived targets (src/dashboard/server/__tests__/route-auth-policy.test.ts, lines 216-229), so the number of distinct keys can grow as routes are added. The WI-1 title and xBRIEF call both lookups O(1), and the proposed docs imply the quadratic growth is removed. Change those claims to say repeated lookups are O(1) and state that cold lookups still scale with table size; keep the measured current-corpus speed target.

## footnote: checked and gateScope call counts disagree

The PRD's probe table reports 17,704 checked targets but 17,716 gateScope calls (.pan/drafts/PAN-6160.md, lines 29 and 36). In the cited loop, checked increments immediately before the one gateScope call, with no branch between them (src/dashboard/server/__tests__/route-auth-policy.test.ts, lines 228-229). If both counts came from the same run, they must match. Correct the call count or label the two measurements as separate runs.
