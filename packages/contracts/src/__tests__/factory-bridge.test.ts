import { describe, expect, it } from "vitest"

import { INTEGRATION_BODY_MAX_BYTES, INTEGRATION_HOLD_MS } from "../connect"
import {
  applyDelegation,
  capabilityOf,
  decodeDelegation,
  delegationKey,
  encodeDelegationCommand,
  parseDelegationCommand,
  type DelegationCommand,
  type DelegationDecodeResult,
  type DelegationLedger,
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

  it("lists linear, slack and rally as delegation providers", () => {
    expect(DELEGATION_PROVIDERS).toEqual(["linear", "slack", "rally"])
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

  it("carries a created session's comment and promptContext on the start command, trimmed (PAN-6149)", () => {
    const body = linearCreatedBody({
      agentSession: {
        id: "session-1",
        creatorId: "user-1",
        issue: { identifier: "ENG-12", url: ISSUE_URL },
        comment: { id: "c1", body: "  @Overdeck what blocks this?  ", userId: "user-1" },
      },
      promptContext: "<issue>…</issue>",
    })
    const result = decodeDelegation(linearEnvelope(body), BASE_INSTALL)
    expect(result.ok && result.command).toMatchObject({
      action: "start",
      text: "@Overdeck what blocks this?",
      context: "<issue>…</issue>",
    })
  })

  it("sets no text on a created start without a comment or with a blank comment (PAN-6149)", () => {
    const bare = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    if (!bare.ok) throw new Error("must decode")
    expect("text" in bare.command).toBe(false)
    expect("context" in bare.command).toBe(false)

    const blank = decodeDelegation(
      linearEnvelope(
        linearCreatedBody({
          agentSession: {
            id: "session-1",
            creatorId: "user-1",
            issue: { identifier: "ENG-12", url: ISSUE_URL },
            comment: { id: "c1", body: "   ", userId: "user-1" },
          },
          promptContext: "  ",
        }),
      ),
      BASE_INSTALL,
    )
    if (!blank.ok) throw new Error("must decode")
    expect("text" in blank.command).toBe(false)
    expect("context" in blank.command).toBe(false)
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

  it("round-trips a start command's text and context and drops a non-string text (PAN-6149)", () => {
    const linear = decodeDelegation(linearEnvelope(linearCreatedBody()), BASE_INSTALL)
    if (!linear.ok) throw new Error("must decode")
    const start: DelegationCommand = { ...linear.command, action: "start", text: "@Overdeck what blocks this?", context: "<issue>…</issue>" }
    expect(parseDelegationCommand(encodeDelegationCommand(start))).toEqual({ ok: true, command: start })

    const odd = JSON.stringify({ ...linear.command, text: 42, context: { nested: true } })
    const parsed = parseDelegationCommand(odd)
    if (!parsed.ok) throw new Error("must parse")
    expect(parsed.command.action).toBe("start")
    expect("text" in parsed.command).toBe(false)
    expect("context" in parsed.command).toBe(false)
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

describe("delegation ledger", () => {
  const T0 = 1_700_000_000_000

  function decoded(frame: unknown, install: DelegationInstall): DelegationDecodeResult & { ok: true } {
    const result = decodeDelegation(frame, install)
    if (!result.ok) throw new Error(`expected a command, got ${result.code}`)
    return result
  }

  /** Snapshot an input ledger so a later deep-equal proves the call did not mutate it. */
  function frozenCopy(ledger: DelegationLedger): DelegationLedger {
    return JSON.parse(JSON.stringify(ledger)) as DelegationLedger
  }

  it("bridge preserves state on refusal or retry", () => {
    const optedIn: DelegationInstall = { ...BASE_INSTALL, capabilities: { start: true } }
    const created = decoded(linearEnvelope(linearCreatedBody()), optedIn)

    // (a) The same accepted command twice: one run, then a duplicate with no effect.
    const first = applyDelegation(EMPTY_DELEGATION_LEDGER, created, T0)
    expect(first.effects).toEqual([{ kind: "run", command: created.command }])
    const before = frozenCopy(first.ledger)
    const second = applyDelegation(first.ledger, created, T0 + 1_000)
    expect(second.effects).toEqual([])
    expect(Object.keys(second.ledger.seen)).toEqual(["linear:org-1:created:session-1"])
    expect(second.ledger.seen["linear:org-1:created:session-1"]).toBe(T0)
    expect(second.ledger.audit.map((entry) => entry.outcome)).toEqual(["run", "duplicate"])
    // (f) Inputs are never mutated.
    expect(first.ledger).toEqual(before)
    expect(EMPTY_DELEGATION_LEDGER).toEqual({ seen: {}, audit: [] })

    // (b) A refusal changes nothing but the audit.
    const spoofed = decodeDelegation(linearEnvelope(linearCreatedBody(), { actorId: "user-2" }), optedIn)
    expect(spoofed).toMatchObject({ ok: false, code: "spoofed_actor" })
    const refused = applyDelegation(second.ledger, spoofed, T0 + 2_000)
    expect(refused.effects).toEqual([])
    expect(refused.ledger.seen).toEqual(second.ledger.seen)
    expect(refused.ledger.audit.slice(2)).toEqual([
      { at: T0 + 2_000, key: null, deliveryId: DELIVERY_ID, outcome: "rejected", code: "spoofed_actor" },
    ])

    // (c) Control without opt-in: the same command goes to the dashboard and nothing runs.
    const control = applyDelegation(EMPTY_DELEGATION_LEDGER, decoded(linearEnvelope(linearCreatedBody()), BASE_INSTALL), T0)
    expect(control.effects).toHaveLength(1)
    expect(control.effects.filter((effect) => effect.kind === "run")).toHaveLength(0)
    expect(control.effects[0]!.kind).toBe("dashboard")
    expect(control.ledger.audit.map((entry) => entry.outcome)).toEqual(["dashboard"])

    // (d) Linear and Slack commands that share one delivery id are different events.
    const slack = decoded(slackEnvelope(SLACK_GITHUB_MENTION), SLACK_INSTALL)
    expect(slack.command.event.deliveryId).toBe(created.command.event.deliveryId)
    const both = applyDelegation(first.ledger, slack, T0 + 3_000)
    expect(both.effects).toEqual([{ kind: "dashboard", command: slack.command }])

    // (e) After the dedupe window the key is pruned, so a redelivery runs again.
    const later = applyDelegation(first.ledger, created, T0 + DELEGATION_DEDUPE_MS + 1)
    expect(later.effects).toEqual([{ kind: "run", command: created.command }])
    expect(later.ledger.audit.map((entry) => entry.outcome)).toEqual(["run"])

    // (g) The same installation id and provider event id under two providers never collide.
    const linearSame: DelegationCommand = { ...created.command, installationId: "same-1", event: { ...created.command.event, id: "created:x" } }
    const slackSame: DelegationCommand = { ...slack.command, installationId: "same-1", event: { ...slack.command.event, id: "created:x" } }
    expect(delegationKey(linearSame)).not.toBe(delegationKey(slackSame))
    const g1 = applyDelegation(EMPTY_DELEGATION_LEDGER, { ok: true, command: linearSame, disposition: "run" }, T0)
    const g2 = applyDelegation(g1.ledger, { ok: true, command: slackSame, disposition: "run" }, T0)
    expect([...g1.effects, ...g2.effects]).toHaveLength(2)

    // (h) A ledger restored from JSON (a restart) still recognizes the redelivery.
    const restored = JSON.parse(JSON.stringify(first.ledger)) as DelegationLedger
    const redelivered = applyDelegation(restored, created, T0 + 5_000)
    expect(redelivered.effects).toEqual([])
    expect(redelivered.ledger.audit.at(-1)).toEqual({
      at: T0 + 5_000,
      key: "linear:org-1:created:session-1",
      deliveryId: DELIVERY_ID,
      outcome: "duplicate",
      code: null,
    })
  })

  it("keeps ids and outcomes only in the audit, never text", () => {
    const steer = decoded(slackEnvelope(slackBody({ thread_ts: "1699999999.000001" })), SLACK_INSTALL)
    const { ledger } = applyDelegation(EMPTY_DELEGATION_LEDGER, steer, T0)
    expect(JSON.stringify(ledger)).not.toContain("please fix")
  })
})

// PAN-6509: the body the machine builds from a Rally discussion post (PRD "Contract").
const RALLY_INSTALL: DelegationInstall = { provider: "rally", installationId: "12345" }
const RALLY_URL = "https://rally1.rallydev.com/#/detail/hierarchicalrequirement/123"
const RALLY_BODY = {
  workspaceId: "12345",
  post: { id: "900" },
  user: { id: "501" },
  verb: "start",
  artifact: { ref: "/hierarchicalrequirement/123", formattedId: "US100", url: RALLY_URL },
}

function rallyBody(top: Record<string, unknown> = {}, artifact: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...RALLY_BODY, ...top, artifact: { ...RALLY_BODY.artifact, ...artifact } }
}

function rallyEnvelope(body: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    eventId: DELIVERY_ID,
    provider: "rally",
    installationId: "12345",
    receivedAt: 1_700_000_000_000,
    actorId: "501",
    body: JSON.stringify(body),
    ...overrides,
  }
}

describe("Rally delegation (PAN-6509)", () => {
  it("decodes the Rally body into a start command with a rally subject and a discussion reply address", () => {
    const result = decodeDelegation(rallyEnvelope(RALLY_BODY), { ...RALLY_INSTALL, capabilities: { start: true } })
    expect(result).toEqual({
      ok: true,
      disposition: "run",
      command: {
        v: 1,
        provider: "rally",
        installationId: "12345",
        event: { id: "post:900", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
        actorId: "501",
        project: null,
        subject: { tracker: "rally", ref: "US100", url: RALLY_URL },
        sessionId: "/hierarchicalrequirement/123",
        replyTo: { kind: "rally-discussion", artifactRef: "/hierarchicalrequirement/123" },
        action: "start",
      },
    })
    if (result.ok) expect(delegationKey(result.command)).toBe("rally:12345:post:900")
  })

  it("sends a start without the start capability to the dashboard", () => {
    const result = decodeDelegation(rallyEnvelope(RALLY_BODY), RALLY_INSTALL)
    expect(result).toMatchObject({ ok: true, disposition: "dashboard", command: { action: "start" } })
  })

  it("decodes verb stop as stop and any other verb as steer with empty text", () => {
    const stop = decodeDelegation(rallyEnvelope(rallyBody({ verb: "stop" })), RALLY_INSTALL)
    expect(stop).toMatchObject({ ok: true, command: { action: "stop" } })
    const other = decodeDelegation(rallyEnvelope(rallyBody({ verb: "status" })), RALLY_INSTALL)
    expect(other).toMatchObject({ ok: true, command: { action: "steer", text: "" } })
    const none = decodeDelegation(rallyEnvelope(rallyBody({ verb: "" })), RALLY_INSTALL)
    expect(none).toMatchObject({ ok: true, command: { action: "steer", text: "" } })
  })

  it("rejects a dashed id, a non-digit user id and a malformed artifact ref as unrecognized_event", () => {
    const dashed = decodeDelegation(rallyEnvelope(rallyBody({}, { formattedId: "US-100" })), RALLY_INSTALL)
    expect(dashed).toEqual({ ok: false, code: "unrecognized_event", deliveryId: DELIVERY_ID })
    const user = decodeDelegation(rallyEnvelope(rallyBody({ user: { id: "bob" } }), { actorId: "bob" }), RALLY_INSTALL)
    expect(user).toEqual({ ok: false, code: "unrecognized_event", deliveryId: DELIVERY_ID })
    const post = decodeDelegation(rallyEnvelope(rallyBody({ post: { id: "p900" } })), RALLY_INSTALL)
    expect(post).toEqual({ ok: false, code: "unrecognized_event", deliveryId: DELIVERY_ID })
    for (const ref of ["hierarchicalrequirement/123", "/hierarchicalrequirement/abc", "https://rally1.rallydev.com/slm/webservice/v2.0/defect/1", "/defect/1/extra"]) {
      const bad = decodeDelegation(rallyEnvelope(rallyBody({}, { ref })), RALLY_INSTALL)
      expect(bad).toEqual({ ok: false, code: "unrecognized_event", deliveryId: DELIVERY_ID })
    }
    const missingVerb = decodeDelegation(rallyEnvelope({ ...RALLY_BODY, verb: undefined }), RALLY_INSTALL)
    expect(missingVerb).toEqual({ ok: false, code: "unrecognized_event", deliveryId: DELIVERY_ID })
  })

  it("rejects another workspace as cross_install, in the envelope or in the body", () => {
    const envelope = decodeDelegation(rallyEnvelope(rallyBody({ workspaceId: "999" }), { installationId: "999" }), RALLY_INSTALL)
    expect(envelope).toEqual({ ok: false, code: "cross_install", deliveryId: DELIVERY_ID })
    const body = decodeDelegation(rallyEnvelope(rallyBody({ workspaceId: "999" })), RALLY_INSTALL)
    expect(body).toEqual({ ok: false, code: "cross_install", deliveryId: DELIVERY_ID })
    const provider = decodeDelegation(rallyEnvelope(RALLY_BODY), { provider: "slack", installationId: "12345" })
    expect(provider).toEqual({ ok: false, code: "cross_install", deliveryId: DELIVERY_ID })
  })

  it("rejects an envelope actor that is not the post's author as spoofed_actor", () => {
    const result = decodeDelegation(rallyEnvelope(RALLY_BODY, { actorId: "502" }), RALLY_INSTALL)
    expect(result).toEqual({ ok: false, code: "spoofed_actor", deliveryId: DELIVERY_ID })
  })

  it("round-trips a Rally command through the codec unchanged", () => {
    const result = decodeDelegation(rallyEnvelope(RALLY_BODY), RALLY_INSTALL)
    if (!result.ok) throw new Error("expected a command")
    expect(parseDelegationCommand(encodeDelegationCommand(result.command))).toEqual({ ok: true, command: result.command })
    const stop = decodeDelegation(rallyEnvelope(rallyBody({ verb: "stop" })), RALLY_INSTALL)
    if (!stop.ok) throw new Error("expected a command")
    expect(parseDelegationCommand(encodeDelegationCommand(stop.command))).toEqual({ ok: true, command: stop.command })
  })

  it("rejects a persisted rally-discussion address without an artifact ref", () => {
    const result = decodeDelegation(rallyEnvelope(RALLY_BODY), RALLY_INSTALL)
    if (!result.ok) throw new Error("expected a command")
    const broken = { ...result.command, replyTo: { kind: "rally-discussion", artifactRef: "" } }
    expect(parseDelegationCommand(JSON.stringify(broken))).toEqual({ ok: false, code: "malformed" })
  })
})
