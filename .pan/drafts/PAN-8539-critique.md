plan-digest: 3e6e5a797c1842bc03324d3dd81e08dc589e12407d9101108ec2ce86a60dc53d

## blocks-the-design: body-end snapshot misses an already unmounted page

The plan treats a page as present only when `document.body.hasChildNodes()` is true at the end of the test body ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8539/.pan/drafts/PAN-8539.md), lines 36–39). React Testing Library's `cleanup()` removes its container from `document.body` ([pure.js](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8539/src/dashboard/frontend/node_modules/@testing-library/react/dist/pure.js), lines 310–323). If a test calls `cleanup()` in its body and an unmount-started request begins after that body ends, the snapshot records no page, and the guard counts the request. The proposed page test only calls `cleanup()` in `afterEach` (PRD line 84), so it misses this case. Track whether a page was mounted during the test, then add a regression case that unmounts it before the body ends and sends its request afterward.

## blocks-the-design: late work can still fail the next test

The plan explicitly counts a prior test's late request when it resumes during the next test's body (PRD lines 50–51; draft `narratives.NonGoals`). The guard resets its request list in `beforeEach` ([test-setup.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8539/src/dashboard/frontend/src/test-setup.ts), lines 21–31), and Vitest starts the next body after the prior `afterEach` ([run.zBhXlcZQ.js](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8539/node_modules/.bun/vitest@5.1.2/node_modules/vitest/dist/chunks/run.zBhXlcZQ.js), lines 3984–4005). The repository already documents that an unmounted page's delayed request can land on the next test's fetch stand-in and make that test red by chance ([TESTING.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8539/docs/TESTING.md), lines 245–249). Thus the suite can still fail for the reported class of late request. Add a test where the prior page's request starts during the next test, and require the guard to contain it without charging either test or its stub.

I checked the PRD, draft, setup, settings fixture, installed Vitest hook implementation, React Testing Library cleanup, and existing testing guidance by reading their cited lines. I did not run tests or edit repository files.

```json coverage
[
  { "id": "deterministic-late-request-repro", "result": "covered", "item": "guard-late-requests", "criterion": "guard-late-requests.ac1" },
  { "id": "late-request-is-contained", "result": "same-as", "behavior": "late-after-page-gone" },
  { "id": "unstubbed-request-still-fails", "result": "covered", "item": "guard-late-requests", "criterion": "guard-late-requests.ac4" },
  { "id": "guard-remains-strict", "result": "gap" }
]
```

```json expected-behaviors
[
  {
    "id": "deterministic-late-request-repro",
    "expected": "A test reliably reproduces the failure when a request begins after its fetch stub is removed.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Prove the cause with a test that fails every time (a request that starts after the stub is gone)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "guard-late-requests",
      "criterion": "guard-late-requests.ac1"
    }
  },
  {
    "id": "unstubbed-request-still-fails",
    "expected": "A request made during a test without its own fetch stub still fails that test.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A request that a test makes without any stub still fails it, as today."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "guard-late-requests",
      "criterion": "guard-late-requests.ac4"
    }
  },
  {
    "id": "guard-remains-strict",
    "expected": "Other unexpected requests continue to be rejected by the guard.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Do not weaken the guard for anything else."
    },
    "foundBy": "critic"
  }
]
```
