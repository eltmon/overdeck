/**
 * The key-hint footer harness menus draw ("Enter to confirm · Esc to cancel").
 * A leaf, so the choice-menu and permission-prompt parsers can both use it and
 * the choice-menu guard can consult the permission parser (PAN-7057).
 */

/**
 * PAN-3068 shape — key/action pairs separated by "·". Every segment must open
 * with a key name, so real post-answer output never qualifies.
 */
export function looksLikeHarnessFooterHint(line: string): boolean {
  const segments = line.split('·').map((s) => s.trim()).filter(Boolean)
  if (segments.length === 0) return false
  return segments.every(
    (segment) =>
      /^(?:esc(?:ape)?|tab|enter|return|space|backspace|shift\+\S+|ctrl\+\S+|alt\+\S+|\?)\b/i.test(segment)
      || /^press\s+\S+/i.test(segment),
  )
}
