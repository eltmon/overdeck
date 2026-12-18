---
type: feedback
description: "Panopticon is the old name: change any 'panopticon' or
  'panopticon-cli' you see to Overdeck, even when out of scope; keep only the
  pan command and the PAN issue prefix"
created: 2026-12-06
updated: 2026-12-06
---

The product was renamed from Panopticon (panopticon-cli) to Overdeck. Wherever an agent sees 'panopticon' or 'panopticon-cli' (docs, UI text, config keys, tool output, memory), it changes it to Overdeck, even when that is outside the task at hand. Two things keep the old letters on purpose: the `pan` command (an alias of `overdeck`) and the `PAN-` issue prefix.

**Why:** Operator, 2026-12-06: "anywhere you see panopticon or panopticon-cli please go ahead and change those to Overdeck (Even if it is out of scope of what you are working on, please make the change anyway). The only thing we still use to reference it is the pan command and the PAN issue prefix." A bot had just told a user their conversations were in the 'panopticon-cli' project.

**How to apply:** Fix the occurrence in the same change when it is a text or doc edit. When the old name is an identifier that other state depends on (a project key in projects.yaml, a file or database name, an env var), check what reads it first and rename through the supported path; never leave both names live. Interpretation (mine): historical records such as old commit messages, closed issues and changelog entries stay as written.
