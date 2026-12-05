/**
 * PAN-832 WI-7: AgentLiveFiguresChangedEvent schema + reducer case.
 * null clears a field; the key being absent from the payload leaves it alone.
 */
import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { DomainEvent } from "./events"
import { INITIAL_READ_MODEL_STATE, applyEvent } from "./event-reducers"

const decodeDomainEvent = Schema.decodeUnknownSync(DomainEvent)

function baseAgentSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: "agent-pan-1",
    issueId: "PAN-1",
    status: "running",
    costSoFar: 0,
    lastActivity: "old",
    ...overrides,
  }
}

function seedState(agentId: string, agent: Record<string, unknown>) {
  const created = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
    type: "agent.created",
    sequence: 1,
    timestamp: "2026-12-05T00:00:00.000Z",
    payload: { agentId, issueId: agent.issueId, agent },
  }))
  return created
}

describe("agent.live_figures_changed", () => {
  it("decodes through DomainEvent even with sequence -1 (emitOnly, never persisted)", () => {
    const event = {
      type: "agent.live_figures_changed" as const,
      sequence: -1,
      timestamp: "2026-12-05T06:00:00.000Z",
      payload: { agentId: "agent-pan-1", costSoFar: 2.5, lastActivity: "2026-12-05T06:00:00.000Z" },
    }

    expect(decodeDomainEvent(event)).toEqual(event)
  })

  it("sets both costSoFar and lastActivity when present", () => {
    const state = seedState("agent-pan-1", baseAgentSnapshot())
    const next = applyEvent(state, decodeDomainEvent({
      type: "agent.live_figures_changed",
      sequence: -1,
      timestamp: "2026-12-05T06:00:00.000Z",
      payload: { agentId: "agent-pan-1", costSoFar: 2.5, lastActivity: "2026-12-05T06:00:00.000Z" },
    }))

    expect(next.agentsById["agent-pan-1"]).toMatchObject({
      costSoFar: 2.5,
      lastActivity: "2026-12-05T06:00:00.000Z",
    })
  })

  it("null clears costSoFar and an absent lastActivity key leaves the stored value", () => {
    const state = seedState("agent-pan-1", baseAgentSnapshot())
    const next = applyEvent(state, decodeDomainEvent({
      type: "agent.live_figures_changed",
      sequence: -1,
      timestamp: "2026-12-05T06:00:00.000Z",
      payload: { agentId: "agent-pan-1", costSoFar: null },
    }))

    expect("costSoFar" in next.agentsById["agent-pan-1"]!).toBe(false)
    expect(next.agentsById["agent-pan-1"]!.lastActivity).toBe("old")
  })

  it("never moves a newer stored lastActivity backward (a delayed emission raced agent.stopped)", () => {
    const state = seedState("agent-pan-1", baseAgentSnapshot({ lastActivity: "2026-12-05T06:30:00.000Z" }))
    const next = applyEvent(state, decodeDomainEvent({
      type: "agent.live_figures_changed",
      sequence: -1,
      timestamp: "2026-12-05T06:00:00.000Z",
      // Read before the stop, delivered after it — older than the stored value.
      payload: { agentId: "agent-pan-1", lastActivity: "2026-12-05T06:00:00.000Z" },
    }))

    expect(next.agentsById["agent-pan-1"]!.lastActivity).toBe("2026-12-05T06:30:00.000Z")
  })

  it("leaves agentsById unchanged for an agent not yet in the read model", () => {
    const next = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
      type: "agent.live_figures_changed",
      sequence: -1,
      timestamp: "2026-12-05T06:00:00.000Z",
      payload: { agentId: "agent-unknown", costSoFar: 9 },
    }))

    expect(next.agentsById).toEqual(INITIAL_READ_MODEL_STATE.agentsById)
  })
})
