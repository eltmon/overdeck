---
type: feedback
description: Pass Vitest named test files only (at most 10 per run); a directory
  argument makes the gate queue size the run as the full suite and blocks every
  agent's gates
created: 2026-12-12
updated: 2026-12-12
---

Passing a directory (for example tests/lib/overdeck) to npx vitest run makes the gate admission queue size the run as the full suite (~11.7 GB). On a machine with ~12 GB free it is never admitted and holds up every other agent's gates for about 30 minutes (PAN-6448). Seen on PAN-6436, 2026-12-12; the Flywheel asked the agent to stop the run.

**Why:** the admission estimate keys on the arguments, and a directory reads as the whole suite.

**How to apply:** run Vitest on named test files only, at most 10 per command; split larger sets into several commands run one after another.
