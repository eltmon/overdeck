plan-digest: 273a7af13ef3a0bf3d18e16aedd9b62c1483579524115435c2889543b0544417

## sharpens-framing: deferred measurement remains an expected behavior

The PRD lists slowed-processor before-and-after measurement as an expected behavior in [PAN-8511.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/.pan/drafts/PAN-8511.md), lines 14–15. The same PRD assigns the measurement after fixture warm-up to [PAN-8513](https://github.com/eltmon/overdeck/issues/8513) in lines 33–34, and the xBRIEF excludes it from this item. An implementer could treat the PRD's unqualified expected-behavior entry as an acceptance condition for this repair. Change that entry to say the measurement is tracked in [PAN-8513](https://github.com/eltmon/overdeck/issues/8513), or remove it from this PRD's expected behaviors; keep D-3 as the follow-up boundary.

I checked the PRD against the draft xBRIEF and the local Playwright config, both affected specs, fixture, config test, CI shard runner, and browser-test docs. I did not retrieve the failed-run artifacts or the live follow-up ticket.

```json coverage
[
  { "id": "ci-expect-limit", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac1" },
  { "id": "questions-first-page-limit", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac2" },
  { "id": "warmup-separate-ticket", "result": "excluded", "nonGoal": "- No warm-up in startIsolatedDashboard() and no further measurement (PAN-8513)" },
  { "id": "older-special-limit", "result": "excluded", "nonGoal": "- No change to pan-8465-show-first.spec.ts; its 30 s stay until PAN-8513" },
  { "id": "pr-cause-and-marker", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac4" },
  { "id": "browser-test-docs", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac3" }
]
```

```json expected-behaviors
[
  {
    "id": "ci-expect-limit",
    "expected": "Browser assertions in CI allow 15 seconds before timing out.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "15 s for `expect` on CI"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ci-expect-limit",
      "criterion": "ci-expect-limit.ac1"
    }
  },
  {
    "id": "questions-first-page-limit",
    "expected": "The first page assertion in pan-8481-questions-switch allows 30 seconds.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "30 s for the first page of this spec"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ci-expect-limit",
      "criterion": "ci-expect-limit.ac2"
    }
  },
  {
    "id": "warmup-separate-ticket",
    "expected": "The dashboard fixture warm-up and its slowed-processor measurements are tracked in a separate ticket.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "the warm-up of the fixture with its measurements in a ticket of its own"
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: - No warm-up in startIsolatedDashboard() and no further measurement (PAN-8513)"
    }
  },
  {
    "id": "older-special-limit",
    "expected": "The earlier special 30-second limit is removed if the general CI limit makes it unnecessary.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Take the special limit of PAN-8498 out again if it is not needed any more."
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: - No change to pan-8465-show-first.spec.ts; its 30 s stay until PAN-8513"
    }
  },
  {
    "id": "pr-cause-and-marker",
    "expected": "The pull request explains the loading-page evidence and chosen repair, and contains the words Repairs main.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The pull request text must contain \"Repairs main\"."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ci-expect-limit",
      "criterion": "ci-expect-limit.ac4"
    }
  },
  {
    "id": "browser-test-docs",
    "expected": "The documentation includes one sentence about browser tests.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "It needs one sentence in the docs about browser tests."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ci-expect-limit",
      "criterion": "ci-expect-limit.ac3"
    }
  }
]
```
