/** PAN-8432 — what a permission prompt says: the toast shows and speaks it, or the announcer speaks it. */
import { permissionPromptView, terminalPermissionKey, type TerminalPendingPermission } from './permissionPromptView';

const SPOKEN_COMMAND_CHARS = 200;

/** One prompt, for the announcer. `since` makes the same command, asked again later, a new event. */
export function permissionAnnounceKey(name: string, permission: TerminalPendingPermission): string {
  return `${terminalPermissionKey(name, permission)}::${permission.since}`;
}

/** The command and the reason in one line. A long command is cut, and the text says so. */
export function permissionDetail(permission: TerminalPendingPermission): string {
  if (permissionPromptView(permission) === 'terminal') return 'Read the command in the terminal.';
  const command = permission.detailLines.join(' ').replace(/\s+/g, ' ').trim();
  const spoken = command.length > SPOKEN_COMMAND_CHARS
    // Never end in the middle of a surrogate pair.
    ? `${command.slice(0, SPOKEN_COMMAND_CHARS).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}… Shortened: read the whole command before you answer.`
    : command;
  return [spoken, permission.reason].filter(Boolean).join(' · ');
}
