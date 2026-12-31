plan-digest: f41ccf4ab13bb8c2ce1b7008d2b7979ba972ac12fec53d4e459b8bbb55f740aa

## blocks-the-design: packed trial misses its own Herdr files

The plan puts `src/lib/terminal-backends/**` only in `windows-terminal.yml` ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/.pan/drafts/PAN-8242.md), lines 109–114), and WI-1 expressly says `herdr.ts` matches only that workflow (line 144). But [first-conversation.mjs](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/scripts/windows/first-conversation.mjs), lines 33–35, directly imports `herdr-api.ts`, `herdr.ts` and `select.ts`; lines 43 and 116–119 use them in the packed app trial. The installer bundles that script at [windows-conversation.yml](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/.github/workflows/windows-conversation.yml), line 159. A change to one of these files can therefore break the packed trial while only the terminal workflow runs. Add those three files to the conversation workflow's path list and its file-to-step table, and make the path test expect both workflows for them.

## blocks-the-design: cancelled checks need an optional-workflow identity

D-10 and WI-4 define “optional” as any run without a check named like the CI test job ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/.pan/drafts/PAN-8242.md), lines 75–83 and 182–188). That does not establish whether another workflow's check is required. For example, a cancelled required security check in its own run would be dropped when the CI test run exists; both the shared `checksState` and generic `checkFactsOf` would then report green. Those functions feed PR waiting and merge readiness ([checks-rule.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/src/lib/ci/checks-rule.ts), lines 1–4 and 107–130; [pr-facts.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/src/lib/cloister/pr-facts.ts), lines 298–305 and 910–916). The existing GitHub read already carries `workflowName` ([gh-json-read.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8242/src/lib/github-quota/gh-json-read.ts), lines 49–64). Restrict the exception to checks proven to belong to the optional `windows-conversation` workflow, carrying workflow identity through both read paths; keep cancellations from other workflows blocking until their requirement is known.

```json coverage
[
  {"id":"pr-and-manual-triggers","result":"covered","item":"trial-triggers","criterion":"trial-triggers.ac3"},
  {"id":"specific-trial-paths","result":"same-as","behavior":"named-files"},
  {"id":"expensive-jobs-limited","result":"covered","item":"trial-triggers"},
  {"id":"superseded-pr-runs-cancel","result":"covered","item":"trial-triggers","criterion":"trial-triggers.ac3"},
  {"id":"review-gated-installer-decision","result":"covered","item":"trial-triggers","criterion":"trial-triggers.ac5"},
  {"id":"other-workflows-and-time-savings","result":"covered","item":"smoke-trigger","criterion":"smoke-trigger.ac2"},
  {"id":"cancelled-optional-check-merges","result":"covered","item":"cancelled-check","criterion":"cancelled-check.ac1"},
  {"id":"trial-coverage-preserved","result":"covered","item":"trial-triggers","criterion":"trial-triggers.ac4"},
  {"id":"run-policy-documented","result":"covered","item":"trial-triggers","criterion":"trial-triggers.ac5"}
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
      "criterion": "trial-triggers.ac3"
    }
  },
  {
    "id": "expensive-jobs-limited",
    "expected": "The installer and two trials run for relevant pull-request changes, on main after a relevant merge, and before each release; the short terminal job may run for the selected paths.",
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
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "cancelled-check",
      "criterion": "cancelled-check.ac1"
    }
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
