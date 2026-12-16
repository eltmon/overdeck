/**
 * PAN-6523: Jira slice checks against the real deliverJira/delegateJira entry points.
 */
import { describe, expect, it } from 'vitest';

import { jiraSlice } from '../factory-pilot/jira.js';

describe('jiraSlice', () => {
  it('starts a label once, treats a redelivery as a duplicate, reports a wrong prefix as unproven and a denied actor as dashboard-only, and reports a non-Jira project as gone', async () => {
    const outcome = await jiraSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('jira');
    expect(outcome.enabled).toEqual([
      { name: 'label-starts-once', status: 'pass' },
      { name: 'redelivery-is-duplicate', status: 'pass' },
      { name: 'wrong-prefix-unproven', status: 'pass' },
      { name: 'actor-not-allowed-dashboard', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'not-jira-target-gone', status: 'pass' }]);
    expect(outcome.sideEffects['launches']).toBe(1);
  });
});
