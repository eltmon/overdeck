---
type: project
description: A pan handoff worktree that keeps feature/<id> checked out blocks
  PR adoption; detach it after pushing, never pan workspace create
created: 2026-12-03
updated: 2026-12-03
---

PR adoption (PAN-4605) refuses while feature/<id> is checked out in the handoff's --cwd worktree, and a refusal with no workspace journals nothing. Creating the workspace by hand with pan workspace create then loses the PAN-4786 no-plan exemption, and verification fails at incomplete-plan-items (PAN-5814 / #5927, tracked in #5932).

**Why:** the exemption reads only workspace.adopted or adoption-failed journal entries, and the journal is never backfilled.

**How to apply:** in a handoff worktree, run git switch --detach after pushing the PR and before pan review request, so adoption can create the workspace itself. Don't create the workspace by hand. If it already happened, the gate for that PR is independent review plus green CI and a merge pinned to the head (as with #5861 and #5927).
