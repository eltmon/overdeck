---
type: feedback
description: "Every issue needs an xBRIEF plan in its Plan tab, also
  pipeline-machinery work handed to a conversation: plan first, then code"
created: 2026-12-24
updated: 2026-12-24
---

The operator opened PAN-7336 on 2026-12-24 and found no xBRIEF plan in the Plan tab, for the second time that day; issues handed to conversations had none.

**Why:** the plan is how the operator follows and judges the work; an issue without one looks like Overdeck lost it.

**How to apply:** start issues with pan start. Where the pipeline-machinery rule asks for a supervised conversation, the brief's first step is an xBRIEF written with the write-xbrief skill in .pan/specs on the issue's branch, before any code.
