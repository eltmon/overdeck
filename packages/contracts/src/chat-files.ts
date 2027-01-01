/**
 * Pictures and files of a chat message (PAN-7891): what is known of a file before the machine has it,
 * the limits, and the words for a file that is not passed on. The readers of Google Chat and Slack
 * build their refs here, so both clean a name and a kind the same way.
 *
 * Imports nothing, uses no Node API and never throws: the Worker imports this file by path.
 */

/** Kinds and `fileBytes` are the composer's (D-7, tested). `pieceBytes` is what one `file` call brings (D-3). */
export const CHAT_FILE_LIMITS = {
  files: 10, fileBytes: 5_242_880, messageBytes: 20_971_520, pieceBytes: 524_288, nameChars: 200, refChars: 4_000,
} as const

export interface ChatFileRef {
  readonly name: string | null
  readonly type: string | null
  readonly size: number | null
  /** What loads the file: a ticket of the Worker for Google Chat, a file id for Slack. Null: it cannot be loaded. */
  readonly ref: string | null
  readonly why?: "drive" | "external"
}

/** Why a file was not passed on. */
export type ChatFileWhy =
  | "drive" | "external" | "kind" | "too_big" | "too_many" | "too_many_for_bot" | "not_loaded" | "no_right" | "no_images" | "remote" | "not_approved"
  // Only of a file that a conversation names for its answer (PAN-8250).
  | "outside" | "missing" | "empty" | "secret"
  // And only in Google Chat, where a file goes out as the text of a message.
  | "service_kind" | "too_long" | "not_exact"

const WHY_TEXT: Readonly<Record<ChatFileWhy, string>> = {
  drive: "it is in Google Drive",
  external: "it is not stored in Slack",
  kind: "Overdeck does not pass on this kind of file",
  too_big: "it is larger than 5 MB",
  too_many: "a message can bring 10 files and 20 MB",
  too_many_for_bot: "a bot takes 5 files with one message",
  not_loaded: "it could not be loaded",
  no_right:
    "Overdeck may not read files in this Slack workspace yet. The person who installed it can press Install Slack again in Settings → Anywhere → Integrations",
  no_images: "the model cannot read pictures",
  remote: "the agent runs on another machine",
  not_approved: "only the text was approved",
  outside: "it is not in the project or the scratch folder of this conversation",
  missing: "there is no such file",
  empty: "it is empty",
  secret: "it may hold a key, a password or a sign-in",
  service_kind: "Google Chat takes only text files from Overdeck",
  too_long: "it is too long for one message in Google Chat",
  not_exact: "a message in Google Chat would change it, for example its Windows line breaks",
}

/** The reason as the thread and the card in "To approve" show it. */
export function chatFileWhyText(why: ChatFileWhy): string {
  return WHY_TEXT[why]
}

/** The name of a file that has none, or whose name must not be said. */
export const UNNAMED_FILE = "a file"
const POSTED_NAME_CHARS = 80

/** A name in a post: nothing in it may format the text, make a link or call a person. */
export function postedName(name: string): string {
  return name.replace(/[<>*_`~[\]@|]/g, " ").replace(/\s+/g, " ").trim().slice(0, POSTED_NAME_CHARS).trim() || UNNAMED_FILE
}

/** The last line of an answer, or of a prepared message (PAN-8348), whose files do not come. The card in "To approve" shows the same line before the press. */
export function notSentLine(names: readonly string[], what: "answer" | "message" = "answer"): string {
  return `Not sent with this ${what}: ${names.map(postedName).join(", ")}.`
}

/** What a message says about its files. `files` counts all of them; `fileRefs` holds at most CHAT_FILE_LIMITS.files. */
export interface ChatFileFacts {
  readonly files?: number
  readonly fileRefs?: readonly ChatFileRef[]
}

/** The facts to spread into a command: no field for a message without files, and no refs when the service named none. */
export function chatFileFacts(files: number | undefined, fileRefs: readonly ChatFileRef[] | undefined): ChatFileFacts {
  if (files === undefined || files <= 0) return {}
  return { files, ...(fileRefs !== undefined && fileRefs.length > 0 ? { fileRefs } : {}) }
}

/** Control characters, line separators, and the marks that turn the direction of text, which can disguise a name's ending. */
// eslint-disable-next-line no-control-regex -- a name must not carry control characters
const NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g
const FILE_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
/** A cut can leave the first half of a pair. */
const HALF_PAIR_END = /[\ud800-\udbff]$/

/** One ref from what a service sent. Reading a ref again gives the same ref. */
export function chatFileRef(raw: { readonly name: unknown; readonly type: unknown; readonly size?: unknown; readonly ref: unknown; readonly why?: "drive" | "external" }): ChatFileRef {
  const { name, type, size, ref, why } = raw
  const cleanName = typeof name === "string" ? name.replace(NAME_CONTROL, "").trim().slice(0, CHAT_FILE_LIMITS.nameChars).replace(HALF_PAIR_END, "").trimEnd() : ""
  const cleanType = typeof type === "string" ? type.split(";")[0]!.trim().toLowerCase() : ""
  const loads = why === undefined && typeof ref === "string" && ref !== "" && ref.length <= CHAT_FILE_LIMITS.refChars
  return {
    name: cleanName === "" ? null : cleanName,
    type: FILE_TYPE.test(cleanType) ? cleanType : null,
    size: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null,
    ref: loads ? ref : null,
    ...(why === undefined ? {} : { why }),
  }
}

/**
 * What a Slack message says about its files (WI-5). The id loads the file: of a file from another workspace
 * Slack sends nothing else. One that is only linked, for example from Google Drive, is not stored in Slack.
 */
export function slackFileFacts(files: unknown): ChatFileFacts {
  const list: readonly unknown[] = Array.isArray(files) ? files : []
  const fileRefs: ChatFileRef[] = []
  for (const entry of list) {
    if (fileRefs.length === CHAT_FILE_LIMITS.files) break
    if (typeof entry !== "object" || entry === null) continue
    const { id, name, mimetype: type, size, mode, is_external: isExternal } = entry as Record<string, unknown>
    const file = chatFileRef({ name, type, size, ref: id, ...(mode === "external" || isExternal === true ? { why: "external" } : {}) })
    if (file.name !== null || file.type !== null || file.ref !== null || file.why !== undefined) fileRefs.push(file)
  }
  return chatFileFacts(list.length, fileRefs)
}
