/** Where a pending permission prompt is answered (PAN-6195): the rule lives in `packages/contracts/src/needs-you-input.ts`. */
import type { TerminalPendingPermission } from '@overdeck/contracts';

export { permissionPromptView, type PermissionPromptView, type TerminalPendingPermission, type TerminalPermissionChoice } from '@overdeck/contracts';

/** Identity of one pending permission, for confirmation and notification. */
export function terminalPermissionKey(name: string, permission: TerminalPendingPermission): string {
  return `${name}::${permission.signature ?? `unanswerable:${permission.agentKey ?? 'unknown'}`}`;
}
