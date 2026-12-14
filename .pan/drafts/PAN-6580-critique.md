plan-digest: cefa22e0af6ebd7852b7b2bffd59ae35ee820b588309b6e551e2d9951ff64672

## blocks-the-design: stated wait-free acceptance remains unmet

The PRD says the issue's literal acceptance is “no real-time waits remain” (.pan/drafts/PAN-6580.md, line 98), but WI-2b and WI-3 change only two tests. Appendix A (line 515 onward) inventories 765 wall-clock budget sites and 17 sleep-then-assert sites, while Non-goals (line 507) explicitly leave the rest. Filing sibling issues and commenting on PAN-6580 does not satisfy that acceptance. The smallest resolution is to get an explicit operator decision to revise the issue's acceptance and state the revised boundary in the PRD before implementation, or keep the original acceptance and include the remaining conversions in the implementation plan.

## blocks-the-design: ratchet misses waits it claims to guard

WI-5's P4 regex (.pan/drafts/PAN-6580.md, line 426) matches an inline `expect(Date.now() - started).toBeLessThan(` but misses `const elapsed = performance.now() - started; expect(elapsed).toBeLessThan(1000);` in tests/lib/memory/injection.test.ts, lines 207–210 and 361–363, which Appendix A itself classifies as elapsed-time assertions. Re-running the proposed regex against these two forms returns `false` and `true`, respectively. P5's `>= 10` threshold (PRD line 427) also misses the 5 ms sleep-then-assert at src/lib/browser/__tests__/recovery.test.ts, line 92, and the two in src/lib/browser/__tests__/server-browser-partitions.test.ts, lines 168–173; Appendix A calls those out. Thus new waits in these forms pass the ratchet even though Decision 8 says it stops the class from growing. Cover the inventory's assigned-elapsed and short sleep forms, add those as lint fixtures, and validate each inventoried pattern against the generated baseline; alternatively narrow the ratchet's stated guarantee and provide a guard for the uncovered forms.

## sharpens-framing: green CI cannot prove failure annotations

Post-PR verification step 4 (.pan/drafts/PAN-6580.md, line 485) requires `##[error]` output for a failing test on the PR's own CI run, while the shard command in .github/workflows/ci.yml, lines 461–464, runs the suite normally. A green run has no failing test and cannot provide that evidence. The smallest change is a local controlled failing-test check with `CI=true GITHUB_ACTIONS=true`, or a reporter configuration assertion, and to keep the PR CI requirement focused on green shards and their timing blocks.
