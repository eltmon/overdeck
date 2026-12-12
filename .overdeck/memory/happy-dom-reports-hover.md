---
type: project
description: "Frontend tests: happy-dom's matchMedia('(hover: hover)') returns
  true; the test-setup matchMedia stub never installs"
created: 2026-12-12
updated: 2026-12-12
---

In src/dashboard/frontend Vitest runs, window.matchMedia('(hover: hover)').matches is true: happy-dom ships its own matchMedia, so test-setup.ts's 'matches: false' fallback is skipped (verified 2026-12-12, PAN-6446).

**Why:** the PAN-6446 PRD assumed no-hover was the test default; hover-gated UI (Kanban card action rows) then failed existing tests.

**How to apply:** a test of hover-gated UI hovers first (fireEvent.pointerEnter) or spies window.matchMedia explicitly; never rely on a no-hover default.
