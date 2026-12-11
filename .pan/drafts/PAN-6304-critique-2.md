plan-digest: 256ae7d17719db1c829d015c8833d1b94f8e925b2654a11d7475262acf9a3688

## blocks-the-design: Route drift can bypass the guard

WI-4 / FR-5 say the test proves `fencedForIsolated` matches **every** route branch. The specified key-set assertion only checks that each tool has a nonempty `CASES` entry; it cannot tell whether those cases still cover every branch in `run`. Existing tools already select different request paths from arguments: `src/lib/mcp/tools-pr.ts:32-39` chooses `/api/conversations/.../pull-requests` or `/api/self/pull-requests`, and `src/lib/mcp/tools-schedule.ts:147-171` chooses two update routes. If a marked tool later gains a reachable route without a new case, all specified assertions still pass while `visibleTools` hides a usable tool. The PRD itself qualifies the guarantee with “provided its case is added” in WI-4 step 5, contradicting the unconditional FR-5 and D-3 claims.

Make route coverage enforceable rather than relying on case authors to remember it. The smallest durable change is to give each tool an explicit route-branch declaration used by both its `run` path selection and the drift test, then require a case for every declared branch. If that refactor is out of scope, narrow D-3/FR-5 and the acceptance criteria to claim coverage of enumerated cases only; do not describe the test as proving that the marker cannot drift.
