import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { AgentContextSaturationChangedEvent, BackendPaneChangedEvent, DomainEvent, IssueStateChangedEvent, OperatorInterventionEvent, SubstrateBugFiledEvent, SweepScanEvent, SystemHeartbeatEvent, WorkCompletedEvent } from "./events"
import { AgentSnapshot } from "./types"
import { INITIAL_READ_MODEL_STATE, applyEvent } from "./event-reducers"

const decodeAgentContextSaturationChangedEvent = Schema.decodeUnknownSync(AgentContextSaturationChangedEvent)
const decodeOperatorInterventionEvent = Schema.decodeUnknownSync(OperatorInterventionEvent)
const decodeSubstrateBugFiledEvent = Schema.decodeUnknownSync(SubstrateBugFiledEvent)
const encodeSubstrateBugFiledEvent = Schema.encodeSync(SubstrateBugFiledEvent)
const decodeSystemHeartbeatEvent = Schema.decodeUnknownSync(SystemHeartbeatEvent)
const decodeSweepScanEvent = Schema.decodeUnknownSync(SweepScanEvent)
const decodeDomainEvent = Schema.decodeUnknownSync(DomainEvent)

const operatorInterventionKinds = [
  "tell",
  "pause",
  "restart",
  "manual_edit",
  "deep_wipe",
  "unpause",
  "untroubled",
] as const

function operatorInterventionEvent(kind: typeof operatorInterventionKinds[number]) {
  return {
    type: "operator.intervention",
    sequence: 1,
    timestamp: "2026-05-25T12:00:00.000Z",
    payload: {
      issueId: "PAN-1487",
      kind,
      source: "pan tell",
    },
  }
}

describe("Stall sweeper observation events", () => {
  it("keeps scan observations while rejecting retired actor events", () => {
    const scan = {
      type: "sweep.scan",
      sequence: 1,
      timestamp: "2026-08-05T13:00:00.000Z",
      payload: { issueCount: 1, rowCount: 1, rows: [{ issueId: "PAN-3552", orbit: "stuck-flag", parkedAt: "2026-08-05T12:00:00.000Z" }] },
    }

    expect(decodeSweepScanEvent(scan)).toEqual(scan)
    expect(decodeDomainEvent(scan)).toEqual(scan)
    expect(() => decodeDomainEvent({ type: "sweep.action", sequence: 2, timestamp: scan.timestamp, payload: { issueId: "PAN-3552", orbit: "stuck-flag", action: "re-drive" } })).toThrow()
    expect(() => decodeDomainEvent({ type: "sweep.unparked", sequence: 3, timestamp: scan.timestamp, payload: { issueId: "PAN-3552", orbit: "stuck-flag", action: "re-drive" } })).toThrow()
  })
})

describe("AgentContextSaturationChangedEvent", () => {
  it("decodes set and clear events through DomainEvent", () => {
    const setEvent = {
      type: "agent.context_saturation_changed",
      sequence: 1,
      timestamp: "2026-06-05T12:00:00.000Z",
      payload: {
        agentId: "agent-pan-1615",
        contextSaturatedAt: "2026-06-05T12:00:00.000Z",
      },
    }
    const clearEvent = {
      type: "agent.context_saturation_changed",
      sequence: 2,
      timestamp: "2026-06-05T12:01:00.000Z",
      payload: {
        agentId: "agent-pan-1615",
      },
    }

    expect(decodeAgentContextSaturationChangedEvent(setEvent)).toEqual(setEvent)
    expect(decodeDomainEvent(setEvent)).toEqual(setEvent)
    expect(decodeAgentContextSaturationChangedEvent(clearEvent)).toEqual(clearEvent)
    expect(decodeDomainEvent(clearEvent)).toEqual(clearEvent)
  })
})

describe("SystemHeartbeatEvent", () => {
  it("decodes through DomainEvent and leaves the read model unchanged", () => {
    const event = {
      type: "system.heartbeat",
      timestamp: "2026-06-07T03:10:00.000Z",
      payload: { ts: 1780792200000 },
    }

    expect(decodeSystemHeartbeatEvent(event)).toEqual(event)
    const decoded = decodeDomainEvent(event)
    expect(decoded).toEqual(event)
    expect(applyEvent(INITIAL_READ_MODEL_STATE, decoded)).toBe(INITIAL_READ_MODEL_STATE)
  })
})

describe("OperatorInterventionEvent", () => {
  it.each(operatorInterventionKinds)("decodes %s interventions", (kind) => {
    const event = operatorInterventionEvent(kind)

    expect(decodeOperatorInterventionEvent(event)).toEqual(event)
    expect(decodeDomainEvent(event)).toEqual(event)
  })

  it("rejects unknown intervention kinds", () => {
    expect(() => decodeOperatorInterventionEvent({
      ...operatorInterventionEvent("tell"),
      payload: {
        ...operatorInterventionEvent("tell").payload,
        kind: "poke",
      },
    })).toThrow()
  })
})

// PAN-1990 FR-15: issueId-carrying event payloads additively carry an
// optional workspaceId once a workspace row exists for the issue. No field
// was removed or renamed — decode must accept payloads with and without it,
// across every structural shape (plain top-level, nested struct, and an
// already-optional issueId).
describe("events-workspaceid (PAN-1990 ac2)", () => {
  it("OperatorInterventionEvent decodes with and without workspaceId", () => {
    const withWorkspace = {
      ...operatorInterventionEvent("tell"),
      payload: { ...operatorInterventionEvent("tell").payload, workspaceId: "ws-pan-1487" },
    }
    const withoutWorkspace = operatorInterventionEvent("tell")

    expect(decodeOperatorInterventionEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeDomainEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeOperatorInterventionEvent(withoutWorkspace)).toEqual(withoutWorkspace)
    expect(decodeDomainEvent(withoutWorkspace)).toEqual(withoutWorkspace)
  })

  it("WorkCompletedEvent (plain top-level payload) decodes with and without workspaceId", () => {
    const decodeWorkCompletedEvent = Schema.decodeUnknownSync(WorkCompletedEvent)
    const withWorkspace = {
      type: "work.completed",
      sequence: 1,
      timestamp: "2026-07-29T00:00:00.000Z",
      payload: { issueId: "PAN-1990", workspaceId: "ws-pan-1990" },
    }
    const withoutWorkspace = {
      type: "work.completed",
      sequence: 2,
      timestamp: "2026-07-29T00:01:00.000Z",
      payload: { issueId: "PAN-1990" },
    }

    expect(decodeWorkCompletedEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeDomainEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeWorkCompletedEvent(withoutWorkspace)).toEqual(withoutWorkspace)
    expect(decodeDomainEvent(withoutWorkspace)).toEqual(withoutWorkspace)
  })

  it("AgentHeartbeatDeadEvent (already-optional issueId) decodes with and without workspaceId", () => {
    const decodeEvent = Schema.decodeUnknownSync(AgentHeartbeatDeadEvent)
    const withWorkspace = {
      type: "agent.heartbeat_dead",
      sequence: 1,
      timestamp: "2026-07-29T00:00:00.000Z",
      payload: { agentId: "agent-pan-1990", issueId: "PAN-1990", workspaceId: "ws-pan-1990" },
    }
    const withoutWorkspaceOrIssue = {
      type: "agent.heartbeat_dead",
      sequence: 2,
      timestamp: "2026-07-29T00:01:00.000Z",
      payload: { agentId: "agent-pan-1990" },
    }

    expect(decodeEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeDomainEvent(withWorkspace)).toEqual(withWorkspace)
    expect(decodeEvent(withoutWorkspaceOrIssue)).toEqual(withoutWorkspaceOrIssue)
    expect(decodeDomainEvent(withoutWorkspaceOrIssue)).toEqual(withoutWorkspaceOrIssue)
  })

  it("IssueStateChangedEvent carries the derived state and decodes through DomainEvent", () => {
    const decodeEvent = Schema.decodeUnknownSync(IssueStateChangedEvent)
    const event = {
      type: "issue_state.changed",
      sequence: 1,
      timestamp: "2026-07-29T00:00:00.000Z",
      payload: {
        issueState: {
          issueId: "PAN-1990",
          state: "ready",
          pr: { url: "https://github.com/o/r/pull/7", number: 7, reviewState: "approved", checks: "green", mergeable: true },
        },
      },
    }
    expect(decodeEvent(event)).toEqual(event)
    expect(decodeDomainEvent(event)).toEqual(event)
  })

  it("BackendPaneChangedEvent carries the pane and decodes through DomainEvent", () => {
    const decodeEvent = Schema.decodeUnknownSync(BackendPaneChangedEvent)
    const event = {
      type: "backend_pane.changed",
      sequence: 2,
      timestamp: "2026-07-29T00:01:00.000Z",
      payload: { pane: { id: "w1:p1", issue: "PAN-1990", role: "review", harness: "claude-code", model: "opus", state: "working" } },
    }
    expect(decodeEvent(event)).toEqual(event)
    expect(decodeDomainEvent(event)).toEqual(event)
  })
})

describe("SubstrateBugFiledEvent", () => {
  it("decodes, encodes, and decodes through DomainEvent", () => {
    const event = {
      type: "substrate.bug_filed",
      sequence: 2,
      timestamp: "2026-05-25T12:30:00.000Z",
      payload: {
        issueId: "PAN-1487",
        runId: "RUN-123",
        filedBy: "agent",
        discoveredIn: "PAN-1486",
        severity: "P1",
      },
    }

    const decoded = decodeSubstrateBugFiledEvent(event)

    expect(decoded).toEqual(event)
    expect(encodeSubstrateBugFiledEvent(decoded)).toEqual(event)
    expect(decodeDomainEvent(event)).toEqual(event)
  })

  it("decodes when optional fields are missing", () => {
    const event = {
      type: "substrate.bug_filed",
      sequence: 3,
      timestamp: "2026-05-25T12:31:00.000Z",
      payload: {
        issueId: "PAN-1487",
        filedBy: "operator",
        severity: "P2",
      },
    }

    expect(decodeDomainEvent(event)).toEqual(event)
  })
})

import {
  AgentCreatedEvent,
  AgentStartedEvent,
  AgentStatusChangedEvent,
  AgentStoppedEvent,
  AgentHeartbeatDeadEvent,
} from "./events"

const decodeAgentCreatedEvent = Schema.decodeUnknownSync(AgentCreatedEvent)
const decodeAgentStartedEvent = Schema.decodeUnknownSync(AgentStartedEvent)
const decodeAgentStatusChangedEvent = Schema.decodeUnknownSync(AgentStatusChangedEvent)
const decodeAgentStoppedEvent = Schema.decodeUnknownSync(AgentStoppedEvent)
const decodeAgentHeartbeatDeadEvent = Schema.decodeUnknownSync(AgentHeartbeatDeadEvent)

function baseAgentSnapshot(overrides: Partial<typeof AgentSnapshot.Type> = {}): typeof AgentSnapshot.Type {
  return {
    id: "agent-pan-1908",
    issueId: "PAN-1908",
    status: "unknown",
    ...overrides,
  } as typeof AgentSnapshot.Type
}

describe("Agent lifecycle events", () => {
  describe("agent.created", () => {
    it("decodes a full agent snapshot through DomainEvent", () => {
      const event = {
        type: "agent.created" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          issueId: "PAN-1908",
          agent: baseAgentSnapshot({ status: "starting" }),
        },
      }

      expect(decodeAgentCreatedEvent(event)).toEqual(event)
      expect(decodeDomainEvent(event)).toEqual(event)
    })
  })

  describe("agent.started", () => {
    it("applies idempotently", () => {
      const agent = baseAgentSnapshot({ status: "running" })
      const event = {
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          issueId: "PAN-1908",
          agent,
        },
      }

      const decoded = decodeDomainEvent(event)
      const first = applyEvent(INITIAL_READ_MODEL_STATE, decoded)
      const second = applyEvent(first, decoded)

      expect(second.agentsById["agent-pan-1908"]).toEqual(agent)
      expect(second.agentsById["agent-pan-1908"]).toEqual(first.agentsById["agent-pan-1908"])
    })
  })

  describe("agent.status_changed", () => {
    it("decodes a partial payload and merges only present fields", () => {
      const event = {
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          status: "running",
          hasLiveTmuxSession: true,
          pausedReason: null,
          costSoFar: 1.23,
        },
      }

      expect(decodeAgentStatusChangedEvent(event)).toEqual(event)
      expect(decodeDomainEvent(event)).toEqual(event)
    })

    it("preserves absent columns when applying a partial event", () => {
      const agent = baseAgentSnapshot({
        status: "unknown",
        model: "claude-sonnet-4",
        workspace: "/tmp/ws",
        hasLiveTmuxSession: false,
        pausedReason: "paused-by-operator",
      })
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908", agent },
      }))

      const changed = applyEvent(started, decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          status: "running",
          hasLiveTmuxSession: true,
        },
      }))

      expect(changed.agentsById["agent-pan-1908"].status).toBe("running")
      expect(changed.agentsById["agent-pan-1908"].hasLiveTmuxSession).toBe(true)
      expect(changed.agentsById["agent-pan-1908"].model).toBe("claude-sonnet-4")
      expect(changed.agentsById["agent-pan-1908"].workspace).toBe("/tmp/ws")
      expect(changed.agentsById["agent-pan-1908"].pausedReason).toBe("paused-by-operator")
    })

    it("mirrors the deprecated hasLiveTmuxSession into hasLivePane (#4105)", () => {
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          issueId: "PAN-1908",
          agent: baseAgentSnapshot({ status: "running", hasLiveTmuxSession: true }),
        },
      }))
      expect(started.agentsById["agent-pan-1908"]).toMatchObject({ hasLivePane: true, hasLiveTmuxSession: true })

      const changed = applyEvent(started, decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: { agentId: "agent-pan-1908", status: "stopped", hasLiveTmuxSession: false },
      }))
      expect(changed.agentsById["agent-pan-1908"]).toMatchObject({ hasLivePane: false, hasLiveTmuxSession: false })
    })

    it("mirrors hasLivePane into the deprecated hasLiveTmuxSession and keeps pending input on a live pane (#4105)", () => {
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          issueId: "PAN-1908",
          agent: baseAgentSnapshot({ status: "running", hasPendingQuestion: true }),
        },
      }))
      const changed = applyEvent(started, decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: { agentId: "agent-pan-1908", status: "stopped", hasLivePane: true },
      }))
      expect(changed.agentsById["agent-pan-1908"]).toMatchObject({
        hasLivePane: true,
        hasLiveTmuxSession: true,
        hasPendingQuestion: true,
      })
    })

    it("merges spawn-time columns carried by a status change (phase, workType, roleRunHead)", () => {
      const agent = baseAgentSnapshot({ status: "starting" })
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908", agent },
      }))

      const changed = applyEvent(started, decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          status: "running",
          phase: "work",
          workType: "feature",
          roleRunHead: "abc123",
        },
      }))

      expect(changed.agentsById["agent-pan-1908"].status).toBe("running")
      expect(changed.agentsById["agent-pan-1908"].phase).toBe("work")
      expect(changed.agentsById["agent-pan-1908"].workType).toBe("feature")
      expect(changed.agentsById["agent-pan-1908"].roleRunHead).toBe("abc123")
    })

    it("is idempotent when replayed", () => {
      const agent = baseAgentSnapshot({ status: "running" })
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908", agent },
      }))
      const event = decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: {
          agentId: "agent-pan-1908",
          status: "stopped",
          paused: true,
          pausedReason: "operator-request",
          pausedAt: "2026-06-15T12:01:00.000Z",
        },
      })

      const first = applyEvent(started, event)
      const second = applyEvent(first, event)

      expect(second.agentsById["agent-pan-1908"]).toEqual(first.agentsById["agent-pan-1908"])
    })

    it("materializes a strike session under its issue from a role-bearing status event", () => {
      const changed = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.status_changed" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:01:00.000Z",
        payload: {
          agentId: "strike-pan-2258",
          issueId: "PAN-2258",
          status: "running",
          role: "strike",
          sessionId: "session-strike-pan-2258",
          hasLiveTmuxSession: true,
        },
      }))

      expect(changed.agentsById["strike-pan-2258"]).toMatchObject({
        id: "strike-pan-2258",
        issueId: "PAN-2258",
        status: "running",
        role: "strike",
        sessionId: "session-strike-pan-2258",
        hasLiveTmuxSession: true,
      })
      expect(changed.agentIdBySessionId["session-strike-pan-2258"]).toBe("strike-pan-2258")
    })
  })

  describe("agent.stopped", () => {
    it("retains the stopped agent in the read model", () => {
      const agent = baseAgentSnapshot({ status: "running" })
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908", agent },
      }))
      const stopped = applyEvent(started, decodeDomainEvent({
        type: "agent.stopped" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:02:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908" },
      }))

      expect(stopped.agentsById["agent-pan-1908"]).toMatchObject({
        status: "stopped",
        hasLiveTmuxSession: false,
      })
    })
  })

  describe("agent.heartbeat_dead", () => {
    it("decodes and transitions the agent to error status", () => {
      const agent = baseAgentSnapshot({ status: "running" })
      const started = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
        type: "agent.started" as const,
        sequence: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908", agent },
      }))
      const event = {
        type: "agent.heartbeat_dead" as const,
        sequence: 2,
        timestamp: "2026-06-15T12:03:00.000Z",
        payload: { agentId: "agent-pan-1908", issueId: "PAN-1908" },
      }

      expect(decodeAgentHeartbeatDeadEvent(event)).toEqual(event)
      const next = applyEvent(started, decodeDomainEvent(event))
      expect(next.agentsById["agent-pan-1908"].status).toBe("error")
    })
  })
})

describe("activity.entry", () => {
  it("replaces an earlier state transition with the latest state for the same activity", () => {
    const accepted = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
      type: "activity.entry" as const,
      sequence: 1,
      timestamp: "2026-07-25T00:00:00.000Z",
      payload: {
        id: "activity-1525",
        audience: "feed",
        source: "work-agent",
        level: "info",
        status: "accepted",
        command: "/pan start PAN-1525",
        message: "Accepted detached command",
        issueId: "PAN-1525",
      },
    }))
    const failed = applyEvent(accepted, decodeDomainEvent({
      type: "activity.entry" as const,
      sequence: 2,
      timestamp: "2026-07-25T00:00:01.000Z",
      payload: {
        id: "activity-1525",
        audience: "feed",
        source: "work-agent",
        level: "error",
        status: "failed",
        command: "/pan start PAN-1525",
        message: "Detached command failed",
        output: "Project resolution failed",
        issueId: "PAN-1525",
      },
    }))

    expect(failed.recentActivity).toEqual([expect.objectContaining({
      id: "activity-1525",
      status: "failed",
      output: "Project resolution failed",
      timestamp: "2026-07-25T00:00:01.000Z",
    })])
  })
})

describe("agent.turn_diff_completed file cap (PAN-6483)", () => {
  it("decodes totalFiles and filesTruncated and applyEvent keeps both on the summary", () => {
    const event = {
      type: "agent.turn_diff_completed" as const,
      sequence: 7,
      timestamp: "2026-12-13T00:00:00.000Z",
      payload: {
        agentId: "agent-pan-6483",
        turnId: "turn-1",
        completedAt: "2026-12-13T00:00:00.000Z",
        files: Array.from({ length: 50 }, (_, i) => ({ path: `f${i}.ts`, kind: "modified", additions: 1, deletions: 0 })),
        totalFiles: 2878,
        filesTruncated: true,
        checkpointRef: "refs/pan/turn/agent-pan-6483/turn-1",
        checkpointTurnCount: 2,
      },
    }
    const decoded = decodeDomainEvent(event)
    expect(decoded).toEqual(event)
    const state = applyEvent(INITIAL_READ_MODEL_STATE, decoded)
    const [summary] = state.turnDiffSummariesByAgentId["agent-pan-6483"] ?? []
    expect(summary?.files).toHaveLength(50)
    expect(summary?.totalFiles).toBe(2878)
    expect(summary?.filesTruncated).toBe(true)
  })

  it("leaves both fields off an uncapped summary", () => {
    const decoded = decodeDomainEvent({
      type: "agent.turn_diff_completed",
      sequence: 8,
      timestamp: "2026-12-13T00:00:00.000Z",
      payload: { agentId: "agent-pan-6483", turnId: "turn-2", completedAt: "2026-12-13T00:00:00.000Z", files: [{ path: "a.ts" }] },
    })
    const [summary] = applyEvent(INITIAL_READ_MODEL_STATE, decoded).turnDiffSummariesByAgentId["agent-pan-6483"] ?? []
    expect(summary).not.toHaveProperty("totalFiles")
    expect(summary).not.toHaveProperty("filesTruncated")
  })
})

describe("activity.entry object details (PAN-6483)", () => {
  it("decodes object details and keeps them an object", () => {
    const event = {
      type: "activity.entry" as const,
      sequence: 9,
      timestamp: "2026-12-13T00:00:00.000Z",
      payload: {
        id: "act-1",
        source: "resources",
        level: "warn",
        message: "CPU spike",
        details: { category: "resources", targetKind: "host-process", targetId: "python3" },
      },
    }
    const decoded = decodeDomainEvent(event)
    expect(decoded).toEqual(event)
    expect(typeof (decoded.payload as { details?: unknown }).details).toBe("object")
  })

  it("still decodes string details", () => {
    const event = {
      type: "activity.entry" as const,
      sequence: 10,
      timestamp: "2026-12-13T00:00:00.000Z",
      payload: { id: "act-2", source: "agent", level: "info", message: "hello", details: "plain text" },
    }
    expect(decodeDomainEvent(event)).toEqual(event)
  })
})
