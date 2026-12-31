/**
 * The one format in which a message attaches a file (PAN-8238): `@<path>`, on a line of its own
 * before the text. Claude Code ends such a path at the first whitespace, so a path that has some,
 * as below `C:/Users/Jörg Test`, stands in double quotes. Composer and server both write it, and
 * the match of a sent bubble with its transcript row compares the two texts.
 */

/** Where an absolute path begins: `/`, or on Windows `C:/`, `C:\` or `\`. */
const ROOT = String.raw`(?:[A-Za-z]:)?[\\/]`
const MENTION = `@(?:"(${ROOT}[^"\\n]+)"|(${ROOT}\\S+))`
const MENTIONS = new RegExp(`(?:^|\\s)${MENTION}`, "g")
const WHOLE_LINE = new RegExp(`^${MENTION}\\s*$`)

/**
 * A line at the start of a message that attaches files. It takes the whole line, because older
 * messages hold paths with spaces and no quotes, and Claude Code can join two lines with a space.
 */
export const ATTACHMENT_LINE_SOURCE = `@"?${ROOT}[^\\n]*`

/** The block of such lines at the start of a message, with the whitespace after it. */
export const LEADING_ATTACHMENT_LINES = new RegExp(`^(?:${ATTACHMENT_LINE_SOURCE}(?:\\n\\s*|$))+`)

/** The text that attaches the file at this absolute path. */
export function attachmentMention(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`
}

/** The path of every mention in the text, in order. Without quotes, punctuation at the end belongs to the sentence. */
export function attachmentMentionPaths(text: string): string[] {
  return Array.from(text.matchAll(MENTIONS), ([, quoted, bare]) => quoted ?? bare!.replace(/[.,;:!?)\]}+"']+$/, ""))
}

/** True when the line is one mention and nothing else. */
export function isAttachmentLine(line: string): boolean {
  return WHOLE_LINE.test(line)
}
