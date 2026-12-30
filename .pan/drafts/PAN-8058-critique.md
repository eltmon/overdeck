plan-digest: 09bd5715c1ccd30343b0097ef6b5c8762bb78b356b859b79169abe4e97807262

## blocks-the-design: Verification can recreate the lock file

The draft excludes a project's `install` quality gate (PRD lines 71–72; `narratives.NonGoals`), but `src/lib/cloister/verification-runner.ts` lines 427–475 runs that gate after `installWorkspaceDependencies`. In `src/lib/cloister/validation.ts` lines 466–468, `dependenciesInstalled` skips only CPU admission; lines 518–544 still execute the gate command. Thus a configured host `install` gate of `npm install` recreates `package-lock.json` in the stated no-lockfile npm project, and `pan done` still sees it through `src/lib/work/done-preflight.ts` lines 71–93. The linked `install-without-lockfile.ac1` checks only the helper's npm run, so it cannot fail on this path. Resolve the exact plain-install gate case after a successful helper install, or specify another concrete way the plan-to-merge flow survives it; add that configuration to the acceptance test.

## blocks-the-design: Yarn installs change dependency versions

The current default selects npm when `bun.lock` is absent (`src/lib/workspace-manager/create.ts` line 432; `src/cli/commands/workspace-create.ts` line 460). The PRD's D-4 (line 30) explicitly says its `npm install --no-package-lock` solution no longer takes versions from an existing `yarn.lock` and instead selects the newest allowed versions. A Yarn project's verification would therefore test a different dependency set while leaving its tracked lock file unchanged. That breaks the requested Yarn case even if the worktree stays clean. Preserve the lock file's resolved versions for Yarn projects, and require a test with a pinned `yarn.lock` whose version differs from the latest allowed version.

## footnote: the package.json guard is conditional

PRD line 55 says to keep the early return without `package.json`, but `src/lib/cloister/verification-member.ts` line 159 returns early only when `keepLockfile` is true. Clarify that condition in the work item so the implementer does not infer a broader existing guard.

```json coverage
[
  {"id":"automatic-start","result":"covered","item":"install-without-lockfile","criterion":"install-without-lockfile.ac3"},
  {"id":"pan-done","result":"covered","item":"install-without-lockfile","criterion":"install-without-lockfile.ac4"},
  {"id":"intentional-lock-change","result":"covered","item":"install-without-lockfile","criterion":"install-without-lockfile.ac4"},
  {"id":"real-uncommitted-file","result":"covered","item":"install-without-lockfile","criterion":"install-without-lockfile.ac4"},
  {"id":"other-package-managers","result":"covered","item":"install-without-lockfile","criterion":"install-without-lockfile.ac1"},
  {"id":"full-npm-flow","result":"same-as","behavior":"no-hands"}
]
```

```json expected-behaviors
[
  {
    "id": "automatic-start",
    "expected": "The work agent starts automatically after planning when an Overdeck install created the only uncommitted lock file.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A file that Overdeck's own install creates never counts as somebody's uncommitted work, neither at the automatic start nor in `pan done`."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac3"
    }
  },
  {
    "id": "pan-done",
    "expected": "`pan done` accepts a workspace whose only uncommitted change is a lock file created again by Overdeck verification.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A file that Overdeck's own install creates never counts as somebody's uncommitted work, neither at the automatic start nor in `pan done`."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac4"
    }
  },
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
      "quote": "one shows that a real uncommitted file is still refused."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac4"
    }
  },
  {
    "id": "other-package-managers",
    "expected": "Install-created pnpm, Yarn, and Bun lock files receive the same treatment as npm lock files.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The same for pnpm, Yarn and Bun lock files should be checked."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "install-without-lockfile",
      "criterion": "install-without-lockfile.ac1"
    }
  }
]
```
