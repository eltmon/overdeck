---
type: feedback
description: The Flywheel starts backlog issues only when the operator released
  them; an idle machine is no reason to start others
created: 2026-12-27
updated: 2026-12-29
status: superseded
superseded_by: flywheel-starts-what-it-recommends
---

Operator, 2026-12-27, answer to a clickable question: 'Only what I release (recommended)': finish what is running, then wait. The Flywheel had started 12 small unreleased issues that morning because the machine was idle.

**Why:** auto_pickup_backlog is off, and the operator expected the Flywheel to run out of work until they release issues or turn it on.

**How to apply:** start a backlog issue only with the `released` label (operator-only) or with auto-pickup on. Still allowed without it: what the operator asks for in their own words, finishing running work, a red main, and the epic they ordered (fewer GitHub calls, PAN-7436). File other findings as issues and list the best ones for release.
