/**
 * What a vault on overdeck.ai says when it refuses (PAN-4297 WI-4). The texts are here, and not in the
 * commands, because a refusal also reaches the dashboard and the record of a skipped code snapshot.
 */
import { HOSTED_VAULT_BACKEND } from './hosted-wire.js';
import { VaultRefusedError } from './types.js';

export type Refusal =
  | { code: 'signed-out' | 'access-ended' | 'ref-limit' | 'vault-gone' }
  | { code: 'object-too-large'; maxBytes: number }
  | { code: 'quota'; usedBytes: number; capBytes: number }
  | { code: 'machine-limit'; max: number }
  | { code: 'request-limit'; retryAfterS: number };

export const ACCOUNT_PAGE_URL = 'https://account.overdeck.ai/account';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A wait in its largest whole unit, rounded up. */
function formatWait(seconds: number): string {
  const [count, unit] =
    seconds > 86_400 ? [seconds / 86_400, 'day'] : seconds >= 3600 ? [seconds / 3600, 'hour'] : [Math.max(1, seconds / 60), 'minute'];
  const whole = Math.ceil(count);
  return `${whole} ${unit}${whole === 1 ? '' : 's'}`;
}

function textOf(refused: Refusal): string {
  switch (refused.code) {
    case 'quota':
      return `Your vault on overdeck.ai is full (${formatBytes(refused.usedBytes)} of ${formatBytes(refused.capBytes)}). Nothing was deleted, and new conversations stay only on this computer. For more space see ${ACCOUNT_PAGE_URL}, or move the vault with pan vault migrate.`;
    case 'machine-limit':
      return `${refused.max} computers already save to this vault. This one can still read it. Remove a computer at ${ACCOUNT_PAGE_URL}, then run pan vault sync.`;
    case 'request-limit':
      return `This vault has used up its requests on overdeck.ai for now. Nothing was deleted, and saving goes on by itself after ${formatWait(refused.retryAfterS)}.`;
    case 'ref-limit':
      return 'This vault holds too many conversations for its plan. Nothing was deleted, and new conversations stay only on this computer.';
    case 'object-too-large':
      return `A part of this conversation is larger than overdeck.ai takes (${formatBytes(refused.maxBytes)}). What is new in it stays only on this computer.`;
    case 'signed-out':
      return 'This computer is not signed in to overdeck.ai. Run: pan account login';
    case 'access-ended':
      return 'Your access to overdeck.ai has ended. See: pan account status';
    case 'vault-gone':
      return `The vault on overdeck.ai is empty now. To start again with this computer's key, run: pan vault setup ${HOSTED_VAULT_BACKEND}`;
  }
}

export function refusal(refused: Refusal): VaultRefusedError {
  return new VaultRefusedError(refused.code, textOf(refused));
}
