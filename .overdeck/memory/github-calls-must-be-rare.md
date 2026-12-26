---
type: feedback
description: Calls to GitHub must be very rare, and the dashboard must stay
  usable on bad internet; never hold agents just because it is a hotspot
created: 2026-12-26
updated: 2026-12-26
---

On 2026-12-25 Overdeck saturated the operator's phone hotspot with GitHub requests until they rebooted. They asked for a complete redesign (PAN-7396, #7397).

**Why:** they work from hotspots and slow links; Overdeck has to run at full speed there, because the agents' own traffic is small. Only the polling was the problem.

**How to apply:** no new polling and no direct GitHub calls; everything goes through the one door in src/lib/network. Saving data and holding agents stays behind a setting that is off by default. In plans and reviews, ask how many requests a change makes.

**Budget (operator, 2026-12-26):** just a few calls at startup; more than 20 is cause for alarm. Also keep the number of open connections as low as possible.
