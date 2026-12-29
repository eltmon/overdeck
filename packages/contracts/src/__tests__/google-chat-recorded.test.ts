import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { googleChatForwardBody, googleChatThreadKey, readGoogleChatEvent, readGoogleChatLifecycle } from "../google-chat"

// Real requests of Google Chat, recorded on 2026-12-29 with `scripts/anywhere/google-chat-live-check.ts` (PAN-7721).
// Ids are random stand-ins of the real length; names, addresses and texts are made up. Times are real.
type Json = Record<string, unknown>
const recorded = (name: string): Json => JSON.parse(readFileSync(new URL(`../../../../tests/fixtures/google-chat/${name}.json`, import.meta.url), "utf8")) as Json

const EVENTS = {
  mention: { source: "mention", direct: false, threadReply: false, quote: null },
  "mention-in-thread": { source: "mention", direct: false, threadReply: true, quote: null },
  "mention-with-quote": { source: "mention", direct: false, threadReply: false, quote: { text: "@Overdeck Chat test hello", writer: "Ada Lovelace" } },
  "mention-with-picture": { source: "mention", direct: false, threadReply: false, quote: null },
  direct: { source: "dm", direct: true, threadReply: false, quote: null },
  "direct-reply": { source: "dm", direct: true, threadReply: true, quote: null },
  "click-card": { source: "action", direct: false, threadReply: true },
  "click-private-card": { source: "action", direct: false, threadReply: true },
  "click-direct": { source: "action", direct: true, threadReply: true },
} as const
const names = Object.keys(EVENTS) as Array<keyof typeof EVENTS>

/** Every path of a body, without array positions. */
function paths(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => paths(entry, `${at}[]`))
  if (value === null || typeof value !== "object") return [at]
  return Object.entries(value).flatMap(([key, entry]) => paths(entry, at === "" ? key : `${at}.${key}`))
}

describe("recorded Google Chat requests", () => {
  it.each(names)("each recorded body reads as its event: %s", (name) => {
    const event = readGoogleChatEvent(recorded(name))
    expect(event).toMatchObject(EVENTS[name])
    expect(event!.actorId).toMatch(/^\d{21}$/)
    expect(event!.thread).not.toBeNull()
    expect(event!.text).toContain(EVENTS[name].source === "action" ? "typed words" : "hello")
    expect(readGoogleChatLifecycle(recorded(name))).toBeNull()
  })

  it("reads a recorded added event", () => {
    // Both came when the app was added by a mention: the space, and the maker's direct messages with it.
    expect(readGoogleChatLifecycle(recorded("added-space"))).toMatchObject({ kind: "added", byMention: true, direct: false })
    expect(readGoogleChatLifecycle(recorded("added-direct"))).toMatchObject({ kind: "added", byMention: false, direct: true })
  })

  it("reads a recorded removed event", () => {
    const { space } = readGoogleChatEvent(recorded("direct-reply"))!
    const removed = readGoogleChatLifecycle(recorded("removed"))
    expect(removed).toEqual({ kind: "removed", space: expect.stringMatching(/^[0-9A-Za-z_-]{11}$/) })
    expect(removed!.space).not.toBe(space)
  })

  it.each(names)("a forwarded body reads the same: %s", (name) => {
    const body = recorded(name)
    expect(readGoogleChatEvent(JSON.parse(googleChatForwardBody(body)!))).toEqual(readGoogleChatEvent(body))
  })

  it("every recorded place fits the thread key", () => {
    for (const name of names) {
      const event = readGoogleChatEvent(recorded(name))!
      expect([event.space.length, event.thread!.length], name).toEqual([11, 11])
      expect(googleChatThreadKey(event.space, event.thread), name).not.toBeNull()
    }
  })

  it("Google's extra fields are not forwarded", () => {
    const place = ["name", "displayName", "spaceType"].map((key) => `space.${key}`)
    const person = ["user.name", "user.displayName", "user.type"]
    const allowed = {
      message: [
        ...person,
        ...[...place, "message.name", "message.thread.name", "message.threadReply", "message.sender.name", "message.sender.type", "message.argumentText",
          "message.quotedMessageMetadata.name", "message.quotedMessageMetadata.quotedMessageSnapshot.text", "message.quotedMessageMetadata.quotedMessageSnapshot.sender",
          ...["contentName", "contentType", "source", "attachmentDataRef.resourceName"].map((key) => `message.attachment[].${key}`)].map((path) => `messagePayload.${path}`),
      ].map((path) => `chat.${path}`),
      click: [
        "commonEventObject.parameters.overdeckValue", "commonEventObject.parameters.overdeckInstall", "commonEventObject.formInputs.overdeckInput.stringInputs.value[]",
        ...[...person, "eventTime", ...[...place, "message.name", "message.thread.name", "message.threadReply"].map((path) => `buttonClickedPayload.${path}`)].map((path) => `chat.${path}`),
      ],
    }
    for (const name of names) {
      const forwarded = googleChatForwardBody(recorded(name))!
      const extra = paths(JSON.parse(forwarded)).filter((path) => !(EVENTS[name].source === "action" ? allowed.click : allowed.message).includes(path))
      expect(extra, name).toEqual([])
      for (const word of ["email", "avatarUrl", "timeZone", "membershipCount"]) expect(forwarded, name).not.toContain(word)
      // Of a file its name, its kind and what loads it go on (PAN-7891 D-5), and no link.
      for (const word of ["attachments/", "Uri", "messageMetadata"]) expect(forwarded, name).not.toContain(word)
      const { attachment = [] } = (JSON.parse(forwarded) as { chat: { messagePayload?: { message: { attachment?: unknown[] } } } }).chat.messagePayload?.message ?? {}
      expect(attachment, name).toEqual(name === "mention-with-picture"
        ? [{ contentName: "file.bin", contentType: "image/png", source: "UPLOADED_CONTENT", attachmentDataRef: { resourceName: "media-resource-name" } }]
        : [])
    }
  })

  it("the forwarded quote names its writer (PAN-8023)", () => {
    const body = recorded("mention-with-quote")
    const forwarded: unknown = JSON.parse(googleChatForwardBody(body)!)
    expect(readGoogleChatEvent(body)?.quote).toEqual({ text: "@Overdeck Chat test hello", writer: "Ada Lovelace" })
    expect(readGoogleChatEvent(forwarded)).toEqual(readGoogleChatEvent(body))
  })

  it("holds no name or address of a person", () => {
    for (const name of [...names, "added-space", "added-direct", "removed"]) {
      const text = JSON.stringify(recorded(name))
      expect(text.match(/"(?:displayName|sender)":"[^"]*"/g)?.filter((entry) => !entry.endsWith('"Ada Lovelace"')) ?? [], name).toEqual([])
      expect(text.match(/[^"\s]+@[^"\s]+\.[a-z]+/g)?.filter((entry) => entry !== "ada@example.com") ?? [], name).toEqual([])
    }
  })
})
