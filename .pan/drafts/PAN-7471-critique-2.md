plan-digest: 2e498bf0ff00425c2e215705adf2cb47a082451c7530f5fa6d452e607c8295d5

## blocks-the-design: A successful read can still replace the board's count

The fallback in [PAN-7471.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), lines 51–55, consults a good board only **after a failed read**. WI-2, lines 121–123, likewise refreshes from the board only on failure. In the current code, [quality-gate-admission.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-admission.ts), lines 740–748, can send a waiter with a different count into a full poll; lines 796–806 then let a head waiter judge and publish its own `slots`. The draft changes neither rule for a successful read. A board with 6 and a waiter that read 2 can therefore become a board with 2, contrary to the stated “one machine, one number” result. Add an explicit rule and test for a **successful** read that differs from a fresh board, including the head waiter that republishes the board. The test must fail if its own count governs the queue.

## blocks-the-design: Rollout leaves old judges holding the queue

The plan's [Rollout](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/.pan/drafts/PAN-7471.md), lines 146–149, says an old worktree's Vitest run still judges with 2 until that worktree merges main. The source confirms this: [quality-gate-slot-files.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-slot-files.ts), lines 30–37, silently returns the default on an import failure, and [quality-gate-admission.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7471/src/lib/cloister/quality-gate-admission.ts), lines 797–815, publishes that count for all waiters. Neither item nor acceptance criterion executes or verifies the stated rollout. The stall can persist after the fix lands. Make rollout a checkable work item: identify the active worktrees that can judge, update them safely, and verify that none still publishes a two-slot board because of this import failure.

```json coverage
[
  {"id":"log-waiter-slot-count","result":"covered","item":"gate-settings-reader","criterion":"gate-settings-reader.ac4"},
  {"id":"read-queue-settings-directly","result":"covered","item":"gate-settings-reader","criterion":"gate-settings-reader.ac1"},
  {"id":"surface-settings-read-failure","result":"covered","item":"failed-settings-read","criterion":"failed-settings-read.ac1"},
  {"id":"use-known-slot-count-on-read-error","result":"covered","item":"failed-settings-read","criterion":"failed-settings-read.ac2"},
  {"id":"retry-settings-read","result":"covered","item":"failed-settings-read","criterion":"failed-settings-read.ac3"},
  {"id":"board-governs-queue","result":"same-as","behavior":"one-number"},
  {"id":"identify-import-failure","result":"covered","item":"gate-settings-reader","criterion":"gate-settings-reader.ac5"},
  {"id":"prove-real-vitest-start","result":"covered","item":"gate-settings-reader","criterion":"gate-settings-reader.ac1"},
  {"id":"cover-stale-contracts-builds","result":"gap"},
  {"id":"trace-other-silent-defaults","result":"covered","item":"gate-settings-reader"}
]
```

```json expected-behaviors
[
  {
    "id": "log-waiter-slot-count",
    "expected": "The gate log records the slot count each check used while waiting.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The gate log records the slot count a check waited with"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac4"
    }
  },
  {
    "id": "read-queue-settings-directly",
    "expected": "The queue reads its slot count, memory reserves, and CPU bypass from the settings file without depending on the worktree's built packages.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The number of slots is read without the module graph of the worktree: from the file itself, with a parser that needs no built package. The same for every other value that the queue reads (memory reserves, the CPU bypass)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac1"
    }
  },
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
    "id": "retry-settings-read",
    "expected": "A waiter with a failed settings read tries again on a later poll.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A waiter with a failed read tries again on a later poll."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "failed-settings-read",
      "criterion": "failed-settings-read.ac3"
    }
  },
  {
    "id": "identify-import-failure",
    "expected": "The failure behind the Vitest module-runner stack trace is identified, along with the cause of failed settings reads.",
    "basis": "inferred",
    "source": {
      "type": "request",
      "quote": "The TypeError comes from the runner while it prepares a stack trace, so it may hide a first error; find that one too."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac5"
    }
  },
  {
    "id": "prove-real-vitest-start",
    "expected": "A real Vitest start runs the actual globalSetup with a configured count of 6 and observes 6.",
    "basis": "inferred",
    "source": {
      "type": "request",
      "quote": "a test that runs the real globalSetup in a real Vitest start with a config of 6 and sees 6"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "gate-settings-reader",
      "criterion": "gate-settings-reader.ac1"
    }
  },
  {
    "id": "cover-stale-contracts-builds",
    "expected": "Tests cover a worktree with missing, old, and mid-read replaced contracts builds.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Tests: a worktree whose contracts build is missing, old, and replaced during the read"
    },
    "foundBy": "critic"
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
      "item": "gate-settings-reader"
    }
  }
]
```
