plan-digest: 553c1b72a9abf915c6d2e81b974cb9ae5d9fad76f4f72fd5be9ca35e098f7545

## blocks-the-design: The docs check shares the generator's lossy transform

The PRD's D4 says a generator bug cannot hide a missing value (line 76). Yet `list()` renders `sortedEntries(entries)` (PRD line 128), while the planned `runtimeDomains()` test expectation also uses that same `sortedEntries` for long domains (PRD line 257). The planned exact-output assertion calls `withTelemetryLists()` (line 266), which uses the same renderer. If `sortedEntries` accidentally drops a value, the generated Markdown and both test expectations drop it together, so the check passes despite a missing contract value. The current independent comparison is at `tests/unit/telemetry-docs.test.ts:73-77`; the planned diff removes that independence for long domains. Keep a separate comparison of parsed entries against the raw contract values and their count, with an independently computed order assertion. Use the generator comparison only to check formatting.

## blocks-the-design: Inline property order and duplicates go unchecked

FR-3 says the docs check fails for an extra or out-of-order property (PRD line 84). In `tests/unit/telemetry-docs.test.ts:23-30`, `documentedCatalog()` converts each inline event row to `Object.fromEntries`; the assertion at lines 73-77 compares objects. Reversing the two properties in the `agent_spawned` row at `docs/TELEMETRY.md:158` leaves the object equal. Repeating one property key also collapses to one object entry. The planned diff changes this parser only for the new long-list headings, so these inline rows remain unchecked. Compare the raw property pairs, including order and duplicate count, against the contract, or narrow FR-3 to exclude those cases.

## sharpens-framing: Old-format merge needs manual cleanup

WI-4 says regenerating after the #7219 merge replaces conflict markers inside the markers (PRD lines 350-365), but the issue-comment recipe in step 7 omits the manual cleanup in step 5. I reproduced an old-format branch adding `/api/activity/new-route` against a converted `docs/TELEMETRY.md` using `/usr/bin/git merge-file -p` in a temporary directory: Git returned conflict status 1. Applying the PRD's `withTelemetryLists()` slice left one `=======` and one `>>>>>>>` outside the end marker, plus the old-format route row. The WI-4 grep catches this on this branch, but open branches following the proposed comment recipe can commit unresolved Markdown. Include the marker check and manual cleanup in that recipe; describe regeneration alone as sufficient only when both branches already have the new format.

## footnote: Quota property count is 25

D1 says `github_quota_sample` has 23 properties (PRD line 73). Counting `packages/contracts/src/telemetry.ts:811-836` or the semicolon-separated Properties cell at `docs/TELEMETRY.md:172` gives 25. Correct the number; the more-than-20 decision is unchanged.
