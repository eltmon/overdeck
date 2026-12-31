---
type: project
description: "Give Playwright the full spec path (tests/<name>.spec.ts): a
  filter such as pan-8265 also matches the workspace folder and runs the whole
  browser suite"
created: 2026-12-31
updated: 2026-12-31
---

Playwright treats the file argument as a pattern on the absolute path. In workspaces/feature-pan-8265, 'npx playwright test pan-8265' therefore matched every spec, ran for 10 minutes, opened specs that point at the live dashboard on port 3011, and rewrote tracked pictures in docs/screenshots (PAN-8265, 2026-12-31).

**Why:** some specs use the live dashboard, and the run holds a gate slot of the whole machine.

**How to apply:** run 'npx playwright test tests/<name>.spec.ts' and check with --list first. Afterwards restore pictures that the run rewrote.
