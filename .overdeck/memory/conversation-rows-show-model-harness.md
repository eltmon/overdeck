---
type: feedback
description: Every conversation-list row must show model and harness the same
  way; operator wants richer, better-looking rows modelled on t3code (PAN-6564)
created: 2026-12-14
updated: 2026-12-14
---

Operator, 2026-12-14: sidebar conversation rows showed the harness on some rows (Codex) and not others, and never the model. The operator had complained before and the complaint was lost. Every row must show model and harness consistently, in a fixed slot, with a richer, aligned meta line; t3code's thread list (~/Projects/t3code apps/web/src/components/Sidebar.tsx, ThreadStatusIndicators.tsx) is the reference. Tracked in PAN-6564.

**Why:** the operator scans many conversations across harnesses and needs model and harness at a glance; repeating the complaint means it was not captured.

**How to apply:** any change to conversation rows (sidebar, God View, palette) keeps model and harness visible on every row; for PAN-6564 and PAN-4918 the operator waived the mockup step and approved verbatim t3code copying with Ported-from headers (2026-12-14), and wants them shipped to npm.
