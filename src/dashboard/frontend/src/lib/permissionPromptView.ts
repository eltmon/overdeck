/**
 * PAN-6014 — where a pending permission prompt is answered.
 *
 * A Claude Code permission prompt is either answered inline, from a card in
 * the conversation view (one click: Allow once / Allow always / Deny), or in
 * the session's terminal, where the operator reads it exactly as Claude Code
 * draws it. The inline card shows the server's parse of the pane
 * (`detailLines`, `inputPreview`); that parse is only trustworthy for a short,
 * whole prompt. Everything else — a clipped prompt, a long or wrapped command,
 * box-drawing output, a safety warning such as "Dangerous rm operation …" —
 * goes to the terminal, so the operator never decides on a mangled copy.
 *
 * An agent's prompt is never parsed (only a `tool_permission` flag reaches
 * the dashboard), so an agent always answers in the terminal.
 */

export type TerminalPermissionChoice = 'allow-once' | 'allow-always' | 'deny';

/** Mirror of the server's `PendingPermission` (src/lib/overdeck/conversation-permission.ts). */
export interface TerminalPendingPermission {
  signature: string | null;
  answerable: boolean;
  agentLabel: string;
  agentKey: string | null;
  toolName: string | null;
  header: string | null;
  clipped: boolean;
  inputPreview: string | null;
  detailLines: string[];
  reason: string | null;
  options: Array<{ choice: TerminalPermissionChoice; label: string }>;
  since: string;
}

export type PermissionPromptView = 'inline' | 'terminal';

/**
 * The most detail lines an inline prompt may have: its command (one line) and
 * the one-line description Claude Code prints under it. Any further line is a
 * multi-line command or a note Claude Code added — a safety check the parser
 * may not recognise — so the prompt goes to the terminal.
 */
export const INLINE_PERMISSION_MAX_LINES = 2;
/** A line longer than this has wrapped on the pane, so its parse is unreliable. */
export const INLINE_PERMISSION_MAX_LINE_CHARS = 120;
/**
 * The hook's input preview is cut at this many characters
 * (`PERMISSION_INPUT_PREVIEW_CHARS`, src/dashboard/server/routes/hooks.ts);
 * a preview this long may be cut off, so its command is never shown inline.
 */
export const PERMISSION_INPUT_PREVIEW_MAX_CHARS = 200;
/** A heredoc (`cat <<EOF`, `<<-'END'`): its body follows on later lines, so it is read in the terminal. */
const HEREDOC = /<<-?\s*['"]?[A-Za-z_]/;
/** U+2500–U+257F: the rules and frames Claude Code and most TUIs draw. */
const BOX_DRAWING = /[\u2500-\u257F]/;
/**
 * Words of a safety or warning note, recognised by the parser as `reason` or
 * not: "Claude Code can't be sure it read this command the way the shell will,
 * so it can't rule out a dangerous removal", "Dangerous rm operation", …
 */
const SAFETY_TEXT = /\b(?:can't|cannot|can not|won't|unsafe|danger(?:ous)?|warning|caution|risk(?:y)?)\b/i;

/** 'inline' when the parsed prompt is short and whole enough to answer from a card; else 'terminal'. */
export function permissionPromptView(permission: TerminalPendingPermission): PermissionPromptView {
  if (!permission.answerable || !permission.signature || permission.clipped) return 'terminal';
  // A safety warning ("Dangerous rm operation …", "can't rule out a dangerous removal") is read in full context.
  if (permission.reason) return 'terminal';
  // The card shows the pane's own lines; with none, it would have only the hook's (possibly cut) preview.
  if (permission.detailLines.length === 0 || permission.detailLines.length > INLINE_PERMISSION_MAX_LINES) return 'terminal';
  const preview = permission.inputPreview;
  if (preview && (preview.includes('\n') || preview.length >= PERMISSION_INPUT_PREVIEW_MAX_CHARS)) return 'terminal';
  if (permission.detailLines.some((line) =>
    line.length > INLINE_PERMISSION_MAX_LINE_CHARS || BOX_DRAWING.test(line) || SAFETY_TEXT.test(line) || HEREDOC.test(line))) return 'terminal';
  return 'inline';
}

/** Identity of one pending permission, for confirmation and notification. */
export function terminalPermissionKey(name: string, permission: TerminalPendingPermission): string {
  return `${name}::${permission.signature ?? `unanswerable:${permission.agentKey ?? 'unknown'}`}`;
}
