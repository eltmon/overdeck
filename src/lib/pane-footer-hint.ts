/**
 * The key-hint footer harness menus draw ("Enter to confirm · Esc to cancel").
 * A leaf, so the choice-menu and permission-prompt parsers can both use it and
 * the choice-menu guard can consult the permission parser (PAN-7057).
 *
 * The leaf also knows the other line those menus can have below them: the
 * border that carries a named session's name (PAN-7875).
 */

/**
 * PAN-7875: whether `line` is the border Claude Code draws a session's name
 * (`--name`) into, below a prompt. The rule characters before the name shrink
 * with the pane, down to none, and the name can hold any text. The pattern is
 * loose, so pass only the last non-blank line of a pane, without ANSI codes and
 * trailing blanks.
 */
export function isNamedSessionBorder(line: string): boolean {
  return /^─* \S.* ─$/.test(line)
}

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
