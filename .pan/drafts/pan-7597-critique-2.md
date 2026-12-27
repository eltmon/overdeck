plan-digest: f014cef76e985de66101e13b026c4986386d9ec07c53048a2dbaf19db3e9e712

## blocks-the-design: A skipped test shard can pass row 2

The PRD says a skipped shard passes because the merge gate permits it (lines 84–86). In `src/lib/cloister/pr-facts.ts`, lines 258 and 286–293, `SKIPPED` contributes to a green test rollup while one other successful check satisfies `testJobSucceeded`. `src/lib/lifecycle/dod-checks-outcome.ts`, lines 56–64, then passes row 2; `src/lib/lifecycle/__tests__/dod-tests-row-ci.test.ts`, lines 49–53, locks in that case. A skipped shard has run no tests, so this can certify “Tests passed” for a CI project with incomplete coverage. Overdeck's own aggregator avoids this particular case by requiring its dependencies to succeed (`.github/workflows/ci.yml`, lines 887–909), but the plan applies to all CI projects. Make a skipped CI test check miss row 2, and cover that case; change the merge gate separately if the two gates must agree.

## blocks-the-design: Skipped non-test checks disappear from the explanation

FR-3 in `.pan/drafts/pan-7597.md`, line 60, requires every non-green check that does not decide row 2 to be named. `src/lib/lifecycle/dod-checks-outcome.ts`, lines 23–25 and 51–54, treats `SKIPPED` and `NEUTRAL` as passed and filters those non-test checks out of `others`. Thus a passing `test` beside a skipped `lint` yields only “test job passed,” while a skipped test shard is explicitly named by lines 62–64. Keep the pass decision unchanged, but separate “does not block” from “concluded SUCCESS” when building the list, and test skipped and neutral non-test checks.

## blocks-the-design: A changed miss reason leaves a stale issue entry

FR-4 in `.pan/drafts/pan-7597.md`, line 61, promises the reason in the issue entry. `src/lib/cloister/auto-close-out-patrol.ts`, lines 272–280, keys the entry only by issue and missed row IDs, while `src/lib/cloister/deferred-verification-patrol.ts`, lines 70–77, suppresses later posts with the same ID. If a test check changes from failed to cancelled and row 2 still misses, the next log and outlook update but the issue entry keeps the old reason. Include a stable digest of the full missed-row reasons in the entry ID, or reuse the existing changed-reason approach in `announceHolds` (`auto-close-out-patrol.ts`, lines 291–305). Add an acceptance case where the reason changes while the same row remains missed.
