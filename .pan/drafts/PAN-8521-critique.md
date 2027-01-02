plan-digest: 99ed64cbc42e56fc03c364a701529487141ab7b3622086e27d234f717ea5a417

## blocks-the-design: idle window starts during an installation

The request says the idle window must not begin before a slow installation ends. The draft instead starts measurement at 180 seconds even when a job is still `running` or `waiting` ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8521/.pan/drafts/PAN-8521.md), lines 41–45 and 79–88; `smoke-waits-for-installs.ac2`). This is a real reachable case: [download.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8521/src/lib/managed-tools/download.ts), lines 23–24 and 42–64, resets a 60-second silence limit for each response chunk, so a progressing download can remain active past 180 seconds. The proposed `limit` result would still enter the idle window and could score installation work as idle activity.

Keep the 180-second bound, but when it expires with an active installation, end the smoke without entering an idle window and report a bounded, non-idle outcome. Update `smoke-waits-for-installs.ac2` to require that behavior.

## sharpens-framing: slow-install criterion checks a different probe

The six traced rounds arise from `findUserTool` through `planManagedTools` and `ensureManagedTool` ([install.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8521/src/lib/managed-tools/install.ts), lines 148–163, 261–263 and 322–332). The draft links its “one check after a slow installation” behavior to `one-look-per-try.ac4`, which instead calls three prerequisites reports after the job ends ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8521/.pan/drafts/PAN-8521.md), lines 67–75). Those reports already share one catalog promise through [prerequisites-report.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8521/src/dashboard/server/routes/misc/prerequisites-report.ts), lines 113–129. That criterion could pass while the traced tool lookup still repeats during a slow installation.

Make the slow-install criterion count the tool lookups across the delayed install and its completion, and identify the separate catalog-cache assertion as a regression check if retained. I checked the draft, cited source paths and existing test seams; I did not inspect the original macOS `spawn-trace.log` or run the smoke test.

```json coverage
[
  { "id": "identify-check-callers", "result": "covered", "item": "smoke-waits-for-installs", "criterion": "smoke-waits-for-installs.ac5" },
  { "id": "single-post-install-check", "result": "same-as", "behavior": "one-check-after-slow-install" },
  { "id": "idle-after-installations", "result": "same-as", "behavior": "window-after-installs" },
  { "id": "keep-budget-30", "result": "covered", "item": "smoke-waits-for-installs", "criterion": "smoke-waits-for-installs.ac4" }
]
```

```json expected-behaviors
[
  {
    "id": "identify-check-callers",
    "expected": "The cause of the six tool-check rounds is identified by caller.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Name what asks for the check six times in 38 seconds"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "smoke-waits-for-installs",
      "criterion": "smoke-waits-for-installs.ac5"
    }
  },
  {
    "id": "keep-budget-30",
    "expected": "The smoke-test traced-cost budget remains 30.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "does not raise the budget of 30"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "smoke-waits-for-installs",
      "criterion": "smoke-waits-for-installs.ac4"
    }
  }
]
```
