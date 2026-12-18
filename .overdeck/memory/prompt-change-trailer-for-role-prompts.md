---
type: project
description: A branch that edits roles/*.md or the pan-flywheel SKILL.md needs a
  'Prompt-Change:' commit trailer, or lint:prompt-trailer fails
created: 2026-12-18
updated: 2026-12-18
---

npm run lint includes lint:prompt-trailer (scripts/check-prompt-change-trailer.sh). If the branch changes any roles/*.md file or sync-sources/skills/pan-flywheel/SKILL.md, at least one commit in merge-base..HEAD must carry a body line starting with Prompt-Change: and a reason. The lint chain stops at the first failing step, so the guards after it do not run until it passes.

**Why:** the failure often shows up only at the full lint before pan done, and amending is not allowed, so the fix becomes an extra empty commit.

**How to apply:** put Prompt-Change: <why> in the same commit as the prompt edit. If you missed it, add one git commit --allow-empty with the trailer (commitlint caps body lines at 100 characters).
