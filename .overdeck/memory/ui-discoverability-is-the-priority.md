---
type: feedback
description: Operator calls the Overdeck UI awful because features exist but are
  hard to reach; UI reworks need clickable mockups first
updated: 2026-11-14
---

The operator (2026-11-14) said Overdeck's UI is awful across the board: a year of features exists (diffs, file explorer, changes) but nothing is obvious to get to. Example: from a conversation tab there was no way to see what the agent changed or open the project's files. They asked for real redesigns rather than minimal patches, with mockups shown before any production change.

**Why:** shipping a capability without an obvious entry point from where the user already is (a conversation tab, project Home) gives them nothing.

**How to apply:** every new UI capability needs an entry point from the conversation tab and project Home, specified in the PRD. For UI rework, audit with screenshots, build an interactive HTML mockup in .tmp/, get the operator's reaction, then write the PRD.
