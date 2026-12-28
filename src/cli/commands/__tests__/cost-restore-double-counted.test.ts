import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const restore = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/costs/double-count-correction.js', () => ({ restoreDoubleCounts: restore }));

import { runRestoreDoubleCounted } from '../cost-restore-double-counted.js';

const FOUND = { sessions: 2, lines: 4, rows: 3, usd: 12.5, missingRows: 0, keptAs: null };
let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); restore.mockReset(); });

describe('pan cost restore-double-counted', () => {
  it('only says what it would put back without --write', async () => {
    restore.mockResolvedValue(FOUND);
    await runRestoreDoubleCounted({ write: false });
    expect(restore).toHaveBeenCalledExactlyOnceWith({ write: false });
    expect(printed.join('\n')).toContain('Would put back 4 cost line(s) and 3 database row(s), $12.50');
    expect(printed.join('\n')).toContain('--write');
  });

  it('puts it back with --write, and fails loudly when a row is missing afterwards', async () => {
    restore.mockResolvedValue({ ...FOUND, keptAs: '/copy.jsonl' });
    await runRestoreDoubleCounted({ write: true });
    expect(printed.join('\n')).toContain('/copy.jsonl');
    restore.mockResolvedValue({ ...FOUND, missingRows: 1, keptAs: '/copy.jsonl' });
    await expect(runRestoreDoubleCounted({ write: true })).rejects.toThrow('1 row(s) could not be put back');
  });

  it('says so when there is nothing', async () => {
    restore.mockResolvedValue({ ...FOUND, lines: 0, rows: 0 });
    await runRestoreDoubleCounted({ write: true });
    expect(printed).toEqual(['Nothing to put back: no cost entry was taken out.']);
  });
});
