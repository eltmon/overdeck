plan-digest: 5640c88dab9a48f0059f00ae2ce5c1ab51748ad57a82a4917a7b4bbf1ae6bb23

## blocks-the-design: Lossy fallback removes unrelated comments

The request requires a comment to survive removing a project. [PAN-8059.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/.pan/drafts/PAN-8059.md), lines 65–67 and 99–100, instead permits rewriting the entire registry when an edit cannot preserve the YAML values; the draft's `registry-comments.ac4` explicitly expects that rewrite to lose comments when a removed project's anchor is used elsewhere. That case removes comments in other projects, although they are outside the removed value. `stringifyYaml` currently does exactly this at [projects.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/lib/projects.ts), lines 661–695. Replace the lossy fallback with a comment-preserving edit for this case and make the removal test fail if an unrelated comment disappears.

## blocks-the-design: Linear team flag hides an unnamed tracker

[PAN-8059.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/.pan/drafts/PAN-8059.md), lines 194–196, suppresses the missing-tracker guidance for `pan project add --linear-team`. The command sets only `issue_prefix`, not `tracker: linear`, at [project.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/cli/commands/project.ts), lines 284–293. `namedIssueTracker` expressly returns null for a prefix-only Linear project at [project-tracker-type.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/lib/project-tracker-type.ts), lines 145–153. A no-remote project added with that flag therefore still lacks a named tracker, but the proposed CLI output says nothing is missing. Either persist `tracker: linear` for the flag or keep the warning until that field is set; update `cli-setup.ac2` to test the resulting config and message together.

## blocks-the-design: Reconciliation cannot supply dialog gaps

[PAN-8059.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/.pan/drafts/PAN-8059.md), lines 215–220, says to pass `setupGaps` through the dialog's reconciliation branch, but does not change the server source for that branch. A completed disk reconciliation returns only key, path and workspace ID at [create-recovery.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/lib/projects/create-recovery.ts), lines 144–149; the route forwards that outcome at [project-create-routes.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/dashboard/server/routes/project-create-routes.ts), lines 207–215. The client then builds a new `CreatedProject` from those fields at [useProjectCreateIntent.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/dashboard/frontend/src/components/project/new/useProjectCreateIntent.ts), lines 289–304. After a recovered successful add, the last step receives no gaps and closes without the tracker or gate guidance. Add a read-only setup-gap result to completed recovery, pass it through the client, and test that recovered completion shows the last step.

## footnote: Stale exclusion contradicts the revised dialog plan

The draft xBRIEF's `plan.metadata.expectedBehaviors` still marks `dialog-project-setup-guidance` as excluded because the activity feed supposedly shows the gaps ([step-2.md](/home/eltmon/.overdeck/agents/agent-pan-8059-worker-2/step-2.md), lines 239–250). The current PRD says that exclusion and activity-feed design were removed ([PAN-8059.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/.pan/drafts/PAN-8059.md), lines 244–248). Change the metadata decision to the revised `dialog-setup` coverage so the draft does not carry two conflicting decisions for the same result.

```json coverage
[
  { "id": "preserve-project-comments", "result": "same-as", "behavior": "preserve-project-comments" },
  { "id": "name-actual-push-policy", "result": "covered", "item": "small-path-policy", "criterion": "small-path-policy.ac2" },
  { "id": "cli-project-setup-guidance", "result": "same-as", "behavior": "cli-project-setup-guidance" },
  { "id": "dialog-project-setup-guidance", "result": "same-as", "behavior": "dialog-project-setup-guidance" },
  { "id": "document-project-setup", "result": "covered", "item": "cli-setup", "criterion": "cli-setup.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "name-actual-push-policy",
    "expected": "The small path message names the project's actual push_policy value.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The message names the value that is set."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "small-path-policy",
      "criterion": "small-path-policy.ac2"
    }
  },
  {
    "id": "document-project-setup",
    "expected": "Project registration documentation explains the tracker and fitting quality gate setup.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The documentation says the same."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "cli-setup",
      "criterion": "cli-setup.ac5"
    }
  }
]
```
