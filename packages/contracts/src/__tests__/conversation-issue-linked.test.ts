import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import { DomainEvent } from "../events"
import { INITIAL_READ_MODEL_STATE, applyEvent } from "../event-reducers"

describe("conversation.issue-linked reducer", () => {
  it("bumps conversationsListRevision and changes nothing else", () => {
    const initial = INITIAL_READ_MODEL_STATE
    const next = applyEvent(initial, {
      type: "conversation.issue-linked",
      sequence: 1,
      timestamp: "2026-12-21T00:00:00Z",
      payload: { conversationName: "c", issueId: "PAN-1" },
    })
    expect(next.conversationsListRevision).toBe(initial.conversationsListRevision + 1)
    expect(next).toEqual({ ...initial, conversationsListRevision: initial.conversationsListRevision + 1 })
  })

  it("accepts a payload whose issueId is null through the DomainEvent schema", () => {
    const event = Schema.decodeUnknownSync(DomainEvent)({
      type: "conversation.issue-linked",
      sequence: 2,
      timestamp: "2026-12-21T00:00:00Z",
      payload: { conversationName: "c", issueId: null },
    })
    const next = applyEvent(INITIAL_READ_MODEL_STATE, event)
    expect(next.conversationsListRevision).toBe(INITIAL_READ_MODEL_STATE.conversationsListRevision + 1)
  })
})
