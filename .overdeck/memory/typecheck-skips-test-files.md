---
type: project
description: npm run typecheck checks no test file; an undefined name in a test
  stays green until that test runs
created: 2026-12-18
updated: 2026-12-18
---

The root tsconfig.json includes only src/**/* and excludes **/*.test.ts and src/dashboard/**. src/dashboard/server/tsconfig.json excludes **/*.test.ts and **/__tests__/**, and the frontend tsconfig excludes its tests too. tsconfig.hooks.json and tsconfig.evals.json cover only sync-sources/hooks and evals. So no part of npm run typecheck reads tests/** or any *.test.ts file, and lint does not catch undefined names either. A leftover reference fails only when the test runs, and only in a value position; a stale name in a type position is erased and never fails.

**Why:** a module split once left old references in a test file; typecheck stayed green while the file threw ReferenceError at collection and turned main red.

**How to apply:** after renaming or splitting a module, grep the test trees (tests/, src/**/__tests__/, *.test.ts) for the old names, type positions included, and run the affected test files. A green typecheck is no evidence that a test file compiles.
