---
type: project
description: pan restart relaunches the build already deployed; only pan reload
  builds and ships new code (origin/main); confirm with buildCommit in /api/health
created: 2026-12-18
updated: 2026-12-18
---

The dashboard runs from a deployment generation under ~/.overdeck/deployments/dashboard/, not from the repo's dist/. pan restart restarts that existing bundle, so after a commit and a local npm run build it still serves the old code. pan reload builds origin/main in a separate deployment checkout (src/lib/deploy/build-from-origin.ts), not your working tree: uncommitted changes and a primary HEAD that differs from origin/main are left out of the deploy. GET /api/health reports the running server's buildCommit.

**Why:** a fix was once "restarted live" with pan restart and the server came back on the previous day's build.

**How to apply:** to ship code, push it to main and run pan reload. Before saying a change is live, check that your commit is an ancestor of the running build: git merge-base --is-ancestor <sha> <buildCommit from /api/health>. Do not pull or stash the primary checkout to prepare a reload; it does not build from it.
