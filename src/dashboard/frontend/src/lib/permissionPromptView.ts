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

/** More detail lines than this is a prompt the card can't show whole. */
export const INLINE_PERMISSION_MAX_LINES = 4;
/** A line longer than this has wrapped on the pane, so its parse is unreliable. */
export const INLINE_PERMISSION_MAX_LINE_CHARS = 120;
/** U+2500–U+257F: the rules and frames Claude Code and most TUIs draw. */
const BOX_DRAWING = /[─-╿]/;

/** 'inline' when the parsed prompt is short and whole enough to answer from a card; else 'terminal'. */
export function permissionPromptView(permission: TerminalPendingPermission): PermissionPromptView {
  if (!permission.answerable || !permission.signature || permission.clipped) return 'terminal';
  // A safety warning ("Dangerous rm operation …", "cannot be auto-allowed") is read in full context.
  if (permission.reason) return 'terminal';
  if (permission.detailLines.length > INLINE_PERMISSION_MAX_LINES) return 'terminal';
  const lines = [...permission.detailLines, ...(permission.inputPreview?.split('\n') ?? [])];
  if (lines.some((line) => line.length > INLINE_PERMISSION_MAX_LINE_CHARS || BOX_DRAWING.test(line))) return 'terminal';
  return 'inline';
}

/** Identity of one pending permission, for confirmation and notification. */
export function terminalPermissionKey(name: string, permission: TerminalPendingPermission): string {
  return `${name}::${permission.signature ?? `unanswerable:${permission.agentKey ?? 'unknown'}`}`;
}
