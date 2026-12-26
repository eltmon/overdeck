---
type: feedback
description: "The Flywheel must notice broken views itself: check what the page
  shows for running agents, not only their process state"
created: 2026-12-26
updated: 2026-12-26
---

Operator, 2026-12-26: the Terminal tab of a running reviewer was empty with 'Connection lost', and the Flywheel should have noticed it and fixed the substrate cause (PAN-7454). It had only checked process states.

**Why:** the operator works in the dashboard; an agent that runs but looks dead there is a bug for them.

**How to apply:** after a deploy, open the Terminal and Conversation tab of one running agent of each kind (planning, work, review, test) read-only, and compare the row's words with the real state. File the class, not the single case.
