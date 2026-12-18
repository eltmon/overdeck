---
type: feedback
description: Overdeck installs whatever a feature needs (pan
  install/sync/setup); never tell users 'Overdeck never installs anything' or
  hand them install commands
created: 2026-12-05
updated: 2026-12-05
---

Operator direction 2026-12-05: if Overdeck needs a tool for what the user is doing (e.g. socat/bubblewrap for agent isolation), pan install / pan sync / setup must install it automatically. Do not write docs, tutorials, UI or errors claiming Overdeck never installs anything, and do not make the user run install commands. Prefer user-space managed binaries in ~/.overdeck/bin (like Herdr, ttyd, mkcert, ast-grep) so no sudo is needed; when only a system package works (root-owned files, e.g. bubblewrap's AppArmor profile), pan install runs the package manager itself and asks for the sudo password once.

**Why:** the operator wants the fewest user actions; a dependency the user must install by hand is a broken setup, and 'never installs' wording in docs and tutorials contradicts what pan install already does.

**How to apply:** when a feature adds a prerequisite, add its install to pan install/sync in the same change, verify downloads (pinned version + sha256), keep managed binaries outside every path an isolated agent can write, and word docs as 'pan install sets this up'.
