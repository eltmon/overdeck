plan-digest: 2329371775cea7b3efc6a0305d8b67b2fb93633b6e43915eee3d415ab2b3082c

## blocks-the-design: Existing install-created locks still block

The reported workspace already has `?? package-lock.json` after Overdeck's install. [PAN-8058.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8058/.pan/drafts/PAN-8058.md), line 21, chooses the old plain install whenever that file is on disk, and the draft's `narratives.NonGoals` explicitly leaves an older Overdeck-created lock file there. The start gate still refuses any such status ([spawn-issue.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8058/src/dashboard/server/routes/agents/spawn-issue.ts), lines 759–780); `pan done` still reports it ([done-preflight.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8058/src/lib/work/done-preflight.ts), lines 90–95). Thus the workspace that exposed the issue remains stuck, although the request says an Overdeck-created lock file never counts as uncommitted work. The linked criteria start with a workspace installed *after* the new helper, so they can pass while this case fails.

Resolve the already-created-workspace case explicitly, with a way to distinguish Overdeck's file from an intentional agent file and a regression test beginning with the reported dirty status. If that history cannot be established safely, ask the operator to narrow the expected behavior to future installs; the draft cannot silently exclude the reported workspace.

## sharpens-framing: pnpm and Bun checks prove only command selection

[PAN-8058.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8058/.pan/drafts/PAN-8058.md), lines 69–73, calls for the pnpm and Bun command table as text, a real npm cleanliness run, and a Bun failure stub. `install-without-lockfile.ac1` likewise requires an empty Git status only for real npm. A pnpm or Bun install could still leave its lock file and all these checks would pass. This leaves the request to check those managers unproved, despite the metadata link to that criterion.

Make the acceptance criterion require a successful real pnpm and Bun install in temporary lock-free Git repositories, followed by an assertion that their lock files are absent and Git status is clean. Keep the existing failure-code checks.

```json coverage
[
  { "id": "automatic-start", "result": "same-as", "behavior": "automatic-start" },
  { "id": "pan-done", "result": "same-as", "behavior": "pan-done" },
  { "id": "intentional-lock-change", "result": "covered", "item": "install-without-lockfile", "criterion": "install-without-lockfile.ac4" },
  { "id": "real-uncommitted-file", "result": "covered", "item": "install-without-lockfile", "criterion": "install-without-lockfile.ac4" },
  { "id": "other-package-managers", "result": "same-as", "behavior": "other-package-managers" }
]
```

```json expected-behaviors
[
  {
    "id": "intentional-lock-change",
    "expected": "A lock file deliberately changed by the agent still counts as uncommitted work.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A lock file that the agent changed on purpose still counts."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac4"
    }
  },
  {
    "id": "real-uncommitted-file",
    "expected": "A real uncommitted file is still refused.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "one shows that a real uncommitted file is still refused"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac4"
    }
  }
]
```
