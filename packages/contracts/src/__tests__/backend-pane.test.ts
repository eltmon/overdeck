import { describe, expect, it } from "vitest"

import {
  indexPanesByAgentKey,
  isActiveReviewerPane,
  isTerminalHandle,
  paneAgentKey,
  terminalHandle,
  type BackendPane,
} from "../backend-pane"
import type { SessionNode } from "../types"

function pane(overrides: Partial<BackendPane> = {}): BackendPane {
  return {
    id: "wKZ:p3",
    role: "work",
    harness: "claude-code",
    model: "claude-sonnet-5",
    state: "working",
    ...overrides,
  }
}

describe("paneAgentKey", () => {
  it("prefers agentId over terminalId and id", () => {
    const p = pane({ id: "wKZ:p3", terminalId: terminalHandle("term_65c8b78d3f05a5df"), agentId: "agent-pan-4311" })
    expect(paneAgentKey(p)).toBe("agent-pan-4311")
  })

  it("falls back to terminalId when agentId is absent", () => {
    const p = pane({ id: "wKZ:p3", terminalId: terminalHandle("term_65c8b78d3f05a5df"), agentId: undefined })
    expect(paneAgentKey(p)).toBe("term_65c8b78d3f05a5df")
  })

  it("falls back to id when neither agentId nor terminalId is present", () => {
    const p = pane({ id: "wKZ:p3", terminalId: undefined, agentId: undefined })
    expect(paneAgentKey(p)).toBe("wKZ:p3")
  })
})

describe("indexPanesByAgentKey", () => {
  it("keeps the live pane when the exited pane comes first", () => {
    const exited = pane({ id: "wKZ:p1", agentId: "agent-pan-4311", state: "exited" })
    const live = pane({ id: "wKZ:p2", agentId: "agent-pan-4311", state: "working" })
    const index = indexPanesByAgentKey([exited, live])
    expect(index.get("agent-pan-4311")).toBe(live)
  })

  it("keeps the live pane when the live pane comes first", () => {
    const exited = pane({ id: "wKZ:p1", agentId: "agent-pan-4311", state: "exited" })
    const live = pane({ id: "wKZ:p2", agentId: "agent-pan-4311", state: "working" })
    const index = indexPanesByAgentKey([live, exited])
    expect(index.get("agent-pan-4311")).toBe(live)
  })

  it("keeps the exited pane when it is the only pane for the agent", () => {
    const exited = pane({ id: "wKZ:p1", agentId: "agent-pan-4311", state: "exited" })
    const index = indexPanesByAgentKey([exited])
    expect(index.get("agent-pan-4311")).toBe(exited)
  })
})

describe("isActiveReviewerPane", () => {
  it("is true for review, test or uat roles in state working or blocked", () => {
    for (const role of ["review", "test", "uat"] as const) {
      for (const state of ["working", "blocked"] as const) {
        expect(isActiveReviewerPane(pane({ role, state }))).toBe(true)
      }
    }
  })

  it("is false for those roles when the state is idle, done, exited or unknown", () => {
    for (const role of ["review", "test", "uat"] as const) {
      for (const state of ["idle", "done", "exited", "unknown"] as const) {
        expect(isActiveReviewerPane(pane({ role, state }))).toBe(false)
      }
    }
  })

  it("is false for work, plan and conversation roles, and for no role, even while working", () => {
    for (const role of ["work", "plan", "conversation", undefined] as const) {
      expect(isActiveReviewerPane(pane({ role, state: "working" }))).toBe(false)
    }
  })
})

describe("TerminalHandle (PAN-7454)", () => {
  it("cannot be used as a session name", () => {
    const live: BackendPane | undefined = pane({ terminalId: terminalHandle("term_66390d8e1e6bbb2") })
    // @ts-expect-error a handle is not a session name; typecheck:contracts fails when it becomes a plain string again
    const tmuxSession: SessionNode["tmuxSession"] = live?.terminalId ?? "agent-pan-7431-review"
    expect(tmuxSession).toBe("term_66390d8e1e6bbb2")
  })

  it("recognises a Herdr handle and no agent, conversation or tmux name", () => {
    expect(isTerminalHandle("term_66390d8e1e6bbb2")).toBe(true)
    for (const name of ["agent-pan-7431-review", "planning-pan-7431", "conv-20261226-1", "term_", "term_notes", "my-term_66390d8e"]) {
      expect(isTerminalHandle(name)).toBe(false)
    }
  })
})
