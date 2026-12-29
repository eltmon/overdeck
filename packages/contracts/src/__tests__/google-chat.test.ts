import { describe, expect, it } from "vitest"

import { googleChatForwardBody, googleChatThreadKey, googleChatWords, parseGoogleChatThreadKey, readGoogleChatEvent, readGoogleChatLifecycle } from "../google-chat"

// Bodies follow Google's documentation of the Workspace add-on event object. Real, recorded requests
// are in google-chat-recorded.test.ts (PAN-7721).
type Json = Record<string, unknown>

const SPACE = "AAAA-b_c"
const THREAD = "th-1_x"
const USER = { name: "users/1234567890", displayName: "Ada Lovelace", email: "ada@example.com", type: "HUMAN" }

function message(overrides: Json = {}): Json {
  return {
    name: `spaces/${SPACE}/messages/m1.m1`,
    sender: USER,
    text: "@Overdeck fix the login",
    argumentText: " fix the login",
    thread: { name: `spaces/${SPACE}/threads/${THREAD}` },
    ...overrides,
  }
}
function messageEvent(overrides: { message?: Json; space?: Json; user?: Json } = {}): Json {
  return {
    commonEventObject: { hostApp: "CHAT", platform: "WEB" },
    chat: {
      user: overrides.user ?? USER,
      eventTime: "2026-12-27T10:00:00.123456Z",
      messagePayload: {
        space: { name: `spaces/${SPACE}`, displayName: "Web team", spaceType: "SPACE", ...overrides.space },
        message: message(overrides.message),
      },
    },
  }
}
function clickEvent(parameters: Json = { overdeckValue: "tok_abc", overdeckInstall: "42" }, common: Json = {}, spaceType = "SPACE"): Json {
  return {
    commonEventObject: { hostApp: "CHAT", parameters, ...common },
    chat: {
      user: USER,
      eventTime: "2026-12-27T10:00:05.5Z",
      buttonClickedPayload: {
        space: { name: `spaces/${SPACE}`, displayName: "Web team", spaceType },
        // The card was posted by the app, so its sender is not the person who clicked.
        message: message({ sender: { name: "users/999", type: "BOT" }, name: `spaces/${SPACE}/messages/card1` }),
      },
    },
  }
}
const quoting = (text: unknown, more: Json = {}): Json =>
  messageEvent({ message: { quotedMessageMetadata: { name: `spaces/${SPACE}/messages/m0`, quotedMessageSnapshot: { text, ...more } } } })
const ATTACHMENTS = [
  { name: `spaces/${SPACE}/messages/m1.m1/attachments/a1`, contentName: "header.png", contentType: "image/png", downloadUri: "https://chat.example/a1" },
  { name: `spaces/${SPACE}/messages/m1.m1/attachments/a2`, contentName: "notes.pdf", thumbnailUri: "https://chat.example/a2" },
]
const typed = (...value: unknown[]): Json => ({ formInputs: { overdeckInput: { stringInputs: { value } } } })

describe("readGoogleChatEvent", () => {
  it("reads a mention in a space", () => {
    expect(readGoogleChatEvent(messageEvent())).toEqual({
      source: "mention",
      actorId: "1234567890",
      actorName: "Ada Lovelace",
      space: SPACE,
      spaceName: "Web team",
      direct: false,
      thread: THREAD,
      threadReply: false,
      eventId: `msg:${SPACE}:m1.m1`,
      text: " fix the login",
      quote: null,
      files: 0,
      fileRefs: [],
      install: null,
    })
  })

  it("reads a direct message, a thread reply, a quote and a message without optional fields", () => {
    const dm = messageEvent({ space: { spaceType: "DIRECT_MESSAGE", displayName: undefined }, message: { threadReply: true } })
    expect(readGoogleChatEvent(dm)).toMatchObject({ source: "dm", threadReply: true, spaceName: null })
    const quote = messageEvent({ message: { quotedMessageMetadata: { name: `spaces/${SPACE}/messages/m0` } } })
    expect(readGoogleChatEvent(quote)).toMatchObject({ quote: { text: null, writer: null } })
    const bare = messageEvent({ user: { name: USER.name, type: "HUMAN" }, message: { argumentText: undefined, thread: undefined } })
    expect(readGoogleChatEvent(bare)).toMatchObject({ actorName: "", thread: null, text: "@Overdeck fix the login" })
  })

  it("tells a direct message from a space, also for a click", () => {
    const DIRECT = "DIRECT_MESSAGE"
    expect(readGoogleChatEvent(messageEvent({ space: { spaceType: DIRECT } }))).toMatchObject({ direct: true })
    expect(readGoogleChatEvent(messageEvent({ space: { spaceType: "GROUP_CHAT" } }))).toMatchObject({ direct: false })
    expect(readGoogleChatEvent(clickEvent(undefined, {}, DIRECT))).toMatchObject({ source: "action", direct: true })
    expect(readGoogleChatEvent(clickEvent())).toMatchObject({ source: "action", direct: false })
  })

  it("reads the text of a quoted message, cut to 8,000 characters", () => {
    expect(readGoogleChatEvent(quoting("  CI is red \n"))).toMatchObject({ quote: { text: "CI is red" } })
    expect(readGoogleChatEvent(quoting("x".repeat(9_000)))?.quote?.text).toBe("x".repeat(8_000))
    for (const none of [undefined, null, 7, "", "  "]) expect(readGoogleChatEvent(quoting(none)), String(none)).toMatchObject({ quote: { text: null, writer: null } })
  })

  it("reads the name of the quoted writer as one clean line (PAN-8023)", () => {
    const writer = (sender: unknown) => readGoogleChatEvent(quoting("CI is red", { sender }))?.quote?.writer
    expect(writer(" Mia\n\u202eLopez ")).toBe("Mia Lopez")
    expect(writer("x".repeat(100))).toBe("x".repeat(80))
    for (const none of [undefined, null, 7, {}, " "]) expect(writer(none), String(none)).toBeNull()
  })

  it("reads a click with its value, connection and typed text", () => {
    expect(readGoogleChatEvent(clickEvent())).toMatchObject({
      source: "action",
      actorId: "1234567890",
      eventId: `act:${SPACE}:card1:2026-12-27T10:00:05.5Z:1234567890`,
      text: "tok_abc",
      install: "42",
    })
    const parameters = { overdeckValue: "tok_abc", overdeckInstall: "42" }
    expect(readGoogleChatEvent(clickEvent(parameters, typed("line 1", "line 2")))?.text).toBe("tok_abc\nline 1\nline 2")
    expect(readGoogleChatEvent(clickEvent(parameters, typed("x".repeat(5_000))))?.text).toBe(`tok_abc\n${"x".repeat(4_000)}`)
    expect(readGoogleChatEvent(clickEvent(parameters, typed()))?.text).toBe("tok_abc")
  })

  it("returns null for bots, mixed senders, mixed spaces, bad ids and incomplete clicks", () => {
    const long = "s".repeat(40)
    const bodies: Record<string, unknown> = {
      "a bot": messageEvent({ user: { ...USER, type: "BOT" } }),
      "a user without a type": messageEvent({ user: { name: USER.name } }),
      "a bot sender": messageEvent({ message: { sender: { ...USER, type: "BOT" } } }),
      "another sender": messageEvent({ message: { sender: { ...USER, name: "users/2" } } }),
      "no sender": messageEvent({ message: { sender: undefined } }),
      "an id that is not digits": messageEvent({ user: { ...USER, name: "users/app" }, message: { sender: { ...USER, name: "users/app" } } }),
      "a message of another space": messageEvent({ message: { name: "spaces/OTHER/messages/m1" } }),
      "a thread of another space": messageEvent({ message: { thread: { name: `spaces/OTHER/threads/${THREAD}` } } }),
      "a malformed thread": messageEvent({ message: { thread: {} } }),
      "a thread key over 64 characters": messageEvent({
        space: { name: `spaces/${long}` },
        message: { name: `spaces/${long}/messages/m1`, thread: { name: `spaces/${long}/threads/${"t".repeat(22)}` } },
      }),
      "a click without a value": clickEvent({ overdeckInstall: "42" }),
      "a click without a connection": clickEvent({ overdeckValue: "tok" }),
      "a click whose value has a line break": clickEvent({ overdeckValue: "tok\nallow", overdeckInstall: "42" }),
      "an added event": { chat: { user: USER, addedToSpacePayload: { space: { name: `spaces/${SPACE}` } } } },
      "a command": { chat: { user: USER, appCommandPayload: { space: { name: `spaces/${SPACE}` } } } },
    }
    for (const [what, body] of Object.entries(bodies)) expect(readGoogleChatEvent(body), what).toBeNull()
  })

  it("never throws on any shape", () => {
    const shapes: unknown[] = [undefined, null, 1, "x", [], {}, { chat: null }, { chat: { user: USER, messagePayload: null } }]
    for (const field of ["user", "messagePayload"]) for (const value of [null, 1, "x", [], {}]) shapes.push({ chat: { ...(messageEvent()["chat"] as Json), [field]: value } })
    for (const field of ["name", "sender", "thread"]) for (const value of [null, 1, [], {}]) shapes.push(messageEvent({ message: { [field]: value } }))
    for (const value of [null, 1, "x", [], {}]) shapes.push({ ...clickEvent(), commonEventObject: value }, { ...clickEvent(), commonEventObject: { parameters: value } })
    for (const shape of shapes) {
      expect(readGoogleChatEvent(shape)).toBeNull()
      expect(googleChatForwardBody(shape)).toBeNull()
      expect(readGoogleChatLifecycle(shape)).toBeNull()
    }
  })
})

describe("readGoogleChatLifecycle", () => {
  const space = { name: `spaces/${SPACE}` }
  it("reads added and removed, and nothing else", () => {
    expect(readGoogleChatLifecycle({ chat: { user: USER, addedToSpacePayload: { space } } })).toEqual({ kind: "added", space: SPACE, byMention: false, direct: false })
    expect(readGoogleChatLifecycle({ chat: { addedToSpacePayload: { space, interactionAdd: true } } })).toEqual({ kind: "added", space: SPACE, byMention: true, direct: false })
    const dm = { ...space, spaceType: "DIRECT_MESSAGE" }
    expect(readGoogleChatLifecycle({ chat: { addedToSpacePayload: { space: dm } } })).toEqual({ kind: "added", space: SPACE, byMention: false, direct: true })
    expect(readGoogleChatLifecycle({ chat: { removedFromSpacePayload: { space } } })).toEqual({ kind: "removed", space: SPACE })
    expect(readGoogleChatLifecycle({ chat: { removedFromSpacePayload: { space: { name: "x" } } } })).toBeNull()
    expect(readGoogleChatLifecycle(messageEvent())).toBeNull()
  })
})

describe("googleChatForwardBody", () => {
  // Built at run time: GitHub's push protection reads literals.
  const tokens = ["system", "user", "oauth"].map((name) => [name, "token", "value"].join("."))
  const authorizationEventObject = { systemIdToken: tokens[0], userIdToken: tokens[1], userOAuthToken: tokens[2] }

  it("reads back as the original event and holds none of Google's tokens", () => {
    const parameters = { overdeckValue: "tok_abc", overdeckInstall: "42", other: tokens[0] }
    const bodies = [
      messageEvent(),
      messageEvent({ space: { spaceType: "DIRECT_MESSAGE", displayName: undefined }, message: { threadReply: true, argumentText: undefined } }),
      messageEvent({ space: { displayName: "" }, message: { thread: undefined, argumentText: undefined, text: undefined } }),
      messageEvent({ message: { quotedMessageMetadata: { name: `spaces/${SPACE}/messages/m0`, lastUpdateTime: "x" } } }),
      quoting("CI is red"),
      quoting("CI is red", { sender: " Mia\nLopez " }),
      quoting(undefined, { sender: "Mia" }),
      messageEvent({ message: { attachment: ATTACHMENTS } }),
      quoting(`${"x".repeat(7_999)} tail`),
      clickEvent(parameters),
      clickEvent(parameters, {}, "DIRECT_MESSAGE"),
      clickEvent(parameters, typed("line 1", 7, "line 2")),
      clickEvent(parameters, typed("x".repeat(5_000))),
    ]
    for (const body of bodies) {
      const forwarded = googleChatForwardBody({ ...body, authorizationEventObject })
      expect(readGoogleChatEvent(body)).not.toBeNull()
      expect(readGoogleChatEvent(JSON.parse(forwarded!))).toEqual(readGoogleChatEvent(body))
      for (const token of tokens) expect(forwarded).not.toContain(token)
      expect(forwarded).not.toContain("authorizationEventObject")
      expect(forwarded).not.toContain("ada@example.com")
    }
  })
})

describe("googleChatForwardBody of files (PAN-7880, PAN-7891)", () => {
  const upload = (n: number): Json => ({ contentName: `f${n}.png`, contentType: "image/png", source: "UPLOADED_CONTENT", attachmentDataRef: { resourceName: `res/${n}` } })
  const attachmentIn = (forwarded: string) => (JSON.parse(forwarded) as { chat: { messagePayload: { message: Json } } }).chat.messagePayload.message["attachment"]

  it("forwards the name, the kind, the source and the media name of each file, and no link", () => {
    const body = messageEvent({ message: { attachment: [...ATTACHMENTS, upload(1), { ...upload(2), source: "DRIVE_FILE", driveDataRef: { driveFileId: "dr1ve" } }] } })
    const forwarded = googleChatForwardBody(body)!
    expect(attachmentIn(forwarded)).toEqual([
      { contentName: "header.png", contentType: "image/png", source: "UPLOADED_CONTENT" },
      { contentName: "notes.pdf", source: "UPLOADED_CONTENT" },
      upload(1),
      { contentName: "f2.png", contentType: "image/png", source: "DRIVE_FILE" },
    ])
    for (const part of ["https://", "attachments/a1", "dr1ve"]) expect(forwarded).not.toContain(part)
    const event = readGoogleChatEvent(body)
    expect(event).toMatchObject({ files: 4, fileRefs: [{ name: "header.png", ref: null }, { name: "notes.pdf", ref: null }, { ref: "res/1" }, { ref: null, why: "drive" }] })
    expect(readGoogleChatEvent(JSON.parse(forwarded))).toEqual(event)
  })

  it("puts other refs in their place", () => {
    const body = messageEvent({ message: { attachment: [upload(1), {}] } })
    const [ref] = readGoogleChatEvent(body)!.fileRefs
    const forwarded = googleChatForwardBody(body, [{ ...ref!, ref: "ticket" }])!
    expect(forwarded).not.toContain("res/1")
    expect(readGoogleChatEvent(JSON.parse(forwarded))).toMatchObject({ files: 2, fileRefs: [{ name: "f1.png", ref: "ticket" }] })
  })

  it("names the first 10 files and counts all of them, also those an older Worker only counted", () => {
    const many = messageEvent({ message: { attachment: [{}, null, ...Array.from({ length: 12 }, (_, i) => upload(i))] } })
    for (const body of [many, JSON.parse(googleChatForwardBody(many)!) as Json]) {
      const event = readGoogleChatEvent(body)!
      expect([event.files, event.fileRefs.map((file) => file.ref)]).toEqual([14, Array.from({ length: 10 }, (_, i) => `res/${i}`)])
    }
    expect(readGoogleChatEvent(messageEvent({ message: { attachment: [{}, {}] } }))).toMatchObject({ files: 2, fileRefs: [] })
  })

  it("reads 0 without a list of files, and forwards no list", () => {
    for (const attachment of [undefined, null, "x", {}, []]) {
      const body = messageEvent({ message: { attachment } })
      expect(readGoogleChatEvent(body)?.files, String(attachment)).toBe(0)
      expect(googleChatForwardBody(body)).not.toContain("attachment")
    }
  })
})

describe("googleChatForwardBody of a quote", () => {
  it("forwards the quoted text, the name of its writer and nothing else of the snapshot", () => {
    const forwarded = googleChatForwardBody(quoting("CI is red", { sender: "Mia", formattedText: "*CI*", attachments: [{ name: "log" }] }))
    const { message } = (JSON.parse(forwarded!) as { chat: { messagePayload: { message: Json } } }).chat.messagePayload
    expect(message["quotedMessageMetadata"]).toEqual({ name: `spaces/${SPACE}/messages/m0`, quotedMessageSnapshot: { text: "CI is red", sender: "Mia" } })
    expect(googleChatForwardBody(quoting(undefined, { formattedText: "*CI*" }))).not.toContain("quotedMessageSnapshot")
  })

  it("a quote of another space reads as one that is missing, before and after, and its words stay out", () => {
    for (const name of ["spaces/OTHER/messages/m0", undefined, 7]) {
      const body = messageEvent({ message: { quotedMessageMetadata: { name, quotedMessageSnapshot: { text: "their secret", sender: "Mia" } } } })
      const forwarded = googleChatForwardBody(body)!
      for (const part of ["their secret", "Mia", "OTHER"]) expect(forwarded).not.toContain(part)
      for (const read of [body, JSON.parse(forwarded) as Json]) expect(readGoogleChatEvent(read)).toMatchObject({ quote: { text: null, writer: null } })
    }
  })
})

describe("googleChatWords", () => {
  it("takes the brackets and punctuation off each word", () => {
    expect(googleChatWords(" fix (<https://a.test/x?y=1>), please!  ... PAN-1. ")).toEqual(["fix", "https://a.test/x?y=1", "please", "PAN-1"])
  })
})

describe("google chat thread keys", () => {
  it("round-trips ids that contain - and _", () => {
    for (const [space, thread] of [["AAAA", "BBBB"], ["a-b", "c-d"], ["a", "b-c-d"], ["a-b-c", "d"], ["-_-", "_-_"], ["a-b", null], ["1-2", "3-4"]] as const) {
      const key = googleChatThreadKey(space, thread)
      expect(key).toMatch(/^[0-9A-Za-z_-]{1,64}$/)
      expect(parseGoogleChatThreadKey(key!)).toEqual({ space, thread })
    }
    expect(googleChatThreadKey("a-b", "c")).not.toBe(googleChatThreadKey("a", "b-c"))
  })

  it("returns null for malformed ids and for text it did not write", () => {
    expect(googleChatThreadKey("s".repeat(31), "t".repeat(29))).toHaveLength(64)
    expect(googleChatThreadKey("s".repeat(31), "t".repeat(30))).toBeNull()
    for (const [space, thread] of [["", "t"], ["a/b", "t"], ["a", ""], ["a", "b.c"]] as const) expect(googleChatThreadKey(space, thread)).toBeNull()
    for (const key of ["", "a", "4-abc-", "2-abc-d", "03-abc-d", "0--a", "99-abc-d", "3-abc", "3-abc-d.e", "3-abc-d\n"]) {
      expect(parseGoogleChatThreadKey(key), key).toBeNull()
    }
  })
})
