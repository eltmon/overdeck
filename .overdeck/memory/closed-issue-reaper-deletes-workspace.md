---
type: feedback
description: Setting an issue Done/closed after its branch merges lets
  Overdeck's reaper rm -rf workspaces/feature-<id>, untracked files and nested
  worktrees included
updated: 2026-11-04
---

Overdeck's closed-issue reaper (reapIssueResidue) removes workspaces/feature-<issue> as soon as the issue is closed and its branch is merged. It deletes everything inside: untracked evidence files, and nested worktrees of other, unmerged branches. It happened on 2026-11-04 to an issue's evidence files and to three nested worktrees (overdeck#4240).

**Why:** the reaper checks only the issue branch's merge state, not untracked content or nested worktrees.

**How to apply:** keep evidence, notes and follow-up worktrees outside workspaces/feature-<id> (for example ~/.myn/<issue>-evidence and ~/Projects/hoff-<repo>-<slug>). Mark an issue Done only after you have stopped working in its workspace.
