---
type: project
description: "Interactive spend-report timelapse: operator chose our own
  Gource-style player over hosting Rource (2026-12-18, PAN-6668)"
created: 2026-12-18
updated: 2026-12-18
---

Operator decision 2026-12-18: the interactive in-browser codebase timelapse for the token spend report is built from scratch (PAN-6668), not by hosting Rource or another port.

**Why:** Rource is GPL-3.0 outside code whose original repo is gone, and its look would not match the report.

**How to apply:** never vendor Gource, Rource or another visualizer's code for this; the player and its data script live in this repo.
