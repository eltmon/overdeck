---
type: project
description: npm run typecheck skips the root, dashboard and frontend test files
  and everything under tests/; an undefined name there stays green until the test runs
created: 2026-12-18
updated: 2026-12-18
---

The root tsconfig.json includes only src/**/* and excludes **/*.test.ts and src/dashboard/**. src/dashboard/server/tsconfig.json and the frontend tsconfig exclude their *.test.* files and __tests__ folders. No typecheck lane includes the tests/ tree. Only some package lanes (for example packages/contracts) type-check their own tests. So a leftover reference in a main-suite test fails only when the test runs, and only in a value position; a stale name in a type position is erased and never fails.

**Why:** a module split once left old references in a test file; typecheck stayed green while the file threw ReferenceError at collection and turned main red.

**How to apply:** after renaming or splitting a module, grep the test trees (tests/, src/**/__tests__/, *.test.ts) for the old names, type positions included, and run the affected test files. A green typecheck is no evidence that a test file compiles.
