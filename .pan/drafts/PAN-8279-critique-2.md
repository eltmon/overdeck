plan-digest: d7f2e9b73804aa456604e49eefccde73f9b4f9dd1d2aee9ceeeeb772ac088430

## blocks-the-design: The requested bookkeeping list is narrowed

The request names the list that decides whether a commit is bookkeeping. [bookkeeping-paths.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/cloister/bookkeeping-paths.ts), lines 20–36, includes all `.pan/**` and `.overdeck/memory/**`; [branch-push.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/work/branch-push.ts), lines 160–187, uses it to hold planning-only pushes. The PRD's D-3, lines 40–42, instead uses `pathsNeedingReview`, which excludes `.pan/skills/`, `.pan/skill-overrides/`, `.pan/context/`, and `.overdeck/memory/` (bookkeeping-paths.ts, lines 184–194). A workspace ahead only by one of those files therefore still refuses the merge, despite the requested list. The PRD explains the deletion risk, but that explanation does not make the narrower behavior satisfy the request. Resolve the conflict explicitly: preserve these commits safely while merging the reviewed head, or obtain acceptance for the narrower behavior before implementation.

## blocks-the-design: A failed restoration can lose a continue file

The PRD's `setNotesAside` contract says the returned function never throws (lines 58–61), and its failure path only logs that notes remain uncommitted (lines 75–80). [plan-artifact-commit.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/overdeck/plan-artifact-commit.ts), lines 66–99, returns `{ committed: false, reason }` on a failed commit. If the merge has moved HEAD and restoration fails, the PRD still calls `postMergeLifecycle` (lines 84–89). Cleanup treats an uncommitted `.pan/continues/` file as pipeline exhaust ([state-plane.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/state-plane.ts), lines 27–36; [uncommitted-work.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/lib/workspaces/uncommitted-work.ts), lines 82–98), so it may delete the only remaining copy. Make restoration report failure, and prevent workspace removal until the notes are committed or otherwise durably preserved. Test a failed restoration of a continue file after HEAD moves.

## blocks-the-design: Member teardown omits the gitlink safeguard

WI-2 in [PAN-8279.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/.pan/drafts/PAN-8279.md), lines 124–127, would ignore an outside commit when `pathsNeedingReview(parseRawDiffZ(diff-tree ...))` is empty. The existing merge-chain check reads gitlinks from both trees with `ls-tree` as well ([polyrepo-member-update.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8279/src/dashboard/server/routes/workspaces/polyrepo-member-update.ts), lines 169–175 and 217–224), because diff output can hide a submodule pointer change. A commit that also changes a planning file could pass WI-2's test when its gitlink is omitted from the diff, letting teardown delete work outside the merged PR. Apply the existing `changedGitlinks(parseGitlinks(...))` check in member teardown and add a note-plus-gitlink case.

```json coverage
[
  { "id": "planning-only-ahead-merges", "result": "same-as", "behavior": "notes-do-not-block" },
  { "id": "other-files-refuse", "result": "covered", "item": "notes-aside", "criterion": "notes-aside.ac2" },
  { "id": "reviewed-github-head", "result": "covered", "item": "notes-aside", "criterion": "notes-aside.ac1" },
  { "id": "cleanup-no-lost-work", "result": "covered", "item": "notes-aside", "criterion": "notes-aside.ac4" },
  { "id": "refusal-shown-once", "result": "covered", "item": "ask-agent-once", "criterion": "ask-agent-once.ac1" },
  { "id": "merge-workflow-docs", "result": "covered", "item": "notes-aside", "criterion": "notes-aside.ac5" }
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
    "id": "cleanup-no-lost-work",
    "expected": "Workspace cleanup does not label planning-only commits left after merge as lost work.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "the later removal of the workspace does not call these commits lost work."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "notes-aside",
      "criterion": "notes-aside.ac4"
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
