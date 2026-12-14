plan-digest: 79acbe5b5f7f86eda73965b02bbc33c0bb2e915c27a9d5f188010298dd5e2415

## sharpens-framing: 60-second budget starts after page creation

The PRD says the warm-up has one 60-second budget and its custom error always wins over the 90-second hook timeout (lines 192, 214-218, 226-244). In the proposed code, `browser.newContext()` and `warm.newPage()` run before `deadline` is set and outside the `try` (lines 231-240). If either takes more than 30 seconds on a loaded runner, the subsequent navigation can still be running when Vitest kills the hook at 90 seconds; if either rejects, the PAN-6532 diagnostic is never emitted. The current spec's warm-up includes those calls at `tests/e2e/participant-roster.spec.ts:171-176`. Start the budget at hook entry and include page creation in the bounded operation and error handling, or narrow FR-3 and the acceptance criterion to promise a 60-second budget only for navigation and trigger rendering after page creation.
