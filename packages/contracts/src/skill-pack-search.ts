// Pack search (PAN-6152): one rule for every surface that searches skill
// packs — the Skills page, Available packs, the Add skills field and the
// `?q=` filter on GET /api/skills/packs/available.

export interface PackSearchFields {
  id: string
  displayName?: string | null
  author?: string | null
  aliases?: ReadonlyArray<string> | null
  /** Display-only: never matched, so a common word in a summary does not expand a whole pack. */
  summary?: string | null
}

/** The trimmed, lowercased needle; '' means "no search". */
export function packSearchNeedle(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * True when `needle` (already from packSearchNeedle) is a substring of the pack's id, displayName,
 * author or an alias, compared lowercased. An empty needle never matches.
 */
export function packMetadataMatches(pack: PackSearchFields, needle: string): boolean {
  if (!needle) return false
  const fields = [pack.id, pack.displayName, pack.author, ...(pack.aliases ?? [])]
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle))
}
