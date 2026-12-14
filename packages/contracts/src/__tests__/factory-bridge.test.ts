import { describe, expect, it } from "vitest"

import { INTEGRATION_BODY_MAX_BYTES, INTEGRATION_HOLD_MS } from "../connect"
import {
  capabilityOf,
  decodeDelegation,
  DELEGATION_BODY_MAX_CHARS,
  DELEGATION_DEDUPE_MS,
  DELEGATION_PROVIDERS,
  EMPTY_DELEGATION_LEDGER,
  type DelegationInstall,
} from "../factory-bridge"

const BASE_INSTALL: DelegationInstall = { provider: "linear", installationId: "org-1" }

const DELIVERY_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const ISSUE_URL = "https://linear.app/acme/issue/ENG-12/fix-login"

function linearCreatedBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    agentSession: { id: "session-1", creatorId: "user-1", issue: { identifier: "ENG-12", url: ISSUE_URL } },
    ...overrides,
  }
}

function linearPromptedBody(activity: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    agentSession: { id: "session-1", creatorId: "user-1", issue: { identifier: "ENG-12", url: ISSUE_URL } },
    agentActivity: { id: "activity-1", userId: "user-1", ...activity },
  }
}

function linearEnvelope(body: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const kind = typeof body === "object" && body !== null && "agentActivity" in body ? "prompted" : "created"
  return {
    v: 1,
    eventId: DELIVERY_ID,
    provider: "linear",
    workspaceId: "org-1",
    receivedAt: 1_700_000_000_000,
    kind,
    sessionId: "session-1",
    actorId: "user-1",
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...overrides,
  }
}

describe("factory-bridge contract", () => {
  it("shares the body limit and holds dedupe keys for twice the event hold", () => {
    expect(DELEGATION_BODY_MAX_CHARS).toBe(INTEGRATION_BODY_MAX_BYTES)
    expect(DELEGATION_DEDUPE_MS).toBe(2 * INTEGRATION_HOLD_MS)
  })

  it("lists linear and slack as delegation providers", () => {
    expect(DELEGATION_PROVIDERS).toEqual(["linear", "slack"])
  })

  it("treats capabilities as unavailable unless explicitly true", () => {
    expect(capabilityOf(BASE_INSTALL, "start")).toBe("unavailable")
    expect(capabilityOf({ ...BASE_INSTALL, capabilities: {} }, "start")).toBe("unavailable")
    expect(capabilityOf({ ...BASE_INSTALL, capabilities: { start: false } }, "start")).toBe("unavailable")
    expect(capabilityOf({ ...BASE_INSTALL, capabilities: { start: true } }, "start")).toBe("available")
    expect(capabilityOf({ ...BASE_INSTALL, capabilities: { start: true } }, "stop")).toBe("unavailable")
  })

  it("starts with an empty ledger", () => {
    expect(EMPTY_DELEGATION_LEDGER).toEqual({ seen: {}, audit: [] })
  })
})

describe("decodeDelegation", () => {
  it("decodes a Linear v1 created envelope into a start command sent to the dashboard by default", () => {
    const result = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    expect(result).toEqual({
      ok: true,
      disposition: "dashboard",
      command: {
        v: 1,
        action: "start",
        provider: "linear",
        installationId: "org-1",
        event: { id: "created:session-1", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
        actorId: "user-1",
        project: null,
        subject: { tracker: "linear", ref: "ENG-12", url: ISSUE_URL },
        sessionId: "session-1",
        replyTo: { kind: "linear-agent-session", sessionId: "session-1" },
      },
    })
  })

  it("runs a start command only when the install opts in", () => {
    const result = decodeDelegation(linearEnvelope(linearCreatedBody()), {
      ...BASE_INSTALL,
      project: "overdeck",
      capabilities: { start: true },
    })
    expect(result.ok && result.disposition).toBe("run")
    expect(result.ok && result.command.project).toBe("overdeck")
  })

  it("decodes a prompted stop signal as stop and other prompts as steer", () => {
    const stop = decodeDelegation(linearEnvelope(linearPromptedBody({ signal: "stop" })), BASE_INSTALL)
    expect(stop.ok && stop.command.action).toBe("stop")
    expect(stop.ok && stop.command.event.id).toBe("prompted:activity-1")

    const steer = decodeDelegation(
      linearEnvelope(linearPromptedBody({ content: { type: "prompt", body: "use the v2 API" } })),
      BASE_INSTALL,
    )
    expect(steer.ok && steer.command).toMatchObject({ action: "steer", text: "use the v2 API" })

    const empty = decodeDelegation(linearEnvelope(linearPromptedBody({})), BASE_INSTALL)
    expect(empty.ok && empty.command).toMatchObject({ action: "steer", text: "" })
  })

  it("rejects an unknown envelope version", () => {
    expect(decodeDelegation(linearEnvelope(linearCreatedBody(), { v: 3 }), BASE_INSTALL)).toEqual({
      ok: false,
      code: "unsupported_version",
      deliveryId: DELIVERY_ID,
    })
  })

  it("rejects a non-object frame with no delivery id", () => {
    expect(decodeDelegation("not a frame", BASE_INSTALL)).toEqual({ ok: false, code: "malformed", deliveryId: null })
  })

  it("rejects cross-install replay by envelope or body installation", () => {
    const byEnvelope = decodeDelegation(linearEnvelope(linearCreatedBody(), { workspaceId: "org-2" }), BASE_INSTALL)
    expect(byEnvelope).toMatchObject({ ok: false, code: "cross_install" })
    const byBody = decodeDelegation(linearEnvelope(linearCreatedBody({ organizationId: "org-2" })), BASE_INSTALL)
    expect(byBody).toMatchObject({ ok: false, code: "cross_install" })
  })

  it("rejects an envelope actor that is not the session creator", () => {
    const result = decodeDelegation(linearEnvelope(linearCreatedBody(), { actorId: "user-2" }), BASE_INSTALL)
    expect(result).toEqual({ ok: false, code: "spoofed_actor", deliveryId: DELIVERY_ID })
  })

  it("rejects an actor outside the machine allowlist", () => {
    const result = decodeDelegation(linearEnvelope(linearCreatedBody()), { ...BASE_INSTALL, allowedActorIds: ["user-9"] })
    expect(result).toMatchObject({ ok: false, code: "actor_not_allowed" })
  })

  it("rejects an oversized or non-JSON body as malformed", () => {
    const oversized = decodeDelegation(linearEnvelope("x".repeat(DELEGATION_BODY_MAX_CHARS + 1)), BASE_INSTALL)
    expect(oversized).toMatchObject({ ok: false, code: "malformed" })
    const notJson = decodeDelegation(linearEnvelope("{not json"), BASE_INSTALL)
    expect(notJson).toMatchObject({ ok: false, code: "malformed" })
  })

  it("rejects an envelope session that differs from the body session", () => {
    const result = decodeDelegation(linearEnvelope(linearCreatedBody(), { sessionId: "session-2" }), BASE_INSTALL)
    expect(result).toMatchObject({ ok: false, code: "malformed" })
  })

  it("rejects a body without an agent session as unrecognized", () => {
    const result = decodeDelegation(linearEnvelope({ organizationId: "org-1" }), BASE_INSTALL)
    expect(result).toMatchObject({ ok: false, code: "unrecognized_event" })
  })
})
