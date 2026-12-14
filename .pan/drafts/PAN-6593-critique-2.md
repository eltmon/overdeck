plan-digest: 7fa2e3ebc03f57cb99271fd317633224a7aee2a89dca2b995d32d15f3d025957

## blocks-the-design: Registry reads can outlast the job timeout

The 78-minute upper bound in `.pan/drafts/PAN-6593.md`, lines 91–92 and 102–107, counts four `curl` HEAD requests per last round but assumes each `npm view` is fast. The actual registry read in `scripts/npm-publish-retry-safe.sh`, line 100, has no script-enforced time limit. On this checkout, `npm config get fetch-timeout` returns `300000` ms and `npm config get fetch-retries` returns `2`; two slow registry reads in a round could consume more than the plan's entire ~24-minute job margin. WI-8 checks the deadline only *between* rounds, so a last round started just before 75 minutes can still be canceled at 120 minutes without printing any recovery message. Its fake-clock test uses instant npm stubs and cannot catch this.

Bound each `npm view` in the wait loop, include that bound for all four reads in the D-7 worst-case budget, and test a slow registry read alongside the deadline. The bound must leave enough time for the timeout messages before the GitHub job is canceled.
