plan-digest: 4db75305e249c26d5a281d825ea0a0563ce44393a91490643bd391e72f5af13e

## blocks-the-design: A judge can still impose its own slot count

The PRD says a changed setting is reread on each full poll and explicitly rejects the board as a fallback ([PAN-7471.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), lines 49–51). In the existing protocol, `hearBoard` compares only whether the board and waiter disagree about being full ([quality-gate-queue-board.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-queue-board.ts), lines 100–119). The full poll publishes the judge's local `slots` and blocks at `taken.size >= slots` ([quality-gate-admission.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-admission.ts), lines 796–815). A judge with last-good 2 can therefore replace a fresh board showing 6 with 2, even when two slots are taken. The proposed `failed-settings-read.ac2` starts with stored 6 and produces board 6, so it never tests the requested differing-number case. Specify how a fresh board and a different local count are reconciled before judging, then require a test with board 6, waiter 2, and two owners.

## blocks-the-design: A follower may never retry a failed read

WI-1 reads settings again only at the start of a **full** poll, after hearing the board ([PAN-7471.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), lines 80–82). A follower given a wait word by the board sleeps and continues before reaching the full poll ([quality-gate-admission.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-admission.ts), lines 740–750). If its first read failed, later lightweight polls can keep that failed value after config.yaml becomes readable. `failed-settings-read.ac3` can pass with a judge alone while this follower case remains broken. Require a retry on a later poll even when the board says wait, and test that path.

## blocks-the-design: The log loses the count that caused the wait

WI-1 and `gate-settings-reader.ac4` record one `slots` value at admission or timeout ([PAN-7471.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), line 83). The same plan changes the number during a wait (line 49). The existing wait accounting tracks duration by reason but has no slot-count history ([quality-gate-admission.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-admission.ts), lines 550–560, 959–983). A check that waits under 2 and starts under 6 will log 6, hiding the event this field is meant to diagnose. Record the count used when a slot wait begins and any count change during that wait, with a criterion for a 2-to-6 transition.

## sharpens-framing: Build-state tests are only import mocks

The request explicitly asks for missing, old, and replaced contracts builds. WI-1 substitutes one `vi.doMock` test where importing contracts and effect throws, and says it stands for all three states ([PAN-7471.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), lines 99–103). `gate-settings-reader.ac2` likewise checks only a thrown import. That cannot verify the replaced-during-read case or the actual missing and old build layouts. Add isolated fixture runs for those three build states, without altering the shared worktree's installed package.

```json coverage
[
  { "id": "log-waiter-slot-count", "result": "same-as", "behavior": "slots-in-log" },
  { "id": "surface-settings-read-failure", "result": "covered", "item": "failed-settings-read", "criterion": "failed-settings-read.ac1" },
  { "id": "retry-settings-read", "result": "same-as", "behavior": "failed-read-retried" },
  { "id": "read-queue-settings-independently", "result": "same-as", "behavior": "slots-from-file" },
  { "id": "use-known-slot-count-on-read-error", "result": "covered", "item": "failed-settings-read", "criterion": "failed-settings-read.ac2" },
  { "id": "board-governs-queue", "result": "same-as", "behavior": "one-number" },
  { "id": "prove-real-vitest-start", "result": "covered", "item": "gate-settings-reader", "criterion": "gate-settings-reader.ac1" },
  { "id": "trace-other-silent-defaults", "result": "covered", "item": "gate-settings-reader", "criterion": "gate-settings-reader.ac3" }
]
```

```json expected-behaviors
[
  {
    "id": "surface-settings-read-failure",
    "expected": "A check reports a failed settings read in its output or waiting line.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "If it still cannot be read, the waiter says so in its line"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "failed-settings-read",
      "criterion": "failed-settings-read.ac1"
    }
  },
  {
    "id": "use-known-slot-count-on-read-error",
    "expected": "When a settings read fails, the waiter uses the board's or last good slot count instead of silently using 2.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "takes the number that the board or the last good read has, not 2"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "failed-settings-read",
      "criterion": "failed-settings-read.ac2"
    }
  },
  {
    "id": "prove-real-vitest-start",
    "expected": "A real Vitest start runs the actual globalSetup with a configured count of 6 and observes 6.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "a test that runs the real `globalSetup` in a real Vitest start with a config of 6 and sees 6"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac1"
    }
  },
  {
    "id": "trace-other-silent-defaults",
    "expected": "Other gates, hooks, and shims that turn an old local build into a silent default are identified and addressed.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Look for more places where a gate, a hook or a shim turns \"my own build is old\" into a silent default."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac3"
    }
  }
]
```
