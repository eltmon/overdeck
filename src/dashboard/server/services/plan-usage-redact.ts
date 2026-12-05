/**
 * PAN-6054 (D-16): plan-usage email redaction, kept out of
 * plan-usage-service.ts (file-size ceiling). The service publishes only
 * redacted snapshots, so the read model, its events and every route are
 * email-free.
 */
import { createHash } from 'node:crypto';

import type { PlanUsageSnapshot } from '@overdeck/contracts';

/** Token boundaries in account keys and labels: whitespace, `/` and `:` (keys are `<provider>:pool:<file>`). */
const TOKEN_BOUNDARY = /([\s/:]+)/;

/**
 * Fail closed: any token that contains `@` is replaced whole by `•••` and a
 * short hash of the token, whatever surrounds the email (a suffix after the
 * domain, a hyphenated local part, or a plain address). The hash keeps
 * different accounts' keys distinct and the same input always masks the same
 * way, so `activeAccountKey` still matches its account's key.
 */
export function maskEmails(text: string): string {
  return text
    .split(TOKEN_BOUNDARY)
    .map((part) => (part.includes('@') ? `•••${createHash('sha256').update(part).digest('hex').slice(0, 8)}` : part))
    .join('');
}

/** Every string in `value`, at any depth, through maskEmails; other values unchanged. */
function maskDeep<T>(value: T): T {
  if (typeof value === 'string') return maskEmails(value) as T;
  if (Array.isArray(value)) return value.map((entry) => maskDeep(entry)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, maskDeep(entry)])) as T;
  }
  return value;
}

/**
 * A copy for HTTP and MCP with no account email in it (D-16): `email` is
 * null, and email-shaped text anywhere else is masked (PAN-6055: fail closed).
 * Every string field — keys, labels, plans, window ids, labels and groups,
 * provider names, errors — goes through the same rule, because hub file
 * names, HTTP quota sources and provider plan text are upstream free text
 * that may carry a login. Keys and `activeAccountKey` mask the same way, so
 * they still match.
 */
export function redactSnapshotEmails(snapshot: PlanUsageSnapshot): PlanUsageSnapshot {
  const masked = maskDeep(snapshot);
  return {
    ...masked,
    providers: masked.providers.map((provider) => ({
      ...provider,
      accounts: provider.accounts.map((account) => ({ ...account, email: null })),
    })),
  };
}
