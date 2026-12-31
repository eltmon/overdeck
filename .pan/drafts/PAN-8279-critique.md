plan-digest: 31bbc3bcc697dc1133f2ac9e6f667bc66417a5e2e1ddf08f4c066f6e5d4f0353

## blocks-the-design: The bookkeeping exception uses a narrower list

The request names the bookkeeping policy from PAN-4618 and PAN-6114. [bookkeeping-paths.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/cloister/bookkeeping-paths.ts), lines 21–36, defines that policy as `.pan/**` and `.overdeck/memory/**`; lines 173–195 define a separate, narrower review-free policy. D-3 and `narratives.NonGoals` choose the latter, so a workspace ahead only by `.overdeck/memory/` or `.pan/skills/` commits still gets the refusal the request asks to remove. The smallest correction is to use the named bookkeeping list for this exception and reconcile its cleanup consequences explicitly. If the narrower policy is intended for safety, the plan must surface that conflict as a decision instead of marking the requested behavior covered.

## blocks-the-design: Local verification reads the later notes

WI-1 moves HEAD from N to P with `update-ref`, then runs `reset -q -- .pan`. A disposable Git reproduction of those exact commands returned `HEAD is reviewed: True`, `working file: 'later note\n'`, and `status: ' M .pan/drafts/note.md'`. `reset -- <paths>` changes the index, not the working file. [merge-ops.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/dashboard/server/routes/workspaces/merge-ops.ts), lines 865–875, runs local verification in that workspace; [merge-ops-polyrepo.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/dashboard/server/routes/workspaces/merge-ops-polyrepo.ts), lines 254–260, runs member gates there too. [merge-target.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/dashboard/server/routes/workspaces/merge-target.ts), lines 128–152, exempts Overdeck-owned paths from its dirty-tree refusal. Thus a gate can inspect N's note while the merge claims to verify only P. Keep the notes outside the working tree during verification, restore them on every exit, and test a gate that reads the changed note.

## blocks-the-design: Registered member cleanup rejects restored commits

WI-2 restores each member's planning notes as a commit after merging its pushed head, while the plan says removal behavior stays unchanged. [reap-issue-residue.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/cloister/reap-issue-residue.ts), lines 124–136, calls `checkSpanningTeardown` for registered members. [member-teardown.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/workspace-manager/member-teardown.ts), lines 91–96 and 129–136, rejects **every** local commit outside the merged PR head and target branch, including a restored note commit. That workspace remains kept as lost work, contrary to the request. Extend the member cleanup proof to accept the same allowed post-head notes and add a registered-member cleanup test; revise the cleanup non-goal accordingly.

```json coverage
[
  {"id":"planning-only-ahead-merge","result":"same-as","behavior":"notes-do-not-block"},
  {"id":"other-files-refuse","result":"covered","item":"notes-aside","criterion":"notes-aside.ac2"},
  {"id":"reviewed-github-head","result":"covered","item":"notes-aside","criterion":"notes-aside.ac1"},
  {"id":"removal-no-lost-work","result":"same-as","behavior":"notes-not-lost"},
  {"id":"refusal-shown-once","result":"covered","item":"ask-agent-once","criterion":"ask-agent-once.ac1"},
  {"id":"polyrepo-merge-rule","result":"same-as","behavior":"each-repository"},
  {"id":"merge-workflow-docs","result":"covered","item":"notes-aside","criterion":"notes-aside.ac5"}
]
```

```json expected-behaviors
[
  {
    "id": "other-files-refuse",
    "expected": "A workspace with an unreviewed commit changing any other file still gets the existing merge refusal wording.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Any other file still refuses, with the same words."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "notes-aside",
      "criterion": "notes-aside.ac2"
    }
  },
  {
    "id": "reviewed-github-head",
    "expected": "The merged commit is the pull request head reviewed on GitHub.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Check that what is merged is the reviewed head on GitHub"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "notes-aside",
      "criterion": "notes-aside.ac1"
    }
  },
  {
    "id": "refusal-shown-once",
    "expected": "The agent sees a merge refusal once, instead of the scheduler silently retrying it.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The scheduler shows such a refusal to the agent once instead of trying again without a word."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ask-agent-once",
      "criterion": "ask-agent-once.ac1"
    }
  },
  {
    "id": "merge-workflow-docs",
    "expected": "The merge workflow documentation explains this behavior.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "docs/MERGE-WORKFLOW.md"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "notes-aside",
      "criterion": "notes-aside.ac5"
    }
  }
]
```
