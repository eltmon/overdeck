plan-digest: 6b618b2423e83ae5333e512d5caf55ab599f05f61c379a2e8b762e38ebbc448a

## blocks-the-design: Default test gate is missed when CI exists

The PRD correctly says the default `test` gate runs Overdeck's dashboard tests and fits no other project ([.pan/drafts/PAN-8059.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/.pan/drafts/PAN-8059.md), lines 30–31). The actual command always runs those frontend tests ([validation.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8059/src/lib/cloister/validation.ts), lines 291–296). Yet WI-3 reports the test gap only for `staysLocal` or a missing `.github/workflows` folder (PRD lines 156–159). A new GitHub project with workflows and valid `typecheck` and `lint` scripts would get no warning or replacement gates, then fail its default test gate. Treat that gate as unsuitable for every newly registered project using the Overdeck defaults, regardless of workflow files, and add a criterion for a project that has workflows.

## blocks-the-design: Add-project dialog omits clone setup gaps

The request says the Add-project dialog must say what tracker and gates are missing. WI-3 makes `gates` null before a clone because no repository files exist yet (PRD lines 156 and 174–178). D-9 sends the resulting gaps to the activity feed after the clone (PRD lines 56–57), and `narratives.NonGoals` explicitly excludes text in the clone, suggestion and nested dialog steps. A person who adds a cloned repository with only a `test` script leaves the dialog without seeing the fitting gate offer there. Show the post-clone gaps and the gate choice in the dialog's completion state, and make an acceptance criterion fail if the dialog closes without showing them.

```json coverage
[
  { "id": "preserve-project-comments", "result": "covered", "item": "registry-comments", "criterion": "registry-comments.ac1" },
  { "id": "name-actual-push-policy", "result": "covered", "item": "small-path-policy", "criterion": "small-path-policy.ac2" },
  { "id": "cli-project-setup-guidance", "result": "covered", "item": "cli-setup", "criterion": "cli-setup.ac1" },
  { "id": "dialog-project-setup-guidance", "result": "excluded", "nonGoal": "Showing the gaps as text in the clone, suggestion and nested steps of the dialog; the activity feed has them" },
  { "id": "document-project-setup", "result": "covered", "item": "cli-setup", "criterion": "cli-setup.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "preserve-project-comments",
    "expected": "Comments in projects.yaml survive adding, changing, and removing a project, with a test proving those operations.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A comment survives adding, changing and removing a project; a test proves it."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "registry-comments",
      "criterion": "registry-comments.ac1"
    }
  },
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
    "id": "cli-project-setup-guidance",
    "expected": "pan project add tells the user which tracker setup and fitting quality gates are still needed for the new project.",
    "basis": "inferred",
    "source": {
      "type": "request",
      "quote": "pan project add and the Add-project dialog say what is still missing: the tracker and fitting gates."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "cli-setup",
      "criterion": "cli-setup.ac1"
    }
  },
  {
    "id": "dialog-project-setup-guidance",
    "expected": "The Add-project dialog tells the user which tracker setup and fitting quality gates are still needed for the new project.",
    "basis": "inferred",
    "source": {
      "type": "request",
      "quote": "pan project add and the Add-project dialog say what is still missing: the tracker and fitting gates."
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: Showing the gaps as text in the clone, suggestion and nested steps of the dialog; the activity feed has them"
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
