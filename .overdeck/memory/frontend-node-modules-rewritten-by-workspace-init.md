---
type: project
description: Workspace devcontainer init's bun install rewrites the host's
  frontend node_modules into dangling links; host bun install repairs it
created: 2026-12-05
updated: 2026-12-05
source: PAN-6038 work agent 2026-12-05
supersedes:
  - frontend-node-modules-dangling-after-verification
---

A workspace's frontend node_modules (src/dashboard/frontend/node_modules) turns into ~45 dangling hash-suffixed links whenever the workspace's devcontainer `init` service runs `bun install`. The stack bind-mounts the workspace root at /workspaces/overdeck and shadows only the root node_modules with the container-node-modules volume, so the container's install rewrites the frontend node_modules links on the host to store paths that exist only in the container. Observed on PAN-6038 (2026-12-05): `docker compose ... up -d frontend` reran init, and the next host frontend vitest failed at startup with EEXIST (symlink .../@betteroffice/docx). This replaces the earlier "cause not verified" note, which saw it after verification runs that start the stack.

**Why:** the failure looks like a code or merge break but is install state, and the trigger is the workspace stack, not the test.

**How to apply:** after anything that runs the workspace init (compose up, a verification run that starts the stack), check `find src/dashboard/frontend/node_modules -maxdepth 2 -xtype l | wc -l`; if it is not 0, run `bun install` in the worktree on the host before frontend tests. To rebuild only the server for a workspace stack, run `npm run build:dashboard:server` on the host and `docker compose -p overdeck-<folder> -f .devcontainer/docker-compose.devcontainer.yml restart server`, which skips init.

