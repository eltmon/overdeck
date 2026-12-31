plan-digest: 606e8267beacbb1fa9bc51891f670ae3a629ea080b05a576e3338ce181e3b046

## sharpens-framing: the merge gate does count optional checks

The PRD says the merge gate waits only for `ci.yml` to exist ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/.pan/drafts/PAN-8242.md), lines 58–62) and that a red or running trial on `main` holds nothing (lines 71–73). I rechecked the cited rule: [`checks-rule.ts`](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/src/lib/ci/checks-rule.ts), lines 107–127, judges every check row and every workflow run before it checks whether `ci.yml` started. The merge door also uses a separate aggregate: [`pr-facts.ts`](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/src/lib/cloister/pr-facts.ts), lines 245–264, treats a completed `CANCELLED` check as red, and lines 910–912 refuse red or pending checks. A pull request with green CI and a cancelled optional trial can therefore still be refused. The smallest correction is to replace D-5's and D-9's gate claims with this behavior and revisit the approval timing decision against it. The missing cancelled-check outcome is recorded only in coverage below.

## sharpens-framing: the trial has no weekly comparison

The request asks for minutes per week before and after. The PRD's table ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/.pan/drafts/PAN-8242.md), lines 30–41) gives `windows-conversation` 1,577 minutes before and 325 minutes after for its first eight hours, then says “no week exists yet” in the weekly before cell and gives only main-merge minutes in the weekly after cell. Acceptance criterion `smoke-trigger.ac2` asks for a table but does not require a weekly before/after estimate for this workflow. Add a labeled seven-day projection from the eight-hour sample, with both pull-request and main-merge minutes in the after estimate, and make that criterion require it. Keep the observed eight-hour figures separate from the projection.

```json coverage
[
  { "id": "pr-and-manual-triggers", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac1" },
  { "id": "specific-trial-paths", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac2" },
  { "id": "expensive-jobs-limited", "result": "covered", "item": "trial-triggers" },
  { "id": "superseded-pr-runs-cancel", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac3" },
  { "id": "review-gated-installer-decision", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac5" },
  { "id": "other-workflows-and-time-savings", "result": "covered", "item": "smoke-trigger", "criterion": "smoke-trigger.ac2" },
  { "id": "cancelled-optional-check-merges", "result": "gap" },
  { "id": "trial-coverage-preserved", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac4" },
  { "id": "run-policy-documented", "result": "covered", "item": "trial-triggers", "criterion": "trial-triggers.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "pr-and-manual-triggers",
    "expected": "The Windows conversation trial starts for a pull request or by manual dispatch on a branch without a pull request, without a separate push-triggered run.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Remove the `push` trigger. A branch without a pull request starts it by hand (`workflow_dispatch`)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac1"
    }
  },
  {
    "id": "specific-trial-paths",
    "expected": "The trial's path filters name the files it actually covers, with each file tied to the step it serves in the plan.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Name the files that the trial really covers instead of `c*.ts`; list in the plan which file is there for which step."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac2"
    }
  },
  {
    "id": "expensive-jobs-limited",
    "expected": "The installer and two trial jobs run for relevant pull-request changes, on main after a relevant merge, and before each release; the short terminal job may run for the selected paths.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The short job `terminal` may stay for these paths. The installer and the two trials run only when a file of the installer, the tools, the first conversation or `apps/desktop/**` changed, on `main` after a merge that touches them, and before each release."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers"
    }
  },
  {
    "id": "superseded-pr-runs-cancel",
    "expected": "A newer push to a pull request cancels its older Windows conversation run, leaving one active run for that pull request.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "One run per pull request: a newer push cancels the older run (`concurrency`, `cancel-in-progress`)"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac3"
    }
  },
  {
    "id": "review-gated-installer-decision",
    "expected": "The installer starts only after review approval of the pull-request head if that needs no new required check; otherwise the plan explains why it omits the gate.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "the installer job starts only after the review approved the head, if that can be done without a new required check; otherwise leave this point out and say why."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac5"
    }
  },
  {
    "id": "other-workflows-and-time-savings",
    "expected": "The plan examines windows-smoke and desktop-build for the same trigger problems and states estimated minutes per week before and after.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Look at `windows-smoke` and `desktop-build` for the same mistakes and write down the minutes per week before and after."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "smoke-trigger",
      "criterion": "smoke-trigger.ac2"
    }
  },
  {
    "id": "cancelled-optional-check-merges",
    "expected": "A cancelled, nonrequired Windows conversation check does not prevent the merge door or scheduler from merging the pull request, or unfinished runs do not report checks on that head.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "a check that is not required and was cancelled must not block a merge, or the run must not report on heads that it did not finish. Decide it in the plan with the code of the merge check at hand."
    },
    "foundBy": "critic"
  },
  {
    "id": "trial-coverage-preserved",
    "expected": "The Windows trial still performs the same checks when it runs.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "No change of what the trial checks."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac4"
    }
  },
  {
    "id": "run-policy-documented",
    "expected": "BUILD.md or WINDOWS.md explains when the Windows trial runs.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "`docs/BUILD.md` or `docs/WINDOWS.md` says when it runs."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "trial-triggers",
      "criterion": "trial-triggers.ac5"
    }
  }
]
```
