---
type: project
description: Herdr detects an agent only when the pane's foreground process group
  changes; claude-code launchers must keep set -m (src/lib/launcher-job-control.ts)
created: 2026-12-18
updated: 2026-12-18
---

Herdr looks for an agent in a pane only when the pane's foreground process group changes. A generated launcher is a non-interactive bash script without job control, so a harness started late inside it stays in the launcher's group and Herdr never detects it; exec does not help, because it keeps the group. pan start then fails with "herdr detected no agent in pane ... within 60000ms". harnessLaunchLines in src/lib/launcher-job-control.ts emits set -m for claude-code launchers and turns exec lines into a child plus exit $? (PAN-4564).

**Why:** finding this took a long bisect.

**How to apply:** when you change launcher generation, keep set -m and the child-plus-exit form for claude-code. If Herdr detection fails, run ps -o pid,pgid,tpgid for the harness: its pgid must equal the terminal's tpgid. Do not restart the Herdr server to test a theory; that kills the live conversation panes.
