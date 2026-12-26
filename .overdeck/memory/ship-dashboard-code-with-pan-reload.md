---
type: project
description: New code reaches the dashboard only through pan reload, which builds
  origin/main; pan restart relaunches the active build; confirm with buildCommit
created: 2026-12-18
updated: 2026-12-22
---

pan reload builds origin/main in a separate deployment checkout under ~/.overdeck/deployments/dashboard/ (src/lib/deploy/build-from-origin.ts), not your working tree. With --green it builds the newest commit on main whose CI passed instead of the tip (PAN-7036). Uncommitted changes, and a primary checkout whose HEAD differs from origin/main, are left out of the deploy. pan restart relaunches the active pan reload deployment and falls back to the checkout's own dist/ only when that deployment cannot boot (src/cli/commands/restart.ts). So a local npm run build followed by pan restart still serves the old code. GET /api/health reports the running server's buildCommit.

**Why:** a fix was once "restarted live" with pan restart, and the server came back on the previous day's build.

**How to apply:** a change is live only after it has merged to main and a pan reload has run. Before saying it is live, check that your commit is an ancestor of the running build: git merge-base --is-ancestor <sha> <buildCommit from /api/health>. Do not pull or stash the primary checkout to prepare a reload; the reload does not build from it.
