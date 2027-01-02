plan-digest: 79de5b95e2b5ab5d808d5517a5266176c462f1ee19b9f9fdbc64e3bd69c59733

## blocks-the-design: slow-install test checks a different round

The requested five-program round includes `xcode-select`. That command comes from `findUserTool` through `isGoodEnough` in `src/lib/managed-tools/install.ts:108-110,148-163`; `runJob` calls `readMissing` before `deps.run` in `src/lib/setup-installer.ts:159-163`, and calls `onSettled` only after the run at lines 167-177. PRD WI-1 (`.pan/drafts/PAN-8521.md:66-74`) and `one-look-per-try.ac4` count installer lookups during the slow installation, then count `/api/prerequisites` catalog reports afterwards. The latter uses `checkSystemPrerequisites` (`src/dashboard/server/routes/misc/prerequisites-report.ts:113-119,169-175`), whose probe path in `src/lib/system-prerequisites.ts:400-421` does not call `xcode-select`. Thus the criterion can pass with zero of the reported five-program rounds after installation, despite its quoted “runs the check once after it ends.” Name the intended check precisely and make the slow-install criterion assert the timing of that same round. If the intended post-install check is instead the catalog report, resolve that distinction in the expected behavior before implementation.

## blocks-the-design: missing report can start idle early

PRD WI-2 (`.pan/drafts/PAN-8521.md:78-85`) and `smoke-waits-for-installs.ac3` treat any 400, 404, or 200 without `targets` as `no-report`, which lets `measure_idle` start its settle time and idle window. The current route always returns `setupInstaller().report()` (`src/dashboard/server/routes/prereqs.ts:144-148`), and that report always has `starting` and `targets` (`src/lib/setup-installer.ts:187-191`). The compatibility case is specific: `.github/workflows/ci.yml:421-467` runs the older `--version 0.81.0` canary, while lines 368-406 run the current `--tarball` candidate. If the candidate's route returns 404 or an invalid 200 while an installation continues, the proposed fallback silently measures that installation as idle. Restrict `no-report` to the known older subject; for the candidate, retry or fail at the limit when a valid install report is unavailable. Test that candidate case.

I checked the caller chain, report route, smoke script, and CI workflow in source. I did not have the failed run's `spawn-trace.log` and did not execute the macOS smoke.

```json coverage
[
  { "id": "identify-check-callers", "result": "covered", "item": "smoke-waits-for-installs", "criterion": "smoke-waits-for-installs.ac5" },
  { "id": "minimize-start-checks", "result": "covered", "item": "one-look-per-try", "criterion": "one-look-per-try.ac1" },
  { "id": "check-once-after-slow-install", "result": "same-as", "behavior": "one-check-after-slow-install" },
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
    "id": "minimize-start-checks",
    "expected": "One start makes as few tool-check rounds as possible, without two rounds 0.2 seconds apart.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "make one start need as few rounds as possible (two rounds 0.2 s apart are certainly one too many)"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "one-look-per-try",
      "criterion": "one-look-per-try.ac1"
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
