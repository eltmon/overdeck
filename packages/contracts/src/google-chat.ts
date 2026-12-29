/**
 * Google Chat (PAN-7672): one reader for every event of a Chat app in Google's Workspace add-on
 * format. The connect Worker authorizes and routes with it and the machine decodes with it (through
 * factory-bridge.ts), so the two cannot disagree about who wrote, where, or which event it is.
 *
 * The Worker never forwards Google's body as it came (D-6): an add-on event can carry
 * `authorizationEventObject` with a token for the Worker's own address. `googleChatForwardBody`
 * builds a new body, in Google's shape, from the fields this reader uses and nothing else. A field
 * added to the reader must be added there too; the test compares both readings.
 *
 * A file goes on as its name, its kind, whether it is in Google Drive, and the name that loads it
 * (PAN-7891 D-5). The connection replaces that last one by a ticket before it seals the body (D-4).
 *
 * A quote of another space is only known to be there (PAN-8023 D-4): people of this space may not read that one,
 * so neither its words nor its name nor its writer go on.
 *
 * Imports nothing but ./chat-files and ./chat-quotes, uses no Node API and never throws: the Worker imports this file by path.
 */

import { CHAT_FILE_LIMITS, chatFileRef, type ChatFileRef } from "./chat-files"
import { chatQuote, type ChatQuote } from "./chat-quotes"

type Obj = Readonly<Record<string, unknown>>

/** Where the event came from: a mention in a space, a direct message, or a click on a card. */
export type GoogleChatEventSource = "mention" | "dm" | "action"

/** What one verified message or click says. */
export interface GoogleChatInbound {
  readonly source: GoogleChatEventSource
  /** The digits of `users/<id>`. */
  readonly actorId: string
  /** Empty when Google sends no name. */
  readonly actorName: string
  /** The id of `spaces/<id>`. */
  readonly space: string
  readonly spaceName: string | null
  /** The space is the person's direct messages with the app; also said for a click (PAN-7718 D-2). */
  readonly direct: boolean
  /** The id of `spaces/<space>/threads/<id>`. */
  readonly thread: string | null
  /** True for a reply inside a thread; false for the message that opens one. */
  readonly threadReply: boolean
  /** `msg:<space>:<message>` or `act:<space>:<message>:<eventTime>:<person>`: Google sends no event id (D-11). */
  readonly eventId: string
  /** The message without the app's mention, or the clicked button's value and what the person typed below it. */
  readonly text: string
  /** The message this one quotes. Its text is null when Google sends none, and for a message of another space. */
  readonly quote: ChatQuote | null
  /** How many pictures and files came with the message (PAN-7880). */
  readonly files: number
  /** What Google says about the first of them (PAN-7891); none from a Worker that only counted them. */
  readonly fileRefs: readonly ChatFileRef[]
  /** Clicks only: the connection the card belongs to. */
  readonly install: string | null
}

/** The app was added to a space, or removed from one. */
export type GoogleChatLifecycle =
  | { readonly kind: "added"; readonly space: string; readonly byMention: boolean; readonly direct: boolean }
  | { readonly kind: "removed"; readonly space: string }

/** The most a click's typed text can hold; the rest is cut. */
const INPUT_MAX_CHARS = 4_000
const THREAD_KEY_MAX_CHARS = 64

const PERSON_NAME = /^users\/(\d{1,64})$/
const SPACE_NAME = /^spaces\/([0-9A-Za-z_-]{1,64})$/
const THREAD_NAME = /^spaces\/([0-9A-Za-z_-]{1,64})\/threads\/([0-9A-Za-z_-]{1,64})$/
/** A message id is `<thread>.<message>`, so it can hold a dot. */
const MESSAGE_NAME = /^spaces\/([0-9A-Za-z_-]{1,64})\/messages\/([0-9A-Za-z._-]{1,128})$/
const CHAT_ID = /^[0-9A-Za-z_-]{1,64}$/
const THREAD_KEY = /^(\d{1,2})-([0-9A-Za-z_-]+)$/
const EVENT_TIME = /^[0-9TZ:.+-]{1,64}$/
const PERSON_ID = /^\d{1,64}$/
const LINE_BREAK = /[\r\n\u2028\u2029]/

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function match(pattern: RegExp, value: unknown): RegExpExecArray | null {
  return typeof value === "string" ? pattern.exec(value) : null
}

/**
 * One string for a space and a thread: `<length of space>-<space>-<thread>`, the thread empty when
 * null. Both ids may contain `-`, so the length says where the space ends. Null when an id is
 * malformed or the key is longer than the account object's `sessionId` allows.
 */
export function googleChatThreadKey(space: string, thread: string | null): string | null {
  if (match(CHAT_ID, space) === null || (thread !== null && match(CHAT_ID, thread) === null)) return null
  const key = `${space.length}-${space}-${thread ?? ""}`
  return key.length <= THREAD_KEY_MAX_CHARS ? key : null
}

/** The inverse; null for anything googleChatThreadKey does not produce. */
export function parseGoogleChatThreadKey(key: string): { readonly space: string; readonly thread: string | null } | null {
  const parts = match(THREAD_KEY, key)
  if (parts === null) return null
  const length = Number(parts[1])
  const space = parts[2]!.slice(0, length)
  const thread = parts[2]!.slice(length + 1) || null
  return googleChatThreadKey(space, thread) === key ? { space, thread } : null
}

/** Brackets and closing punctuation that can stand around a word or a link in plain text. */
const WORD_EDGE = "<>()[]{}.,;:!?'\""

/** The words of a message, each without the brackets and punctuation around it. */
export function googleChatWords(text: string): string[] {
  return text.split(/\s+/).flatMap((word) => {
    let from = 0
    let to = word.length
    while (from < to && WORD_EDGE.includes(word[from]!)) from++
    while (to > from && WORD_EDGE.includes(word[to - 1]!)) to--
    return from < to ? [word.slice(from, to)] : []
  })
}

/** The payload of a message or a click, with the fields both share already checked. */
interface Opened {
  readonly kind: "message" | "click"
  readonly body: Obj
  readonly chat: Obj
  readonly user: Obj
  readonly space: Obj
  readonly message: Obj
}

function open(body: unknown): Opened | null {
  if (!isObj(body) || !isObj(body["chat"])) return null
  const chat = body["chat"]
  const user = chat["user"]
  const kind = chat["messagePayload"] !== undefined ? "message" : "click"
  const payload = kind === "message" ? chat["messagePayload"] : chat["buttonClickedPayload"]
  if (!isObj(user) || !isObj(payload) || !isObj(payload["space"]) || !isObj(payload["message"])) return null
  return { kind, body, chat, user, space: payload["space"], message: payload["message"] }
}

/** The name of the quoted message; null when it is not in this space. */
function quotedNameOf(message: Obj, space: string): string | null {
  const quoted = message["quotedMessageMetadata"]
  const name = isObj(quoted) ? match(MESSAGE_NAME, quoted["name"]) : null
  return name?.[1] === space ? name[0] : null
}

/** Any metadata is a quote; its text and its writer count only when it is of this space. */
function quoteOf(message: Obj, space: string): ChatQuote | null {
  const quoted = message["quotedMessageMetadata"]
  if (!isObj(quoted)) return null
  const snapshot = quotedNameOf(message, space) === null ? null : quoted["quotedMessageSnapshot"]
  return isObj(snapshot) ? chatQuote(snapshot["text"], snapshot["sender"]) : chatQuote(null, null)
}

/** How many attachments there are, and the refs of the first ones that say anything about themselves. */
function filesOf(message: Obj): { readonly files: number; readonly fileRefs: readonly ChatFileRef[] } {
  const list: readonly unknown[] = Array.isArray(message["attachment"]) ? message["attachment"] : []
  const fileRefs: ChatFileRef[] = []
  for (const entry of list) {
    if (fileRefs.length === CHAT_FILE_LIMITS.files) break
    if (!isObj(entry)) continue
    const { contentName: name, contentType: type, source, attachmentDataRef: data } = entry
    const drive = source === "DRIVE_FILE"
    const file = chatFileRef({ name, type, ref: isObj(data) ? data["resourceName"] : undefined, ...(drive ? { why: "drive" } : {}) })
    if (file.name !== null || file.type !== null || file.ref !== null || textOf(source) !== undefined) fileRefs.push(file)
  }
  return { files: list.length, fileRefs }
}

/** The attachments in Google's shape, so that `filesOf` reads the same: the refs, then an empty object for every other file. */
function attachmentsOf(files: number, fileRefs: readonly ChatFileRef[]): readonly unknown[] {
  const named = fileRefs.map((file) => ({
    contentName: file.name ?? undefined,
    contentType: file.type ?? undefined,
    source: file.why === "drive" ? "DRIVE_FILE" : "UPLOADED_CONTENT",
    attachmentDataRef: file.ref === null ? undefined : { resourceName: file.ref },
  }))
  return [...named, ...Array.from({ length: files - named.length }, () => ({}))]
}

/** The strings a person typed into the card's `overdeckInput` field; null when the form has none. */
function typedValues(common: Obj): readonly string[] | null {
  const form = common["formInputs"]
  const input = isObj(form) ? form["overdeckInput"] : undefined
  const strings = isObj(input) ? input["stringInputs"] : undefined
  const values = isObj(strings) ? strings["value"] : undefined
  if (!Array.isArray(values)) return null
  const typed = values.filter((value): value is string => typeof value === "string")
  return typed.length > 0 ? typed : null
}

/** The button's value and connection, and the text typed below it. */
function readClick(body: Obj): { readonly text: string; readonly install: string } | null {
  const common = body["commonEventObject"]
  if (!isObj(common) || !isObj(common["parameters"])) return null
  const value = common["parameters"]["overdeckValue"]
  const install = common["parameters"]["overdeckInstall"]
  if (typeof value !== "string" || value === "" || LINE_BREAK.test(value)) return null
  if (typeof install !== "string" || !PERSON_ID.test(install)) return null
  const typed = typedValues(common)
  return { text: typed === null ? value : `${value}\n${typed.join("\n").slice(0, INPUT_MAX_CHARS)}`, install }
}

/**
 * Null for a body that is not a person's message to the app or click on its card. Pure; never
 * throws. Bots, a sender other than the event's person, and a message or thread of another space
 * are all null, so one body cannot name two people or two places.
 */
export function readGoogleChatEvent(body: unknown): GoogleChatInbound | null {
  const event = open(body)
  if (event === null) return null
  const { user, message } = event
  const actorId = match(PERSON_NAME, user["name"])?.[1]
  const space = match(SPACE_NAME, event.space["name"])?.[1]
  const messageName = match(MESSAGE_NAME, message["name"])
  if (actorId === undefined || user["type"] !== "HUMAN" || space === undefined || messageName?.[1] !== space) return null

  let thread: string | null = null
  if (message["thread"] !== undefined) {
    const threadName = isObj(message["thread"]) ? match(THREAD_NAME, message["thread"]["name"]) : null
    if (threadName?.[1] !== space) return null
    thread = threadName[2]!
  }
  if (googleChatThreadKey(space, thread) === null) return null

  const direct = event.space["spaceType"] === "DIRECT_MESSAGE"
  const common = {
    actorId,
    actorName: typeof user["displayName"] === "string" ? user["displayName"] : "",
    space,
    spaceName: typeof event.space["displayName"] === "string" && event.space["displayName"] !== "" ? event.space["displayName"] : null,
    direct,
    thread,
    threadReply: message["threadReply"] === true,
  }
  if (event.kind === "click") {
    const click = readClick(event.body)
    const eventTime = event.chat["eventTime"]
    if (click === null || typeof eventTime !== "string" || !EVENT_TIME.test(eventTime)) return null
    const eventId = `act:${space}:${messageName[2]!}:${eventTime}:${actorId}`
    return { ...common, source: "action", eventId, text: click.text, quote: null, files: 0, fileRefs: [], install: click.install }
  }

  const sender = message["sender"]
  if (!isObj(sender) || sender["name"] !== user["name"] || (sender["type"] !== undefined && sender["type"] !== "HUMAN")) return null
  const text = message["argumentText"] ?? message["text"]
  return {
    ...common,
    source: direct ? "dm" : "mention",
    eventId: `msg:${space}:${messageName[2]!}`,
    text: typeof text === "string" ? text : "",
    quote: quoteOf(message, space),
    ...filesOf(message),
    install: null,
  }
}

/** The app was added to or removed from a space; null for every other body. */
export function readGoogleChatLifecycle(body: unknown): GoogleChatLifecycle | null {
  if (!isObj(body) || !isObj(body["chat"])) return null
  const added = body["chat"]["addedToSpacePayload"]
  const payload = added ?? body["chat"]["removedFromSpacePayload"]
  const space = isObj(payload) && isObj(payload["space"]) ? match(SPACE_NAME, payload["space"]["name"])?.[1] : undefined
  if (!isObj(payload) || space === undefined) return null
  if (payload !== added) return { kind: "removed", space }
  const direct = isObj(payload["space"]) && payload["space"]["spaceType"] === "DIRECT_MESSAGE"
  return { kind: "added", space, byMention: payload["interactionAdd"] === true, direct }
}

/**
 * The body that may leave the Worker, as JSON text: only the fields `readGoogleChatEvent` uses, so
 * reading it gives the same event. Null for a body the reader does not accept. `fileRefs` takes the
 * place of the refs the body names.
 */
export function googleChatForwardBody(body: unknown, fileRefs?: readonly ChatFileRef[]): string | null {
  const event = open(body)
  const inbound = readGoogleChatEvent(body)
  if (event === null || inbound === null) return null
  const { user, message } = event
  const space = { name: `spaces/${inbound.space}`, displayName: inbound.spaceName ?? undefined, spaceType: textOf(event.space["spaceType"]) }
  const shared = {
    name: message["name"],
    thread: inbound.thread === null ? undefined : { name: `spaces/${inbound.space}/threads/${inbound.thread}` },
    threadReply: inbound.threadReply,
  }
  const person = { name: user["name"], displayName: textOf(user["displayName"]), type: "HUMAN" }
  // JSON.stringify leaves out every undefined field.
  if (event.kind === "message") {
    const { quote } = inbound
    const known = quote !== null && (quote.text !== null || quote.writer !== null)
    const quotedMessageSnapshot = known ? { text: quote.text ?? undefined, sender: quote.writer ?? undefined } : undefined
    // Without a name for a quote of another space: it still reads as a quote that is missing.
    const quotedMessageMetadata = quote === null ? undefined : { name: quotedNameOf(message, inbound.space) ?? undefined, quotedMessageSnapshot }
    const attachment = inbound.files === 0 ? undefined : attachmentsOf(inbound.files, fileRefs ?? inbound.fileRefs)
    const sender = { name: user["name"], type: "HUMAN" }
    return JSON.stringify({
      chat: { user: person, messagePayload: { space, message: { ...shared, sender, argumentText: inbound.text, quotedMessageMetadata, attachment } } },
    })
  }
  const common = event.body["commonEventObject"] as Obj
  const typed = typedValues(common)
  return JSON.stringify({
    commonEventObject: {
      parameters: { overdeckValue: (common["parameters"] as Obj)["overdeckValue"], overdeckInstall: inbound.install },
      formInputs: typed === null ? undefined : { overdeckInput: { stringInputs: { value: typed } } },
    },
    chat: { user: person, eventTime: event.chat["eventTime"], buttonClickedPayload: { space, message: shared } },
  })
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}
