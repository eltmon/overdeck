plan-digest: c031af940095fd4633a8d12e249ae3355d781141dda10474aefd0627ad3ffbad

## sharpens-framing: origin precedence is not fully tested

Evidence: PRD D1 and FR-1 say that a present `origin.kind` alone decides whether a user record can answer a denied question. The final WI-2 code applies `isMeta`, `isCompactSummary`, and prefix checks only when `!hasOrigin`. In the specified WI-1 tests, the `task-notification` cases have no metadata, the `coordinator` and `peer` cases both have `isMeta: true`, and the sole human case contains plain `A`. The current classifier in `src/lib/agent-enrichment.ts`, lines 430–446, has none of those checks, so these are the tests that must distinguish the new rule. As specified, they would also pass for an implementation that special-cases task notices and meta records but treats an unknown nonhuman origin as an answer, or one that applies the legacy prefix filter to human-origin text.

Smallest change: add a plain-text `user` fixture with an unfamiliar nonhuman `origin.kind` and no metadata; assert the question remains pending. Add a human-origin fixture whose text starts with `<system-reminder>`; assert it resolves. These two cases directly verify both sides of D1.
