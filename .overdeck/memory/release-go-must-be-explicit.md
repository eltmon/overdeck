---
type: feedback
description: A release tag needs the operator's explicit yes to the question
  asked; a prepared step or a run command is not a yes
created: 2026-12-24
updated: 2026-12-24
---

On 2026-12-24 the Flywheel asked 'publish 0.101.0 now or wait?', took the operator's npm trust command as the answer and pushed the tag. The operator wanted to wait; the run was cancelled before anything was published.

**Why:** publishing cannot be undone, and an open question stays open until it is answered.

**How to apply:** when a question about a release is open, do nothing that starts the publishing until the operator answers that question in words.
