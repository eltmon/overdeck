// The one place that knows how each harness is asked to run a skill (PAN-7868).
// The composer's / menu, the send paths on the server and the matching of sent
// bubbles all read these pure helpers, so the three never disagree on the text.

import { ATTACHMENT_LINE_SOURCE } from "./attachment-mentions"
import type { HarnessSkillInvocation } from "./harness-capabilities"

/**
 * Names the dashboard handles before any harness sees them: `/pan` and
 * `/pan-handoff` are portable commands, `/handoff` opens the handoff dialog.
 * A skill under one of these names is never listed or converted.
 */
export const COMPOSER_INTERCEPTED_SKILL_NAMES: ReadonlySet<string> = new Set(["pan", "pan-handoff", "handoff"])

/** The text that runs a skill, with one trailing space. `at` matters only for the sentence form. */
export function skillInvocationText(name: string, form: HarnessSkillInvocation, at: "start" | "inline"): string {
  if (form === "slash") return `/${name} `
  if (form === "dollar") return `$${name} `
  return at === "start" ? `Use the ${name} skill. ` : `use the ${name} skill `
}

// A blank line can stand where an image was taken out for a model that cannot read images.
const UPLOAD_LINES = new RegExp(`^(?:(?:${ATTACHMENT_LINE_SOURCE})?\\n)*`)
const SKILL_TOKEN = /^\/([a-z][a-z0-9._:-]*)(?=\s|$)/

/**
 * The `/name` token a message starts with, after any uploaded files (one
 * `@<path>` line each). Null for `/usr/bin`, for a `/name` later in the text
 * and for the names the dashboard handles itself.
 */
export function leadingSkillToken(message: string): { name: string; start: number; end: number } | null {
  const start = UPLOAD_LINES.exec(message)?.[0].length ?? 0
  const name = SKILL_TOKEN.exec(message.slice(start))?.[1]
  if (name === undefined || COMPOSER_INTERCEPTED_SKILL_NAMES.has(name)) return null
  return { name, start, end: start + name.length + 1 }
}

/** Replaces only the leading `/name` token; the rest of the text, line breaks included, stays. */
export function rewriteLeadingSkill(message: string, form: HarnessSkillInvocation): string {
  const token = leadingSkillToken(message)
  if (token === null) return message
  return message.slice(0, token.start) + skillInvocationText(token.name, form, "start").trimEnd() + message.slice(token.end)
}

/** Every text a harness's transcript may hold for a sent message: as typed, then its converted forms. */
export function sentSkillForms(message: string): string[] {
  if (leadingSkillToken(message) === null) return [message]
  return [message, rewriteLeadingSkill(message, "dollar"), rewriteLeadingSkill(message, "sentence")]
}
