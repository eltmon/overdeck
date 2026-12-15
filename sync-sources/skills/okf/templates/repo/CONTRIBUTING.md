---
type: Guide
title: Contributing
description: Contribution rules for this OKF knowledge bundle.
tags: [okf, contributing]
---

# Contributing

- Keep one idea per concept.
- Preserve unknown frontmatter keys and existing section IDs.
- Pages an LLM writes start as `status: draft`; a person reviews them before they become `stable`.
- Run `python3 .okf/scripts/okf.py validate` and `python3 .okf/scripts/okf.py lint --gate` before you push.
- Do not commit `.okf-index/`.
- Commit shared embedding shards only when the profile has `share: true`.
