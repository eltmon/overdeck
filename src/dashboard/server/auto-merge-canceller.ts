/**
 * PAN-7352: the name `pending_auto_merges.cancelled_by` records for a cancel.
 *
 * `pan merge cancel` always sends the internal token, whoever runs it, so for
 * the operator's own credentials the name comes from the `x-overdeck-sender`
 * header the CLI sets. The header is only a label: it grants nothing, and it is
 * not read for a caller whose credential already names it. `actorForSender` is
 * not used here, because it answers `operator` for every conversation, the
 * Flywheel included.
 */
import { isOperatorSender } from '../../lib/terminal-backends/prompt-guard.js';
import { messageCallerFromCredential } from './message-caller.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

const SENDER_ID = /^[A-Za-z0-9._:/-]{1,200}$/;

export function autoMergeCanceller(credential: DashboardCredential | null, sender: string | undefined): string {
  const own = messageCallerFromCredential(credential);
  if (!own.ok) return 'unknown agent';
  if (!isOperatorSender(own.caller.sender)) return own.caller.sender.id;
  // An operator shell speaks as `conv-operator-<pid>` (`senderFromEnv`).
  if (!sender || sender.startsWith('conv-operator-') || !SENDER_ID.test(sender)) return 'operator';
  return sender;
}
