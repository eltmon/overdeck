/**
 * PAN-6395 D-2, D-19: `peekPullRequestIssueIds` answers from the last settled
 * PR listing with no I/O.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  findProjectByPath: vi.fn(),
  execFileAsync: vi.fn(),
}));

vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: mocks.findProjectByPath,
}));
vi.mock('node:child_process', () => {
  function execFile(): void {
    throw new Error('execFile callback form is not used in pr-listing-peek tests');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.execFileAsync;
  return { execFile };
});

import { peekPullRequestIssueIds, readRepoPullRequests } from '../pr-listing.js';

const OPEN_ROWS = [
  { number: 12, state: 'OPEN', mergedAt: null, headRefName: 'feature/pan-2', isCrossRepository: false },
  { number: 13, state: 'OPEN', mergedAt: null, headRefName: 'feature/pan-3', isCrossRepository: false },
  { number: 14, state: 'OPEN', mergedAt: null, headRefName: 'strike/pan-4', isCrossRepository: false },
];
const CLOSED_ROWS = [
  { number: 10, state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z', headRefName: 'feature/pan-1', isCrossRepository: false },
  { number: 11, state: 'MERGED', mergedAt: '2026-12-02T00:00:00Z', headRefName: 'feature/pan-2', isCrossRepository: false },
  { number: 9, state: 'CLOSED', mergedAt: null, headRefName: 'feature/pan-5', isCrossRepository: false },
];

describe('peekPullRequestIssueIds (PAN-6395)', () => {
  beforeEach(() => {
    mocks.runGh.mockReset().mockImplementation(async (args: string[]) => {
      const state = args[args.indexOf('--state') + 1];
      return { stdout: JSON.stringify(state === 'open' ? OPEN_ROWS : CLOSED_ROWS) };
    });
    mocks.findProjectByPath.mockReset().mockReturnValue(null);
    mocks.execFileAsync.mockReset().mockImplementation(async (_file: string, args: string[]) => {
      if (!args.includes('get-url')) return { stdout: 'origin\n', stderr: '' };
      return { stdout: 'git@github.com:eltmon/overdeck.git\n', stderr: '' };
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads merged and open feature-branch ids from the settled listing', async () => {
    await readRepoPullRequests('/repo-peek');
    const calls = mocks.runGh.mock.calls.length;

    const peek = peekPullRequestIssueIds('/repo-peek');

    expect(peek).not.toBeNull();
    expect([...peek!.merged]).toEqual(['PAN-1']);
    expect([...peek!.open].sort()).toEqual(['PAN-2', 'PAN-3']);
    expect(peek!.merged.has('PAN-2')).toBe(false);
    expect(peek!.open.has('PAN-4')).toBe(false);
    expect(peek!.merged.has('PAN-5')).toBe(false);
    expect(mocks.runGh.mock.calls.length).toBe(calls);
  });

  it('returns null with no settled listing and makes no gh call', () => {
    mocks.runGh.mockClear();
    expect(peekPullRequestIssueIds('/other')).toBeNull();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});
