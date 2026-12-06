---
type: feedback
description: Agent isolation stays OFF until sandboxed agents need zero operator
  help; operator rejected sandbox friction 2026-12-05
created: 2026-12-05
updated: 2026-12-05
---

Operator 2026-12-05: sandboxed agents asked them to run git commands (set-upstream, how to push); they called it unacceptable. agents.isolation.enabled is false in ~/.overdeck/config.yaml. **Why:** the operator must never do routine git or pipeline work for agents. **How to apply:** do not re-enable isolation until PAN-6132's end-to-end zero-prompt test passes; if an agent hits a sandbox wall, do the step yourself and file it, never ask the operator.
