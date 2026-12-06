---
type: project
description: components/chat/ModelPicker calls onChange with the stored default
  model after its model list loads; never use it for a persisted setting
created: 2026-12-05
updated: 2026-12-05
---

The composer's ModelPicker (src/dashboard/frontend/src/components/chat/ModelPicker.tsx) re-selects loadStoredModel(getDefaultConversationModel()) once its model list loads, and calls onChange when that differs from value (unless liveConversation). PAN-6057 UAT caught it overwriting usage.fallback_model on every Settings visit and undoing a draft's fallback model on Home.
**Why:** the auto-resolve is meant for new-conversation drafts; any other value bound to it is silently replaced and, in Settings, saved.
**How to apply:** for a persisted model setting use the shared ModelSelect (components/shared/ModelPicker) with useAvailableModels; if a draft must hold a non-default model, expect one asynchronous reset after load.
