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
  parseSlackThreadKey,
  readSlackEvent,
  slackThreadKey,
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

const SLACK_THREAD_TS = "1699999999.000001"
const SLACK_KEY = "C1-1700000000_000100"
const SLACK_THREAD_KEY = "C1-1699999999_000001"

/** A plain channel message in a thread (message.channels), no mention. */
function slackThreadReply(event: Record<string, unknown> = {}): Record<string, unknown> {
  return slackBody({ type: "message", channel_type: "channel", thread_ts: SLACK_THREAD_TS, text: "use the v2 API", ...event })
}

/** A block_actions click on a button in a threaded message of channel C1. */
function slackClick(action: Record<string, unknown> = { action_id: "allow", value: "tok_abc" }, top: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "block_actions",
    team: { id: "T1", domain: "acme" },
    user: { id: "U1", name: "ada" },
    channel: { id: "C1", name: "general" },
    container: { type: "message", message_ts: SLACK_TS, channel_id: "C1" },
    message: { ts: SLACK_TS, thread_ts: SLACK_THREAD_TS, text: "Allow?" },
    actions: [{ type: "button", action_ts: "1700000005.000200", ...action }],
    ...top,
  }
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
        event: { id: "msg:C1:1700000000.000100", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
        actorId: "U1",
        project: null,
        subject: { tracker: "github", ref: "acme/web#42", url: "https://github.com/acme/web/issues/42" },
        sessionId: SLACK_KEY,
        replyTo: { kind: "slack-thread", channel: "C1", threadTs: SLACK_TS },
        text: SLACK_TEXT,
      },
    })
  })

  it("decodes a Slack mention inside a thread as a start bound to the thread root (PAN-6141 D-3)", () => {
    const result = decodeDelegation(slackEnvelope(slackBody({ thread_ts: SLACK_THREAD_TS })), SLACK_INSTALL)
    expect(result.ok && result.command).toMatchObject({
      action: "start",
      text: SLACK_TEXT,
      sessionId: SLACK_THREAD_KEY,
      replyTo: { kind: "slack-thread", channel: "C1", threadTs: SLACK_THREAD_TS },
    })
  })

  it("decodes a Slack thread reply without a mention, and a DM thread reply, as steer", () => {
    const reply = decodeDelegation(slackEnvelope(slackThreadReply()), SLACK_INSTALL)
    expect(reply.ok && reply.command).toMatchObject({ action: "steer", text: "use the v2 API", sessionId: SLACK_THREAD_KEY })
    for (const channelType of ["group", "mpim"]) {
      const other = decodeDelegation(slackEnvelope(slackThreadReply({ channel_type: channelType })), SLACK_INSTALL)
      expect(other.ok && other.command.action).toBe("steer")
    }
    const dmReply = slackBody({ type: "message", channel_type: "im", channel: "D1", thread_ts: SLACK_THREAD_TS, text: "and the docs" })
    const dm = decodeDelegation(slackEnvelope(dmReply), SLACK_INSTALL)
    expect(dm.ok && dm.command).toMatchObject({
      action: "steer",
      text: "and the docs",
      sessionId: "D1-1699999999_000001",
      replyTo: { kind: "slack-thread", channel: "D1", threadTs: SLACK_THREAD_TS },
    })
  })

  it("decodes a top-level Slack DM, also one with a file, as a start", () => {
    for (const extra of [{}, { subtype: "file_share" }]) {
      const body = slackBody({ type: "message", channel_type: "im", channel: "D1", text: "fix the build", ...extra })
      const result = decodeDelegation(slackEnvelope(body), SLACK_INSTALL)
      expect(result.ok && result.command).toMatchObject({ action: "start", text: "fix the build", sessionId: "D1-1700000000_000100" })
    }
  })

  it("gives a Slack mention and its message.channels twin one delegation key (PAN-6141 D-4)", () => {
    const mention = decodeDelegation(slackEnvelope(slackBody({ thread_ts: SLACK_THREAD_TS })), SLACK_INSTALL)
    const twin = decodeDelegation(
      slackEnvelope(slackBody({ type: "message", channel_type: "channel", thread_ts: SLACK_THREAD_TS }, { event_id: "Ev2" })),
      SLACK_INSTALL,
    )
    if (!mention.ok || !twin.ok) throw new Error("both must decode")
    expect(delegationKey(mention.command)).toBe("slack:T1:msg:C1:1700000000.000100")
    expect(delegationKey(twin.command)).toBe("slack:T1:msg:C1:1700000000.000100")
  })

  it("decodes a Slack button click as an answer whose text is the button value (PAN-6141 D-6)", () => {
    const result = decodeDelegation(slackEnvelope(slackClick()), SLACK_INSTALL)
    expect(result).toEqual({
      ok: true,
      disposition: "dashboard",
      command: {
        v: 1,
        action: "answer",
        provider: "slack",
        installationId: "T1",
        event: { id: "act:C1:1700000000.000100:1700000005.000200", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
        actorId: "U1",
        project: null,
        subject: null,
        sessionId: SLACK_THREAD_KEY,
        replyTo: { kind: "slack-thread", channel: "C1", threadTs: SLACK_THREAD_TS },
        text: "tok_abc",
      },
    })
    const selected = decodeDelegation(slackEnvelope(slackClick({ selected_option: { value: "tok_sel" } })), SLACK_INSTALL)
    expect(selected.ok && selected.command).toMatchObject({ action: "answer", text: "tok_sel" })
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
    const topLevel = decodeDelegation(slackEnvelope(slackBody({ type: "message", channel_type: "channel" })), SLACK_INSTALL)
    expect(topLevel).toMatchObject({ ok: false, code: "unrecognized_event" })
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
    expect(delegationKey(slack.command)).toBe("slack:T1:msg:C1:1700000000.000100")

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
    const steer = decodeDelegation(slackEnvelope(slackThreadReply()), SLACK_INSTALL)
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
    const steer = decoded(slackEnvelope(slackThreadReply({ text: "please fix the login" })), SLACK_INSTALL)
    expect(steer.command.action).toBe("steer")
    const { ledger } = applyDelegation(EMPTY_DELEGATION_LEDGER, steer, T0)
    expect(JSON.stringify(ledger)).not.toContain("please fix")
  })
})

describe("readSlackEvent", () => {
  it("reads each source with its thread, root and event id", () => {
    expect(readSlackEvent(SLACK_GITHUB_MENTION)).toEqual({
      source: "mention",
      teamId: "T1",
      actorId: "U1",
      channel: "C1",
      threadTs: null,
      rootTs: SLACK_TS,
      eventId: "msg:C1:1700000000.000100",
      text: SLACK_TEXT,
    })
    expect(readSlackEvent(slackBody({ type: "message", channel_type: "im", channel: "D1" }))).toMatchObject({ source: "dm", threadTs: null })
    expect(readSlackEvent(slackThreadReply())).toMatchObject({ source: "thread", threadTs: SLACK_THREAD_TS, rootTs: SLACK_THREAD_TS })
    expect(readSlackEvent(slackThreadReply({ subtype: "thread_broadcast" }))).toMatchObject({ source: "thread" })
    expect(readSlackEvent(slackClick())).toMatchObject({
      source: "action",
      threadTs: SLACK_THREAD_TS,
      rootTs: SLACK_THREAD_TS,
      eventId: "act:C1:1700000000.000100:1700000005.000200",
      text: "tok_abc",
    })
    const unthreaded = slackClick(undefined, { message: { ts: SLACK_TS, text: "Allow?" } })
    expect(readSlackEvent(unthreaded)).toMatchObject({ threadTs: null, rootTs: SLACK_TS })
  })

  it("returns null for payloads that are not work for Overdeck", () => {
    for (const body of [
      null,
      "text",
      [],
      { type: "url_verification", challenge: "x" },
      // A link button has no value.
      slackClick({ action_id: "docs", url: "https://example.com" }),
      slackClick({ action_id: "allow", value: "" }),
      // An organization-wide install sends team: null.
      slackClick(undefined, { team: null }),
      slackClick(undefined, { channel: undefined }),
      slackClick(undefined, { actions: [] }),
      slackBody({ bot_id: "B1" }),
      slackBody({ subtype: "message_changed" }),
      slackBody({ subtype: "channel_join" }),
      // A top-level channel message without a mention.
      slackBody({ type: "message", channel_type: "channel" }),
      slackBody({ type: "message", channel_type: "app_home" }),
      slackBody({ type: "reaction_added" }),
      slackBody({}, { team_id: undefined }),
      slackBody({ user: undefined }),
      slackBody({ text: undefined }),
      slackBody({ channel: "c1-lower" }),
      slackBody({ ts: "1700000000" }),
      slackBody({ thread_ts: "not-a-ts" }),
      slackClick(undefined, { message: { ts: SLACK_TS, thread_ts: 12 } }),
    ]) {
      expect(readSlackEvent(body)).toBeNull()
    }
  })
})

describe("slack thread keys", () => {
  it("round-trips a channel and ts through the thread key", () => {
    expect(slackThreadKey("C1", SLACK_TS)).toBe(SLACK_KEY)
    expect(parseSlackThreadKey(SLACK_KEY)).toEqual({ channel: "C1", ts: SLACK_TS })
    const longest = slackThreadKey("C".repeat(32), `${"9".repeat(16)}.${"9".repeat(12)}`)
    expect(longest).toHaveLength(62)
    expect(parseSlackThreadKey(longest!)).toEqual({ channel: "C".repeat(32), ts: `${"9".repeat(16)}.${"9".repeat(12)}` })
  })

  it("returns null for malformed input", () => {
    expect(slackThreadKey("c1", SLACK_TS)).toBeNull()
    expect(slackThreadKey("C1-2", SLACK_TS)).toBeNull()
    expect(slackThreadKey("", SLACK_TS)).toBeNull()
    expect(slackThreadKey("C1", "1700000000")).toBeNull()
    expect(slackThreadKey("C1", "1700000000.000100.1")).toBeNull()
    for (const key of ["", "C1", "C1-1700000000.000100", "c1-1700000000_000100", "C1-1700000000_", "C1-_000100", "C1-1_2-3"]) {
      expect(parseSlackThreadKey(key)).toBeNull()
    }
  })
})
