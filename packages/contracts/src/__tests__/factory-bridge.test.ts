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
  githubOwnWords,
} from "../factory-bridge"
import { googleChatForwardBody } from "../google-chat"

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

  it("lists linear, slack, github, rally, jira and google-chat as delegation providers", () => {
    expect(DELEGATION_PROVIDERS).toEqual(["linear", "slack", "github", "rally", "jira", "google-chat"])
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

  it("names the comment of a session (PAN-7937)", () => {
    const idsOf = (body: ReturnType<typeof linearCreatedBody>) => {
      const result = decodeDelegation(linearEnvelope(body), BASE_INSTALL)
      if (!result.ok) throw new Error("must decode")
      expect(parseDelegationCommand(encodeDelegationCommand(result.command))).toEqual({ ok: true, command: result.command })
      return result.command.commentIds
    }
    const created = (session: Record<string, unknown>) =>
      linearCreatedBody({ agentSession: { id: "session-1", creatorId: "user-1", issue: { identifier: "ENG-12", url: ISSUE_URL }, ...session } })
    const comment = { id: "c1", body: "@Overdeck fix it", userId: "user-1" }

    expect(idsOf(created({ comment }))).toEqual(["c1"])
    expect(idsOf(created({ comment, sourceCommentId: "c2" }))).toEqual(["c1", "c2"])
    expect(idsOf(created({ comment, sourceCommentId: "c1" }))).toEqual(["c1"])
    // The thread starts with a comment of somebody else.
    expect(idsOf(created({ comment: { ...comment, userId: "user-2" }, sourceCommentId: "c2" }))).toEqual(["c2"])
    expect(idsOf(created({ comment: { body: "@Overdeck fix it" }, sourceCommentId: null }))).toBeUndefined()

    expect(idsOf(linearPromptedBody({ content: { type: "prompt", body: "go on" }, sourceCommentId: "c3" }))).toEqual(["c3"])
    expect(idsOf(linearPromptedBody({ content: { type: "prompt", body: "go on" } }))).toBeUndefined()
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

  it("prompted select pick decodes as the observed Linear payload", () => {
    // PAN-6150 IC-3, observed live 2026-12-14: picking a `select` option sends an ordinary prompt
    // whose content.body is the option's value (not its label), with no signal or signalMetadata.
    // Elicitation options [{ value: "llc", label: "Linear live check (llc)" }]; the pick arrived as:
    const pick = decodeDelegation(
      linearEnvelope(
        linearPromptedBody({ signal: null, signalMetadata: null, content: { type: "prompt", body: "llc" } }),
      ),
      BASE_INSTALL,
    )
    expect(pick.ok && pick.command).toMatchObject({ action: "steer", text: "llc" })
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

  it("carries the message that a mention or a reply shares, and no attachment of another app (PAN-8023)", () => {
    const decode = (event: Record<string, unknown>, reply = false) => {
      const result = decodeDelegation(slackEnvelope(reply ? slackThreadReply(event) : slackBody(event)), SLACK_INSTALL)
      if (!result.ok) throw new Error(result.code)
      return result.command
    }
    const shared = { text: "When does the export run?", author_name: "Mia" }
    expect(decode({ attachments: [{ is_share: true, ...shared }] })).toMatchObject({ action: "start", quote: { text: shared.text, writer: "Mia" } })
    expect(decode({ attachments: [{ is_msg_unfurl: true, ...shared }] }, true)).toMatchObject({ action: "steer", quote: { text: shared.text, writer: "Mia" } })
    expect(decode({ attachments: [{ is_share: true, author_name: "Mia" }] })).toMatchObject({ quote: { text: null, writer: "Mia" } })
    expect(decode({ attachments: [shared] })).not.toHaveProperty("quote")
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

describe("files of a message (PAN-7880)", () => {
  const commandOf = (envelope: unknown): DelegationCommand => {
    const result = decodeDelegation(envelope, SLACK_INSTALL)
    if (!result.ok) throw new Error(result.code)
    return result.command
  }

  it("a Slack message carries their number and a ref of each, and never an address (PAN-7891)", () => {
    const files = [
      { id: "F1", name: "header.png", mimetype: "image/png", size: 7, mode: "hosted", url_private: "https://files.slack.com/header.png" },
      // Slack Connect: the file is known by its id alone.
      { id: "F2", file_access: "check_file_info" },
      { id: "F3", name: "plan", mimetype: "application/vnd.google-apps.document", mode: "external", is_external: true },
      null,
    ]
    const start = commandOf(slackEnvelope(slackBody({ files })))
    expect(start).toMatchObject({ action: "start", files: 4 })
    expect(start.fileRefs).toEqual([
      { name: "header.png", type: "image/png", size: 7, ref: "F1" },
      { name: null, type: null, size: null, ref: "F2" },
      { name: "plan", type: "application/vnd.google-apps.document", size: null, ref: null, why: "external" },
    ])
    expect(JSON.stringify(start)).not.toContain("files.slack.com")
    const many = commandOf(slackEnvelope(slackBody({ files: Array.from({ length: 12 }, (_, index) => ({ id: `F${index}` })) })))
    expect([many.files, many.fileRefs?.length]).toEqual([12, 10])
    for (const none of [undefined, null, "x", []]) {
      expect(commandOf(slackEnvelope(slackBody({ files: none })))).not.toHaveProperty("files")
    }
    expect(commandOf(slackEnvelope(slackThreadReply({ files })))).toMatchObject({ action: "steer", files: 4, fileRefs: [{ ref: "F1" }, { ref: "F2" }, { ref: null }] })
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

const GITHUB_INSTALL: DelegationInstall = {
  provider: "github",
  installationId: "9001",
  capabilities: { start: true, stop: true, steer: true },
  github: { mention: "overdeck-agent", assignee: "acme-overdeck" },
}
const GITHUB_ISSUE_URL = "https://github.com/acme/web/issues/42"
const ALICE = { id: 501, login: "alice", type: "User" }

function githubBody(action: string, top: Record<string, unknown> = {}, issue: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action,
    installation: { id: 9001 },
    repository: { full_name: "Acme/web" },
    sender: ALICE,
    issue: {
      id: 7001,
      number: 42,
      html_url: GITHUB_ISSUE_URL,
      updated_at: "2026-12-15T10:00:00Z",
      user: ALICE,
      body: "The store loses data.",
      ...issue,
    },
    ...top,
  }
}

function githubComment(text: string, comment: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
  return githubBody("created", { comment: { id: 8001, user: ALICE, body: text, ...comment }, ...top })
}

function decodeGithub(body: unknown, install: DelegationInstall = GITHUB_INSTALL): DelegationDecodeResult {
  return decodeDelegation(
    { v: 2, eventId: DELIVERY_ID, provider: "github", installationId: "9001", receivedAt: 1_700_000_000_000, actorId: "501", body: JSON.stringify(body) },
    install,
  )
}

describe("github delegations (PAN-6507)", () => {
  const GITHUB_COMMAND = {
    v: 1,
    provider: "github",
    installationId: "9001",
    actorId: "501",
    project: null,
    subject: { tracker: "github", ref: "Acme/web#42", url: GITHUB_ISSUE_URL },
    sessionId: "acme/web#42",
    replyTo: { kind: "github-issue", repository: "Acme/web", number: 42 },
  }
  const event = (id: string) => ({ id, deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 })

  it("decodes a comment that mentions the App into a start with the text around the mention", () => {
    expect(decodeGithub(githubComment("@overdeck-agent please do this"))).toEqual({
      ok: true,
      disposition: "run",
      command: { ...GITHUB_COMMAND, action: "start", event: event("comment:8001"), text: "please do this" },
    })
  })

  it("decodes a new issue that mentions the App into a start with its text", () => {
    expect(decodeGithub(githubBody("opened", {}, { body: "Fix the store.\r\n\r\n@Overdeck-Agent[bot] go" }))).toEqual({
      ok: true,
      disposition: "run",
      command: { ...GITHUB_COMMAND, action: "start", event: event("opened:7001"), text: "Fix the store.\n\n go" },
    })
    expect(decodeGithub(githubBody("opened"))).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("decodes an assignment to the configured login, case ignored, into a start without text", () => {
    expect(decodeGithub(githubBody("assigned", { assignee: { login: "Acme-Overdeck" } }))).toEqual({
      ok: true,
      disposition: "run",
      command: { ...GITHUB_COMMAND, action: "start", event: event("assigned:7001:2026-12-15T10:00:00Z") },
    })
  })

  it("ignores an assignment to another login, or when no login is configured", () => {
    const other = githubBody("assigned", { assignee: { login: "bob" } })
    expect(decodeGithub(other)).toMatchObject({ ok: false, code: "unrecognized_event" })
    const configured = githubBody("assigned", { assignee: { login: "acme-overdeck" } })
    const install = { ...GITHUB_INSTALL, github: { mention: "overdeck-agent", assignee: null } }
    expect(decodeGithub(configured, install)).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("sets no text when the comment is only the mention", () => {
    const result = decodeGithub(githubComment("@overdeck-agent"))
    if (!result.ok) throw new Error("must decode")
    expect(result.command.action).toBe("start")
    expect("text" in result.command).toBe(false)
  })

  it.each([
    "@overdeck-agent-2 go",
    "@overdeck-agents go",
    "x@overdeck-agent go",
    "acme/@overdeck-agent go",
    "`@overdeck-agent` go",
    "`` a ` @overdeck-agent `` go",
    "`spans\n@overdeck-agent lines` go",
    "> @overdeck-agent go",
    "- > @overdeck-agent go",
    "> quoted\n@overdeck-agent lazy line",
    "```\n@overdeck-agent go",
    "```\n@overdeck-agent go\n```",
    "~~~\n```\n@overdeck-agent go\n~~~",
    "````\n```\n@overdeck-agent go\n````",
    "> quoted\n```\ncode\n\n@overdeck-agent go\n```",
    "<!-- @overdeck-agent go -->",
    "<!--\n```\n-->\n```\n@overdeck-agent go\n```",
    "see <!-- note\n\n@overdeck-agent go",
    "please do this",
  ])("does not read a mention in %j", (text) => {
    expect(decodeGithub(githubComment(text))).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it.each([
    ["> quoted\n\n@overdeck-agent use this", "use this"],
    ["```\ncode\n```\n@overdeck-agent use this", "```\ncode\n```\n\n use this"],
    ["@overdeck-agent rename `a` to `b`", "rename `a` to `b`"],
    ["@overdeck-agent run\n~~~\n> x\n~~~\n> quoted\n\nthen stop", "run\n\n~~~\n> x\n~~~\n\nthen stop"],
    ["<!-- note -->\n@overdeck-agent use this", "use this"],
    ["an odd ` tick, @overdeck-agent use this", "an odd ` tick,  use this"],
    ["(@overdeck-agent) use this", "() use this"],
  ])("reads the mention outside quotes and code, and keeps the code, in %j", (text, expected) => {
    expect(decodeGithub(githubComment(text))).toMatchObject({ ok: true, command: { action: "start", text: expected } })
  })

  it("stops only on the exact word", () => {
    for (const text of ["@overdeck-agent stop", "@overdeck-agent Stop.", "STOP! @overdeck-agent", "@overdeck-agent\r\nstop\r\n\r\n> quoted"]) {
      expect(decodeGithub(githubComment(text))).toMatchObject({ ok: true, command: { action: "stop", event: { id: "comment:8001" } } })
    }
    expect(decodeGithub(githubComment("@overdeck-agent stop using Redis"))).toMatchObject({
      ok: true,
      command: { action: "start", text: "stop using Redis" },
    })
    expect(decodeGithub(githubComment("@overdeck-agent stop `npm run dev`"))).toMatchObject({
      ok: true,
      command: { action: "start", text: "stop `npm run dev`" },
    })
  })

  it("ignores edits, pull request comments, bots and Overdeck's own comments", () => {
    const text = "@overdeck-agent go"
    for (const body of [
      githubComment(text, {}, { action: "edited" }),
      githubBody("edited", {}, { body: text }),
      { ...githubComment(text), issue: { ...(githubBody("created")["issue"] as object), pull_request: { url: "x" } } },
      githubComment(text, {}, { sender: { ...ALICE, type: "Bot" } }),
      githubComment(`<!-- overdeck:status:1 -->\n\n${text}`),
      githubComment(`🤖 **Agent completed work:** done\n\n${text}`),
    ]) {
      expect(decodeGithub(body)).toMatchObject({ ok: false, code: "unrecognized_event" })
    }
  })

  it("rejects a body with missing ids, and any body when the install names no App", () => {
    for (const body of [
      githubComment("@overdeck-agent go", { id: undefined }),
      githubComment("@overdeck-agent go", { user: {} }),
      githubComment("@overdeck-agent go", {}, { installation: undefined }),
      githubBody("opened", {}, { body: "@overdeck-agent go", number: "42" }),
    ]) {
      expect(decodeGithub(body)).toMatchObject({ ok: false, code: "unrecognized_event" })
    }
    const { github: _github, ...install } = GITHUB_INSTALL
    expect(decodeGithub(githubComment("@overdeck-agent go"), install)).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("rejects a sender that did not write the comment, and another installation", () => {
    const spoofed = githubComment("@overdeck-agent go", { user: { ...ALICE, id: 502 } })
    expect(decodeGithub(spoofed)).toMatchObject({ ok: false, code: "spoofed_actor" })
    const elsewhere = githubComment("@overdeck-agent go", {}, { installation: { id: 9002 } })
    expect(decodeGithub(elsewhere)).toMatchObject({ ok: false, code: "cross_install" })
  })

  it("round-trips a GitHub command and rejects a reply address without a positive issue number", () => {
    const result = decodeGithub(githubComment("@overdeck-agent please do this"))
    if (!result.ok) throw new Error("must decode")
    expect(delegationKey(result.command)).toBe("github:9001:comment:8001")
    expect(parseDelegationCommand(encodeDelegationCommand(result.command))).toEqual({ ok: true, command: result.command })
    for (const number of [0, -1, 1.5, "42", undefined]) {
      const broken = JSON.stringify({ ...result.command, replyTo: { kind: "github-issue", repository: "acme/web", number } })
      expect(parseDelegationCommand(broken)).toEqual({ ok: false, code: "malformed" })
    }
  })

  it("keeps own words in order and reads a body of the maximum size in linear time", () => {
    expect(githubOwnWords("one `code` two\n\n> quote\nlazy\n\nthree")).toBe("one   two\n\nthree")
    // A quadratic scan of any of these bodies takes far longer than the default test timeout.
    for (const unit of ["`", "` `` ", "<!-- ", "> ", "- ", "\\`", " ", "```\n"]) {
      const body = unit.repeat(Math.floor(DELEGATION_BODY_MAX_CHARS / unit.length))
      expect(githubOwnWords(body).length).toBeLessThanOrEqual(body.length)
    }
    const almostFence = `${"`".repeat(DELEGATION_BODY_MAX_CHARS - 2)}x\``
    expect(githubOwnWords(almostFence)).toBe(almostFence)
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

describe("jira delegations (PAN-6508)", () => {
  const JIRA_INSTALL: DelegationInstall = { provider: "jira", installationId: "https://acme.atlassian.net", capabilities: { start: true } }
  const JIRA_START: DelegationCommand = {
    v: 1,
    provider: "jira",
    installationId: "https://acme.atlassian.net",
    action: "start",
    event: { id: "label:10042", deliveryId: DELIVERY_ID, receivedAt: 1_700_000_000_000 },
    actorId: "5b10ac8d82e05b22cc7d4ef5",
    project: "web",
    subject: { tracker: "jira", ref: "WEB-12", url: "https://acme.atlassian.net/browse/WEB-12" },
    sessionId: "https://acme.atlassian.net|WEB-12",
    replyTo: { kind: "jira-issue", site: "https://acme.atlassian.net", issueKey: "WEB-12" },
  }

  it("round-trips a Jira start command with a jira-issue reply address", () => {
    expect(parseDelegationCommand(encodeDelegationCommand(JIRA_START))).toEqual({ ok: true, command: JIRA_START })
  })

  it("never decodes a jira envelope: the Jira intake builds its commands itself", () => {
    const envelope = {
      v: 2,
      eventId: DELIVERY_ID,
      provider: "jira",
      installationId: "https://acme.atlassian.net",
      receivedAt: 1_700_000_000_000,
      actorId: "5b10ac8d82e05b22cc7d4ef5",
      body: JSON.stringify({ event: "label", issue: "WEB-12" }),
    }
    expect(decodeDelegation(envelope, JIRA_INSTALL)).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("rejects a jira-issue reply address with an empty site or issue key", () => {
    for (const replyTo of [
      { kind: "jira-issue", site: "", issueKey: "WEB-12" },
      { kind: "jira-issue", site: "https://acme.atlassian.net", issueKey: "" },
      { kind: "jira-issue", issueKey: "WEB-12" },
      { kind: "jira-issue", site: "https://acme.atlassian.net" },
    ]) {
      expect(parseDelegationCommand(JSON.stringify({ ...JIRA_START, replyTo }))).toEqual({ ok: false, code: "malformed" })
    }
  })
})

describe("google chat delegations (PAN-7672)", () => {
  const PERSON = "1234567890"
  const INSTALL: DelegationInstall = { provider: "google-chat", installationId: "42", capabilities: { start: true, stop: true, steer: true, answer: true } }
  const user = { name: `users/${PERSON}`, displayName: "Ada", type: "HUMAN" }

  function message(overrides: Record<string, unknown> = {}, spaceType = "SPACE"): Record<string, unknown> {
    return {
      chat: {
        user,
        messagePayload: {
          space: { name: "spaces/S-1", spaceType },
          message: { name: "spaces/S-1/messages/m1.m1", sender: user, argumentText: "fix the login", thread: { name: "spaces/S-1/threads/t_1" }, ...overrides },
        },
      },
    }
  }
  function click(overdeckInstall = "42", overdeckValue = "tok_abc", spaceType = "SPACE"): Record<string, unknown> {
    return {
      commonEventObject: { parameters: { overdeckValue, overdeckInstall } },
      chat: {
        user,
        eventTime: "2026-12-27T10:00:05Z",
        buttonClickedPayload: { space: { name: "spaces/S-1", spaceType }, message: { name: "spaces/S-1/messages/c1", thread: { name: "spaces/S-1/threads/t_1" } } },
      },
    }
  }
  function envelope(body: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      v: 2,
      eventId: DELIVERY_ID,
      provider: "google-chat",
      installationId: "42",
      receivedAt: 1_700_000_000_000,
      actorId: PERSON,
      body: JSON.stringify(body),
      ...overrides,
    }
  }

  it("decodes a mention, a direct message, a threaded direct message and a click", () => {
    const clicked = `act:S-1:c1:2026-12-27T10:00:05Z:${PERSON}`
    const cases = [
      { body: message(), action: "start", id: "msg:S-1:m1.m1", direct: false },
      { body: message({ threadReply: true }), action: "start", id: "msg:S-1:m1.m1", direct: false },
      { body: message({}, "DIRECT_MESSAGE"), action: "start", id: "msg:S-1:m1.m1", direct: true },
      { body: message({ threadReply: true }, "DIRECT_MESSAGE"), action: "steer", id: "msg:S-1:m1.m1", direct: true },
      { body: click(), action: "answer", id: clicked, direct: false },
      { body: click("42", "tok_abc", "DIRECT_MESSAGE"), action: "answer", id: clicked, direct: true },
    ]
    for (const { body, action, id, direct } of cases) {
      const replyTo = { kind: "google-chat-thread", space: "S-1", thread: "t_1", direct }
      const result = decodeDelegation(envelope(body), INSTALL)
      expect(result).toMatchObject({
        ok: true,
        disposition: "run",
        command: { provider: "google-chat", installationId: "42", actorId: PERSON, action, event: { id }, sessionId: "3-S-1-t_1", replyTo, text: action === "answer" ? "tok_abc" : "fix the login" },
      })
      if (!result.ok) throw new Error("expected a command")
      expect(parseDelegationCommand(encodeDelegationCommand(result.command))).toEqual({ ok: true, command: result.command })
    }
  })

  it("says when a mention opens its thread", () => {
    const cases = [
      { body: message(), opensThread: true },
      { body: message({ threadReply: false }), opensThread: true },
      { body: message({ threadReply: true }) },
      { body: message({}, "DIRECT_MESSAGE") },
      { body: message({ threadReply: true }, "DIRECT_MESSAGE") },
      { body: click() },
      { body: click("42", "tok_abc", "DIRECT_MESSAGE") },
    ]
    for (const { body, ...opens } of cases) {
      const result = decodeDelegation({ ...envelope({}), body: googleChatForwardBody(body)! }, INSTALL)
      if (!result.ok) throw new Error("expected a command")
      const direct = JSON.stringify(body).includes("DIRECT_MESSAGE")
      expect(result.command.replyTo).toEqual({ kind: "google-chat-thread", space: "S-1", thread: "t_1", direct, ...opens })
      expect(parseDelegationCommand(encodeDelegationCommand(result.command))).toEqual({ ok: true, command: result.command })
    }
    const stored = decodeDelegation(envelope(message()), INSTALL)
    if (!stored.ok) throw new Error("expected a command")
    const replyTo = { kind: "google-chat-thread", space: "S-1", thread: "t_1", direct: false }
    // What was stored before the update has no such field, and any other value counts as none.
    for (const more of [{}, { opensThread: false }, { opensThread: "yes" }]) {
      expect(parseDelegationCommand(JSON.stringify({ ...stored.command, replyTo: { ...replyTo, ...more } }))).toEqual({ ok: true, command: { ...stored.command, replyTo } })
    }
  })

  it("decodes stop in a space and a direct message, and not in a longer text or a click", () => {
    const actionOf = (body: unknown): string | null => {
      const result = decodeDelegation(envelope(body), INSTALL)
      return result.ok ? result.command.action : null
    }
    for (const argumentText of ["stop", "Stop.", " stop! "]) {
      expect(actionOf(message({ argumentText }))).toBe("stop")
      expect(actionOf(message({ argumentText }, "DIRECT_MESSAGE"))).toBe("stop")
      expect(actionOf(message({ argumentText, threadReply: true }, "DIRECT_MESSAGE"))).toBe("stop")
    }
    for (const argumentText of ["stop the build", "stop?", "don't stop", "stop PAN-1"]) expect(actionOf(message({ argumentText }))).toBe("start")
    expect(actionOf(click("42", "stop"))).toBe("answer")
    const stop = decodeDelegation(envelope(message({ argumentText: "stop" })), INSTALL)
    if (!stop.ok) throw new Error("expected a command")
    expect(stop.command).not.toHaveProperty("text")
    expect(parseDelegationCommand(encodeDelegationCommand(stop.command))).toEqual({ ok: true, command: stop.command })
  })

  it("carries the quote", () => {
    const quotedMessageMetadata = { name: "spaces/S-1/messages/m0", quotedMessageSnapshot: { text: `${"x".repeat(9_000)}`, sender: "Mia", formattedText: "*markup*" } }
    const mention = message({ argumentText: "fix PAN-123", quotedMessageMetadata })
    // As the Worker forwards it: text and writer, and the text is already cut.
    const forwarded = googleChatForwardBody(mention)!
    expect(forwarded).not.toContain("markup")
    const start = decodeDelegation({ ...envelope({}), body: forwarded }, INSTALL)
    expect(start).toMatchObject({ ok: true, command: { action: "start", text: "fix PAN-123", quote: { text: "x".repeat(8_000), writer: "Mia" } } })
    if (start.ok) expect(start.command).not.toHaveProperty("context")
    const missing = decodeDelegation(envelope(message({ quotedMessageMetadata: { name: "spaces/OTHER/messages/m0", quotedMessageSnapshot: { text: "x" } } })), INSTALL)
    expect(missing).toMatchObject({ ok: true, command: { action: "start", quote: { text: null, writer: null } } })
    const reply = decodeDelegation(envelope(message({ threadReply: true, quotedMessageMetadata }, "DIRECT_MESSAGE")), INSTALL)
    expect(reply).toMatchObject({ ok: true, command: { action: "steer" } })
    if (reply.ok) expect(reply.command).not.toHaveProperty("quote")
    const plain = decodeDelegation(envelope(message()), INSTALL)
    if (plain.ok) expect(plain.command).not.toHaveProperty("quote")
  })

  it("counts the files, also in the body that the Worker forwards", () => {
    const body = message({ attachment: [{ contentName: "header.png" }, {}] })
    for (const text of [JSON.stringify(body), googleChatForwardBody(body)!]) {
      const start = decodeDelegation({ ...envelope({}), body: text }, INSTALL)
      expect(start).toMatchObject({ ok: true, command: { action: "start", files: 2, fileRefs: [{ name: "header.png", ref: null }] } })
    }
    const reply = decodeDelegation(envelope(message({ threadReply: true, attachment: [{ contentName: "header.png" }] }, "DIRECT_MESSAGE")), INSTALL)
    expect(reply).toMatchObject({ ok: true, command: { action: "steer", files: 1, fileRefs: [{ name: "header.png" }] } })
    const none = decodeDelegation(envelope(message()), INSTALL)
    if (none.ok) expect(none.command).not.toHaveProperty("files")
  })

  it("reads the first issue link of a message, and none of a click", () => {
    const subjectOf = (argumentText: string) => {
      const result = decodeDelegation(envelope(message({ argumentText })), INSTALL)
      return result.ok ? result.command.subject : undefined
    }
    expect(subjectOf("please (see https://github.com/Acme/web/issues/42), then https://github.com/acme/web/issues/43")).toEqual({
      tracker: "github",
      ref: "acme/web#42",
      url: "https://github.com/Acme/web/issues/42",
    })
    expect(subjectOf(`fix <${ISSUE_URL}>.`)).toEqual({ tracker: "linear", ref: "ENG-12", url: ISSUE_URL })
    expect(subjectOf("fix https://example.com/issues/1")).toBeNull()
    expect(decodeDelegation(envelope(click()), INSTALL)).toMatchObject({ command: { subject: null } })
  })

  it("rejects a click of another connection, another actor and a body that is not work", () => {
    expect(decodeDelegation(envelope(click("43")), INSTALL)).toMatchObject({ ok: false, code: "cross_install" })
    expect(decodeDelegation(envelope(message()), { ...INSTALL, installationId: "43" })).toMatchObject({ ok: false, code: "cross_install" })
    for (const body of [message(), click()]) expect(decodeDelegation(envelope(body, { actorId: "7" }), INSTALL)).toMatchObject({ ok: false, code: "spoofed_actor" })
    expect(decodeDelegation(envelope({ chat: { user } }), INSTALL)).toMatchObject({ ok: false, code: "unrecognized_event" })
  })

  it("rejects a persisted reply address with a malformed space or thread, or without direct", () => {
    const result = decodeDelegation(envelope(message({ thread: undefined })), INSTALL)
    if (!result.ok) throw new Error("expected a command")
    expect(result.command.replyTo).toEqual({ kind: "google-chat-thread", space: "S-1", thread: null, direct: false, opensThread: true })
    const direct = false
    for (const replyTo of [{ space: "", thread: null, direct }, { space: "S-1", direct }, { space: "S/1", thread: null, direct }, { space: "S-1", thread: "", direct }, { space: "S-1", thread: null }, { space: "S-1", thread: null, direct: "yes" }]) {
      const text = JSON.stringify({ ...result.command, replyTo: { kind: "google-chat-thread", ...replyTo } })
      expect(parseDelegationCommand(text)).toEqual({ ok: false, code: "malformed" })
    }
  })
})
