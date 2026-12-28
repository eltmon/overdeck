/** PAN-7656: one piece of a list of issues. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const meter = vi.hoisted(() => ({ page: vi.fn(async () => {}), failure: vi.fn(async () => {}) }));
vi.mock('../../../../lib/github-quota/rest-meter.js', () => ({ recordOctokitPage: meter.page, recordOctokitFailure: meter.failure }));

import { fetchGitHubIssuePiece } from '../github-issue-pages.js';

const issue = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [], html_url: '', created_at: '2026-12-01T00:00:00Z', updated_at: `2026-12-02T00:00:${String(number % 60).padStart(2, '0')}Z`, closed_at: null, ...extra });
const asker = { owner: 'o', repo: 'r', issuePrefix: 'R', onRateLimit: vi.fn() };

/** `paginate` as Octokit runs it: page after page until `done` is called. */
const octokitWith = (pages: unknown[][]) => {
  const asked: Array<Record<string, unknown>> = [];
  const paginate = async (_: unknown, params: Record<string, unknown>, map: (response: unknown, done: () => void) => unknown[]) => {
    const rows: unknown[] = [];
    let isDone = false;
    for (const data of pages) {
      asked.push(params);
      rows.push(...map({ data, headers: { etag: 'e1', 'x-ratelimit-remaining': '4990', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1790000000' } }, () => { isDone = true; }));
      if (isDone) break;
    }
    return rows;
  };
  return { asked, octokit: { issues: { listForRepo: vi.fn() }, paginate } as never };
};

beforeEach(() => { asker.onRateLimit.mockReset(); });
afterEach(() => { vi.clearAllMocks(); });

describe('fetchGitHubIssuePiece', () => {
  it('sends one request and no more, the oldest change first, and pull requests count for the position', async () => {
    const first = Array.from({ length: 100 }, (_, index) => issue(index + 1, index < 50 ? { pull_request: {} } : {}));
    const { asked, octokit } = octokitWith([first, [issue(200)]]);
    const piece = await fetchGitHubIssuePiece(octokit, asker, { list: 'all', since: '2026-12-01T00:00:00Z', page: 1 });
    expect(asked).toEqual([{ owner: 'o', repo: 'r', state: 'all', since: '2026-12-01T00:00:00Z', per_page: 100, sort: 'updated', direction: 'asc' }]);
    expect(piece).toMatchObject({ isFull: true, etag: 'e1', closed: [] });
    expect([piece!.open.length, piece!.numbers.length, piece!.updated.length]).toEqual([50, 50, 100]);
    expect(meter.page).toHaveBeenCalledTimes(1);
    expect(asker.onRateLimit).toHaveBeenCalledWith(expect.objectContaining({ remaining: 4990, total: 5000 }));
  });

  it('asks for a later page only when it is told, and says when a list ends', async () => {
    const { asked, octokit } = octokitWith([[issue(1), issue(2, { state: 'closed' })]]);
    const piece = await fetchGitHubIssuePiece(octokit, asker, { list: 'open', page: 3, etag: 'old' });
    expect(asked[0]).toMatchObject({ page: 3, headers: { 'If-None-Match': 'old' } });
    expect(asked[0]).not.toHaveProperty('since');
    expect(piece).toMatchObject({ isFull: false, open: [{ identifier: 'R-1' }], closed: [{ identifier: 'R-2' }] });
  });

  it('asks for the newest open ones the other way round (PAN-7690)', async () => {
    const { asked, octokit } = octokitWith([[issue(7)]]);
    await fetchGitHubIssuePiece(octokit, asker, { list: 'newest', page: 1 });
    expect(asked).toEqual([{ owner: 'o', repo: 'r', state: 'open', per_page: 100, sort: 'updated', direction: 'desc' }]);
  });

  it('null for "nothing changed", and any other failure is thrown and counted', async () => {
    const failing = (status: number) => ({ issues: { listForRepo: vi.fn() }, paginate: async () => { throw Object.assign(new Error('x'), { status }); } }) as never;
    expect(await fetchGitHubIssuePiece(failing(304), asker, { list: 'all', page: 1 })).toBeNull();
    await expect(fetchGitHubIssuePiece(failing(502), asker, { list: 'all', page: 1 })).rejects.toThrow('x');
    expect(meter.failure).toHaveBeenCalledTimes(1);
  });
});
