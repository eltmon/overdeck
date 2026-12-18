/**
 * PAN-6523: budget slice checks against the real parseRunBudget/hasLimits/evaluateScope.
 */
import { describe, expect, it } from 'vitest';

import { budgetsSlice } from '../factory-pilot/budgets.js';

describe('budgetsSlice', () => {
  it('holds on exhausted spend or retries, refuses an unknown key, admits under the limit, and admits with empty limits', async () => {
    const outcome = await budgetsSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('budgets');
    expect(outcome.enabled).toEqual([
      { name: 'spend-exhausted-holds', status: 'pass' },
      { name: 'retries-exhausted-holds', status: 'pass' },
      { name: 'unknown-key-unreadable', status: 'pass' },
      { name: 'under-limit-admits', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'empty-limits-no-findings', status: 'pass' }]);
  });
});
