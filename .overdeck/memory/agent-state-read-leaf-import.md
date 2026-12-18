---
type: project
description: New lib modules import getAgentState from agents/agent-state-read.js;
  importing agents/agent-state.js often creates a new cycle that lint:circular rejects
created: 2026-12-18
updated: 2026-12-18
---

src/lib/agents/agent-state.ts imports a large module graph. A new module that imports agent-state.js and is itself imported from that graph forms a new import cycle, and npm run lint:circular (scripts/lint-circular-deps.sh) fails on any cycle missing from scripts/circular-deps-baseline.txt. src/lib/agents/agent-state-read.ts is the leaf that defines getAgentState; agent-state.ts only re-exports it.

**Why:** a new cloister module failed lint:circular on the agent-state.js import and passed once it imported agent-state-read.js instead.

**How to apply:** in new lib code, import getAgentState (and the AgentState type) from agents/agent-state-read.js. Tests must then vi.mock that path; a mock of agent-state.js does not intercept it. Run npm run lint:circular before pan done.
