plan-digest: 4712fc7d763898c9a3077de81ec92cd2d271c44228fd7b786dee33cc7682fe20

I checked the PRD, the xBRIEF, the current Playwright config, both affected specs, the fixture, the browser test docs, and the CI spec runner. I did not fetch the historical CI artifacts or run tests; this is a read-only plan review.

## blocks-the-design: Docs contradict the repair

[docs/TESTING.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/docs/TESTING.md), lines 770 and 801, says never fix a flake with a longer timeout and that a fix adds no new `timeout:` value. The PRD's WI-1 adds `timeout: 30_000` to the spec and puts one explanatory sentence immediately after that rule ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/.pan/drafts/PAN-8511.md), lines 43–52). Acceptance criterion `ci-expect-limit.ac3` would pass while the docs still tell the next implementer to undo this repair. Revise the existing rule to distinguish an arbitrary per-test timeout from this measured, temporary first-page exception, then add the requested CI limit sentence.

## sharpens-framing: Older 30-second limit needs an assessment

The existing exception is at [pan-8465-show-first.spec.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/src/dashboard/frontend/tests/pan-8465-show-first.spec.ts), lines 59–60. The PRD says it must stay until the page is fast ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/.pan/drafts/PAN-8511.md), lines 30–33), but its own measurement is only 5.5–5.7 seconds for pan-8481 (line 24), and it gives no duration for pan-8465 beyond five seconds. A 15-second CI default could make the older 30-second override unnecessary even while the page remains slow. Assess that override against 15 seconds; remove it now if the evidence supports that, or record why it still needs 30 seconds. Keep the warm-up work in PAN-8513.

## sharpens-framing: Verify the browser result

The xBRIEF's `verify_commands` run only the config unit test and docs lint. Those commands prove neither the failing spec nor a slow first page passes. The existing CI runner includes every unexcluded spec ([run-playwright-ci.mjs](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/src/dashboard/frontend/scripts/run-playwright-ci.mjs), lines 2–4, 73–87), and the CI workflow runs it in shards ([ci.yml](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/.github/workflows/ci.yml), lines 701–704). Add an acceptance check that the affected pan-8481 browser spec passes in CI on the repair's commit, even if an unrelated spec makes its shard red.

## sharpens-framing: Quarantine is missing from the criterion

The author's `no-retries` expected behavior links to `ci-expect-limit.ac1`, but that criterion checks only the config's `retries: 0`. A first-line `// playwright-ci: exclude <reason>` marker removes a spec from CI ([run-playwright-ci.mjs](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8511/src/dashboard/frontend/scripts/run-playwright-ci.mjs), lines 66–104) while `ac1` still passes. Add an acceptance check that neither affected spec is excluded or skipped, matching the stated no-quarantine decision.

```json coverage
[
  { "id": "ci-expect-limit", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac1" },
  { "id": "questions-first-page-limit", "result": "covered", "item": "ci-expect-limit", "criterion": "ci-expect-limit.ac2" },
  { "id": "no-retries-or-quarantine", "result": "same-as", "behavior": "no-retries" },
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
      "quote": "first a small repair (15 s for `expect` on CI"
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
    "basis": "inferred",
    "source": {
      "type": "request",
      "quote": "Choose by what the snapshot shows, and say why in the pull request. The pull request text must contain \"Repairs main\"."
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
