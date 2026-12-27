/**
 * PAN-6523: channels slice checks against the real decodeDelegation and
 * IntegrationLedgerStore.
 */
import { describe, expect, it } from 'vitest';

import { channelsSlice } from '../factory-pilot/channels.js';

describe('channelsSlice', () => {
  it('decodes a Slack mention, dedupes and namespaces the ledger key, rejects spoofing and cross-install, keeps the audit on release, and reports the machine handler it does not run', async () => {
    const outcome = await channelsSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('channels');
    expect(outcome.enabled).toEqual([
      { name: 'slack-start-decodes', status: 'pass' },
      { name: 'redelivery-is-duplicate', status: 'pass' },
      { name: 'same-event-id-other-provider-is-distinct', status: 'pass' },
      { name: 'spoofed-actor-rejected', status: 'pass' },
      { name: 'cross-install-rejected', status: 'pass' },
      { name: 'release-keeps-audit', status: 'pass' },
      { name: 'slack-machine-handler', status: 'pending', detail: 'machine-side handler not run by this slice' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'no-capabilities-dashboard', status: 'pass' }]);
  });
});
