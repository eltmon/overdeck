---
type: project
description: Local Vitest runs include the quarantined flaky files; CI and
  verification skip them, so re-run a local red in isolation before believing it
created: 2026-12-18
updated: 2026-12-18
---

vitest.config.ts excludes the files listed in scripts/flaky-quarantine.txt only when CI or verification mode is set (excludeQuarantined = (isCI || isVerification) && !isFlakeLane). A local npm test or npx vitest run sets neither, so it runs the quarantined files, and pan release check runs npm test locally too. A known flake can then fail a local run that CI would pass.

**Why:** a quarantined test failing in a local full run once looked like a release blocker, and another looked like a merge regression; both passed alone.

**How to apply:** when a local run is red, check the failing file against scripts/flaky-quarantine.txt and re-run it alone. If it is quarantined, judge the change by the CI run for that commit. pan release takes that CI run as the proof and runs no tests itself (PAN-7810).
