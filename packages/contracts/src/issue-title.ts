/** Longest issue title a notification shows, in characters, ellipsis included (PAN-6118). */
export const ISSUE_TITLE_MAX_CHARS = 60

/** Longest stamped TTS utterance: the default tts.maxChars playback limit (PAN-6118). */
export const TTS_UTTERANCE_MAX_CHARS = 140

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Whitespace collapsed; longer than max → first max-1 chars, trailing spaces trimmed, plus "…". "" when blank. */
export function truncateIssueTitle(title: string, max: number = ISSUE_TITLE_MAX_CHARS): string {
  const collapsed = collapseWhitespace(title)
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}

/** "PAN-6038 (Browser stream protocol)", or "PAN-6038" when the title is missing or blank. */
export function issueRefWithTitle(issueId: string, title?: string | null): string {
  const id = issueId.trim().toUpperCase()
  const trimmedTitle = title?.trim()
  if (!trimmedTitle) return id
  return `${id} (${truncateIssueTitle(trimmedTitle)})`
}

function writtenIdPattern(id: string): RegExp {
  const escaped = escapeRegExp(id)
  return new RegExp(`(?<![\\w/-])${escaped}(?![\\w-])`)
}

/** Written form (Decision 5): insert " (<truncated>)" after the first standalone upper-case id. */
export function withIssueTitle(text: string, issueId: string, title?: string | null): string {
  const trimmedTitle = title?.trim()
  if (!trimmedTitle) return text
  const id = issueId.trim().toUpperCase()
  const match = writtenIdPattern(id).exec(text)
  if (!match) return text
  const end = match.index + match[0].length
  const truncated = truncateIssueTitle(trimmedTitle)
  const stamp = ` (${truncated})`
  if (text.slice(end).startsWith(stamp)) return text
  return `${text.slice(0, end)}${stamp}${text.slice(end)}`
}

function spokenIssueId(id: string): string | null {
  const match = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(id)
  if (!match) return null
  return `${match[1].toLowerCase()} ${match[2]}`
}

function rewriteIdsForSpeech(value: string): string {
  return value.replace(/\b([A-Z]{2,})-(\d+)/g, (_m, prefix: string, num: string) => `${prefix.toLowerCase()} ${num}`)
}

function normalizeSpokenTitle(title: string): string {
  return collapseWhitespace(rewriteIdsForSpeech(title))
}

/** Cuts at a word boundary only when the normalized title exceeds max; a complete title is returned as is, however short. */
function truncateSpokenTitle(normalized: string, max: number): string {
  let result = normalized
  if (result.length > max) {
    const slice = result.slice(0, max)
    const lastSpace = slice.lastIndexOf(" ")
    result = lastSpace > 0 ? slice.slice(0, lastSpace) : slice
  }
  return result.replace(/[\s,.;:\-–—]+$/, "")
}

/** Spoken form (Decision 7) for TTS utterances; never makes the utterance longer than maxChars (default TTS_UTTERANCE_MAX_CHARS). */
export function withSpokenIssueTitle(
  utterance: string,
  issueId: string,
  title?: string | null,
  maxChars: number = TTS_UTTERANCE_MAX_CHARS,
): string {
  const trimmedTitle = title?.trim()
  if (!trimmedTitle) return utterance

  const id = issueId.trim().toUpperCase()
  const spokenId = spokenIssueId(id)
  if (!spokenId) return utterance

  const alternatives = `${escapeRegExp(spokenId)}|${escapeRegExp(id)}`
  const pattern = new RegExp(`(?<![\\w/-])(?:${alternatives})(?![\\w-])`)
  const match = pattern.exec(utterance)
  if (!match) return utterance

  const end = match.index + match[0].length
  const trailingComma = /^\s\w/.test(utterance.slice(end)) ? "," : ""

  const roomForTitle = maxChars - utterance.length - ", ".length - trailingComma.length
  if (roomForTitle < 10) return utterance

  const normalizedTitle = normalizeSpokenTitle(trimmedTitle)
  const effectiveMax = Math.min(ISSUE_TITLE_MAX_CHARS, roomForTitle)
  const wasCut = normalizedTitle.length > effectiveMax
  const spokenTitle = truncateSpokenTitle(normalizedTitle, effectiveMax)
  // A complete title is kept however short; only a cut-down fragment this
  // small is dropped as not worth speaking (CodeRabbit PAN-6118).
  if (wasCut && spokenTitle.length < 10) return utterance

  const stamp = `, ${spokenTitle}${trailingComma}`
  if (utterance.slice(end).startsWith(stamp)) return utterance

  return `${utterance.slice(0, end)}${stamp}${utterance.slice(end)}`
}
