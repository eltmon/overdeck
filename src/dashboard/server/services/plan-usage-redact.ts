/**
 * PAN-6054 (D-16): plan-usage email redaction, kept out of
 * plan-usage-service.ts (file-size ceiling). The service publishes only
 * redacted snapshots, so the read model, its events and every route are
 * email-free.
 */
import type { PlanUsageSnapshot } from '@overdeck/contracts';

/**
 * Email-shaped text. The local part stops at a hyphen because CLIProxy names
 * its own logins `<provider>-<id>-<email>.json`, and the id must survive so
 * accounts stay distinct.
 */
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*?\.[A-Za-z]{2,}(?=\.json$|$|[^A-Za-z0-9.-])/g;

export function maskEmails(text: string): string {
  return text.replace(EMAIL_IN_TEXT, '•••');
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
      accounts: provider.accounts.map((account) => ({
        ...account,
        key: maskEmails(account.key),
        label: maskEmails(account.label),
        email: null,
      })),
    })),
  };
}
