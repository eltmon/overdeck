---
type: feedback
description: A closed issue loses workspaces/feature-<id> right after its
  branch merges, or 3 days later; changes, secrets and pan workspace keep hold
  the folder, other ignored files go with it
updated: 2026-12-29
---

Overdeck removes workspaces/feature-<issue> by itself once the issue is closed and its branch is merged. The closed-issue reaper (reapIssueResidue) and the close-out do it right after the close. A folder that they leave goes 3 days after the close (removeFinishedFolders, PAN-7991).

A folder stays while it holds a changed or new file, a commit that is not merged, a secret or a database, or a checkout with work of its own. Files in `.tmp/` hold it for 3 days only: then they are copied to `~/.overdeck/removed-folders/<issue>/files/` and the folder goes. Other gitignored files (logs, build output) go without a question. The branch stays, unless `close_out.delete_feature_branch` is on.

**Why:** on 2026-11-04 the reaper deleted an issue's untracked evidence files and three nested worktrees (overdeck#4240). The checks above came after that.

**How to apply:** keep evidence, notes and follow-up worktrees outside workspaces/feature-<id> (for example ~/.myn/<issue>-evidence and ~/Projects/hoff-<repo>-<slug>). To go on using the folder of a finished issue, run `pan workspace keep <issue>`; `pan workspace unkeep <issue>` ends that.
