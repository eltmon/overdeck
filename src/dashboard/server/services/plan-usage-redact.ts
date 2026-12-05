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

/**
 * A copy for HTTP and MCP with no account email in it (D-16): `email` is
 * null, and email-shaped text in pool-account keys and labels (taken from
 * CLIProxy auth file names) is masked, `activeAccountKey` with the same rule.
 */
export function redactSnapshotEmails(snapshot: PlanUsageSnapshot): PlanUsageSnapshot {
  return {
    ...snapshot,
    providers: snapshot.providers.map((provider) => ({
      ...provider,
      activeAccountKey: provider.activeAccountKey === null ? null : maskEmails(provider.activeAccountKey),
      preferredAccountKey: provider.preferredAccountKey === null ? null : maskEmails(provider.preferredAccountKey),
      accounts: provider.accounts.map((account) => ({
        ...account,
        key: maskEmails(account.key),
        label: maskEmails(account.label),
        email: null,
      })),
    })),
  };
}
