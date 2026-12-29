import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const remove = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/costs/late-usage.js', () => ({ removeLateUsage: remove }));

import { runRemoveLateUsage } from '../cost-remove-late-usage.js';

let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); remove.mockReset(); });

describe('pan cost remove-late-usage', () => {
  it('only says what it would take out without --write', async () => {
    remove.mockResolvedValue({ entries: 3, usd: 12.5 });
    await runRemoveLateUsage({ write: false });
    expect(remove).toHaveBeenCalledExactlyOnceWith({ write: false });
    expect(printed.join('\n')).toContain('Would take out 3 cost entries, $12.50');
    expect(printed.join('\n')).toContain('--write');
  });

  it('takes it out with --write', async () => {
    remove.mockResolvedValue({ entries: 3, usd: 12.5 });
    await runRemoveLateUsage({ write: true });
    expect(remove).toHaveBeenCalledExactlyOnceWith({ write: true });
    expect(printed.join('\n')).toContain('Took out 3 cost entries, $12.50');
  });

  it('says so when there is nothing', async () => {
    remove.mockResolvedValue({ entries: 0, usd: 0 });
    await runRemoveLateUsage({ write: true });
    expect(printed).toEqual(['Nothing to take out: no usage of subagents was added afterwards.']);
  });
});
