import { describe, expect, it } from "vitest"

import { INTEGRATION_BODY_MAX_BYTES, INTEGRATION_HOLD_MS } from "../connect"
import {
  capabilityOf,
  decodeDelegation,
  delegationKey,
  encodeDelegationCommand,
  parseDelegationCommand,
  type DelegationCommand,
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

const SLACK_INSTALL: DelegationInstall = { provider: "slack", installationId: "T1" }
const SLACK_TS = "1700000000.000100"
const SLACK_TEXT = "<@UAPP> please fix <https://github.com/acme/web/issues/42|acme/web#42>"

/** An app_mention in channel C1 by U1 in team T1, linking a GitHub issue, outside a thread. */
const SLACK_GITHUB_MENTION = {
  type: "event_callback",
  team_id: "T1",
  api_app_id: "A1",
  event_id: "Ev1",
  event_time: 1_700_000_000,
  event: { type: "app_mention", user: "U1", channel: "C1", ts: SLACK_TS, text: SLACK_TEXT },
} as const

function slackBody(event: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...SLACK_GITHUB_MENTION, ...top, event: { ...SLACK_GITHUB_MENTION.event, ...event } }
}

function slackEnvelope(body: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    eventId: DELIVERY_ID,
    provider: "slack",
    installationId: "T1",
    receivedAt: 1_700_000_000_000,
    actorId: "U1",
    body: JSON.stringify(body),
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

  it("decodes a Slack v2 mention linking a GitHub issue into a start command", () => {
    const result = decodeDelegation(slackEnvelope(SLACK_GITHUB_MENTION), SLACK_INSTALL)
    expect(result).toEqual({
      ok: true,
      disposition: "dashboard",
      command: {
        v: 1,
        action: "start",
        provider: "slack",
        installationId: "T1",
        event: { id: "Ev1", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
        actorId: "U1",
        project: null,
        subject: { tracker: "github", ref: "acme/web#42", url: "https://github.com/acme/web/issues/42" },
        sessionId: SLACK_TS,
        replyTo: { kind: "slack-thread", channel: "C1", threadTs: SLACK_TS },
      },
    })
  })

  it("decodes a Slack mention inside a thread as steer with the message text", () => {
    const result = decodeDelegation(slackEnvelope(slackBody({ thread_ts: "1699999999.000001" })), SLACK_INSTALL)
    expect(result.ok && result.command).toMatchObject({
      action: "steer",
      text: SLACK_TEXT,
      sessionId: "1699999999.000001",
      replyTo: { kind: "slack-thread", channel: "C1", threadTs: "1699999999.000001" },
    })
  })

  it("decodes a Slack direct message and reads a Linear issue link", () => {
    const body = slackBody({ type: "message", channel_type: "im", text: "<https://linear.app/acme/issue/ENG-7>" })
    const result = decodeDelegation(slackEnvelope(body), SLACK_INSTALL)
    expect(result.ok && result.command.subject).toEqual({
      tracker: "linear",
      ref: "ENG-7",
      url: "https://linear.app/acme/issue/ENG-7",
    })
  })

  it("rejects a Slack event whose user is not the envelope actor", () => {
    const result = decodeDelegation(slackEnvelope(slackBody({ user: "U9" })), SLACK_INSTALL)
    expect(result).toEqual({ ok: false, code: "spoofed_actor", deliveryId: DELIVERY_ID })
  })

  it("rejects a Slack body from another team", () => {
    const result = decodeDelegation(slackEnvelope(slackBody({}, { team_id: "T2" })), SLACK_INSTALL)
    expect(result).toMatchObject({ ok: false, code: "cross_install" })
  })

  it("rejects Slack events that are not mentions and bot messages as unrecognized", () => {
    const reaction = decodeDelegation(slackEnvelope(slackBody({ type: "reaction_added" })), SLACK_INSTALL)
    expect(reaction).toMatchObject({ ok: false, code: "unrecognized_event" })
    const bot = decodeDelegation(slackEnvelope(slackBody({ bot_id: "B1" })), SLACK_INSTALL)
    expect(bot).toMatchObject({ ok: false, code: "unrecognized_event" })
    const edit = decodeDelegation(slackEnvelope(slackBody({ subtype: "message_changed" })), SLACK_INSTALL)
    expect(edit).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("rejects a v2 envelope naming an unknown provider", () => {
    const result = decodeDelegation(slackEnvelope(SLACK_GITHUB_MENTION, { provider: "not-a-provider" }), SLACK_INSTALL)
    expect(result).toEqual({ ok: false, code: "unknown_provider", deliveryId: DELIVERY_ID })
  })

  it("rejects a Slack actor outside the machine allowlist", () => {
    const result = decodeDelegation(slackEnvelope(SLACK_GITHUB_MENTION), { ...SLACK_INSTALL, allowedActorIds: ["U2"] })
    expect(result).toMatchObject({ ok: false, code: "actor_not_allowed" })
  })

  it("decodes a Linear body sent in envelope v2", () => {
    const created = decodeDelegation(
      { ...slackEnvelope(linearCreatedBody()), provider: "linear", installationId: "org-1", actorId: "user-1" },
      BASE_INSTALL,
    )
    expect(created.ok && created.command.action).toBe("start")
    const prompted = decodeDelegation(
      { ...slackEnvelope(linearPromptedBody({ signal: "stop" })), provider: "linear", installationId: "org-1", actorId: "user-1" },
      BASE_INSTALL,
    )
    expect(prompted.ok && prompted.command.action).toBe("stop")
  })
})

describe("delegation command codec", () => {
  it("bridge applies the configured behavior", () => {
    const linear = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    const slack = decodeDelegation(slackEnvelope(SLACK_GITHUB_MENTION), SLACK_INSTALL)
    if (!linear.ok || !slack.ok) throw new Error("both envelopes must decode")
    expect(linear.command.event.deliveryId).toBe(slack.command.event.deliveryId)

    expect(delegationKey(linear.command)).toBe("linear:org-1:created:session-1")
    expect(delegationKey(slack.command)).toBe("slack:T1:Ev1")

    for (const command of [linear.command, slack.command]) {
      const restored = parseDelegationCommand(encodeDelegationCommand(command))
      expect(restored).toEqual({ ok: true, command })
    }

    const newer = JSON.stringify({ ...linear.command, v: 2 })
    expect(parseDelegationCommand(newer)).toEqual({ ok: false, code: "unsupported_version" })

    const progress: DelegationCommand = {
      ...linear.command,
      action: "progress",
      state: "pull-request",
      text: "Opened a pull request",
      url: "https://github.com/acme/web/pull/43",
    }
    expect(parseDelegationCommand(encodeDelegationCommand(progress))).toEqual({ ok: true, command: progress })
  })

  it("round-trips steer and answer commands with their text", () => {
    const steer = decodeDelegation(slackEnvelope(slackBody({ thread_ts: "1699999999.000001" })), SLACK_INSTALL)
    if (!steer.ok) throw new Error("steer must decode")
    expect(parseDelegationCommand(encodeDelegationCommand(steer.command))).toEqual({ ok: true, command: steer.command })
    const answer: DelegationCommand = { ...steer.command, action: "answer", text: "yes, ship it" }
    expect(parseDelegationCommand(encodeDelegationCommand(answer))).toEqual({ ok: true, command: answer })
  })

  it("rejects invalid persisted commands as malformed", () => {
    const linear = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    if (!linear.ok) throw new Error("must decode")
    const valid = JSON.parse(encodeDelegationCommand(linear.command)) as Record<string, unknown>
    for (const broken of [
      "{not json",
      "[]",
      JSON.stringify({ ...valid, provider: "not-a-provider" }),
      JSON.stringify({ ...valid, action: "launch" }),
      JSON.stringify({ ...valid, action: "steer" }),
      JSON.stringify({ ...valid, replyTo: { kind: "email" } }),
      JSON.stringify({ ...valid, subject: { tracker: "trello", ref: "x", url: null } }),
      JSON.stringify({ ...valid, event: { id: "created:session-1", deliveryId: DELIVERY_ID, receivedAt: -1 } }),
      JSON.stringify({ ...valid, action: "progress", state: "sleeping", text: "", url: null }),
    ]) {
      expect(parseDelegationCommand(broken)).toEqual({ ok: false, code: "malformed" })
    }
  })

  it("drops unknown fields when reading a command back", () => {
    const linear = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    if (!linear.ok) throw new Error("must decode")
    const withExtra = JSON.stringify({ ...linear.command, token: "secret" })
    expect(parseDelegationCommand(withExtra)).toEqual({ ok: true, command: linear.command })
  })
})
