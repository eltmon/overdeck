import { describe, expect, it } from 'vitest';

import { renderUsageTemplate } from '../usageTemplate';
import { NOW, account, deepseekProvider, provider, s2Provider, win } from './fixtures';

// PAN-6055 WI-22: the chip text template (O13, D-11).

const EXAMPLE = '{provider}[ | 5h: {5h} ({5h.reset})][ | 7d: {7d}][ | Fable: {fable}][ | 30d: {30d}]';

const CLAUDE = provider('claude', [account({
  key: 'claude:native', plan: 'Max 20x',
  windows: [
    win({ id: 'session', usedPercent: 42 }, 234),
    win({ id: 'weekly', usedPercent: 18 }, 3 * 1440),
    win({ id: 'scoped:fable', usedPercent: 7, modelScope: 'Fable' }, 3 * 1440),
  ],
})]);

describe('renderUsageTemplate', () => {
  it('renders the example, dropping the group whose window is missing', () => {
    expect(renderUsageTemplate(EXAMPLE, CLAUDE, 'used', NOW)).toBe('Claude | 5h: 42% (3h 54m) | 7d: 18% | Fable: 7%');
  });

  it('follows the Remaining unit', () => {
    expect(renderUsageTemplate(EXAMPLE, CLAUDE, 'left', NOW)).toContain('5h: 58%');
  });

  it('renders pool buckets', () => {
    const copilot = s2Provider('copilot', 'Copilot', [account({
      key: 'copilot:native',
      windows: [win({ id: 'pool:chat', kind: 'pool', label: 'Chat', shortLabel: 'Chat', usedPercent: 0, windowMinutes: null })],
    })]);
    expect(renderUsageTemplate('{buckets}', copilot, 'used', NOW)).toBe('Chat 0%');
  });

  it('renders plan, balances, a 24-hour reset time, and empty for unknown placeholders', () => {
    expect(renderUsageTemplate('{plan} {nope}', CLAUDE, 'used', NOW)).toBe('Max 20x ');
    expect(renderUsageTemplate('{balance}', deepseekProvider(), 'used', NOW)).toBe('¥110.00 · $4.20');
    expect(renderUsageTemplate('{5h.resetAt}', CLAUDE, 'used', NOW)).toMatch(/^\d{2}:\d{2}$/);
    expect(renderUsageTemplate('', CLAUDE, 'used', NOW)).toBe('');
  });
});
