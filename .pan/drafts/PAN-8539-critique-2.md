plan-digest: 2f908c404f6e7fa8cea1d15cbe46e879cb3ee1588c7004b20b56d272f7cd224d

## blocks-the-design: DOM emptiness is not page unmount

The PRD calls any addition to `document.body` a page, then requires the entire body to be empty before forgiving a late request (`.pan/drafts/PAN-8539.md`, lines 36–40). A test that appends and removes an unrelated element can therefore have an unstubbed late request silently omitted from the guard's count, although no page was unmounted. Conversely, an unmounted page's late request still counts if another element remains in the body. The proposed tests cover an empty body and a page still present (`.pan/drafts/PAN-8539.md`, lines 87–91), so both cases can pass without detecting this. Replace the body-mutation proxy with a signal that establishes the relevant page was unmounted; add cases for unrelated DOM changes and an unmounted page with other body content.

## blocks-the-design: Blanket post-hook forgiveness weakens the guard

D-2 says every request after the guard's own `afterEach` is late (`.pan/drafts/PAN-8539.md`, lines 36–40), and step 4 marks that entire interval late (`.pan/drafts/PAN-8539.md`, line 76). The draft itself sends a request from a nested suite's `afterAll` in that interval (lines 94–95). An unstubbed request from such an `afterAll`, with no unmounted page, would be rejected but never counted or checked; the guard's assertion has already run (`src/dashboard/frontend/src/test-setup.ts`, lines 34–39). This conflicts with the PRD's stated rule that a request after a test with neither stub nor unmounted page still counts (lines 39–40). Keep the network refusal in place between tests, but make the forgiveness conditional on the permitted late-request state and check unauthorized requests after the hook. Add an `afterAll` case without a stub or page.

I checked the PRD, the current guard, the reported Settings test and fixture, and Vitest 5.1.2's `callSuiteHook` implementation at `node_modules/.bun/vitest@5.1.2/node_modules/vitest/dist/chunks/run.zBhXlcZQ.js`, lines 3630–3682 and 3984–4005. This was read-only; I did not run tests or edit repository files.

```json coverage
[
  { "id": "deterministic-late-request-repro", "result": "same-as", "behavior": "deterministic-late-request-repro" },
  { "id": "late-request-contained", "result": "covered", "item": "guard-late-requests" },
  { "id": "unstubbed-request-still-fails", "result": "same-as", "behavior": "unstubbed-request-still-fails" },
  { "id": "guard-remains-strict", "result": "same-as", "behavior": "guard-remains-strict" }
]
```

```json expected-behaviors
[
  {
    "id": "late-request-contained",
    "expected": "A request sent after a page unmounts or after a test with its own stub ends does not fail that test and never reaches the network.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "a request that a page already unmounted, or a test that had its own stub, sends after its end does not fail that test and never reaches the network"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "guard-late-requests"
    }
  }
]
```
