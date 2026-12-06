/**
 * PAN-6195 — where a pending permission prompt is answered.
 *
 * A Claude Code permission prompt is either answered inline, from a card in
 * the conversation view (one click: Allow once / Allow always / Deny), or in
 * the session's terminal, where the operator reads it exactly as Claude Code
 * draws it. The card shows every row the pane drew — its command, its reason,
 * however long or wrapped — so a safety warning, a multi-line command, a
 * heredoc or box drawing no longer send the prompt to the terminal by
 * themselves. Only a prompt the server could not parse in full goes to the
 * terminal: unanswerable, unsigned, clipped (its title scrolled off the top),
 * or with zero detail lines (nothing but the hook's possibly-cut preview).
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
 * 'inline' when the card can show the whole prompt: on screen, signed, not
 * clipped, with at least one detail line. PAN-6195: a safety reason, a long or
 * multi-line command, a heredoc or box drawing no longer send it to the
 * terminal — the card shows every row the pane drew, and the reason, above
 * the answer buttons.
 */
export function permissionPromptView(permission: TerminalPendingPermission): PermissionPromptView {
  if (!permission.answerable || !permission.signature || permission.clipped) return 'terminal';
  if (permission.detailLines.length === 0) return 'terminal';
  return 'inline';
}

/** Identity of one pending permission, for confirmation and notification. */
export function terminalPermissionKey(name: string, permission: TerminalPendingPermission): string {
  return `${name}::${permission.signature ?? `unanswerable:${permission.agentKey ?? 'unknown'}`}`;
}
