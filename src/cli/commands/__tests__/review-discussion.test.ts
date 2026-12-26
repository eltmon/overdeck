/** PAN-7309: `pan review discussion` prints what the dashboard filtered, and never reads as "no comments". */
import { describe, expect, it, vi } from 'vitest';

import { reviewDiscussionText, type ReviewDiscussionDeps } from '../review-discussion.js';

const deps = (response: () => Promise<Response>): ReviewDiscussionDeps & { fetch: ReturnType<typeof vi.fn> } => ({
  fetch: vi.fn(response), originRepository: async () => 'eltmon/overdeck',
  issueRepository: async (id) => (id === 'PAN-5' ? { repository: 'eltmon/overdeck', number: 5 } : null),
});
const json = (body: object, status = 200) => async () => new Response(JSON.stringify(body), { status });

describe('pan review discussion (PAN-7309)', () => {
  it.each([
    ['5', undefined, 'eltmon/overdeck/5'], ['#5', 'eltmon/krux', 'eltmon/krux/5'], ['PAN-5', undefined, 'eltmon/overdeck/5'],
    ['https://github.com/eltmon/okf/pull/8#issuecomment-1', undefined, 'eltmon/okf/8'], ['https://github.com/eltmon/okf/issues/8', undefined, 'eltmon/okf/8'],
  ])('reads %s (--repo %s)', async (ref, repo, path) => {
    const d = deps(json({ text: 'the text' }));
    expect(await reviewDiscussionText(ref, repo, d)).toBe('the text');
    expect(d.fetch).toHaveBeenCalledWith(`/api/github/discussions/${path}`);
  });

  it('says that the text could not be read, instead of showing nothing', async () => {
    await expect(reviewDiscussionText('5', undefined, deps(json({ error: 'github-unavailable', message: 'HTTP 502' }, 503)))).rejects.toThrow('could not be read (HTTP 502). Judge the code alone.');
    await expect(reviewDiscussionText('5', undefined, deps(async () => { throw new Error('ECONNREFUSED'); }))).rejects.toThrow('The dashboard did not answer');
    await expect(reviewDiscussionText('5', undefined, deps(json({ error: 'unknown-discussion' }, 404)))).rejects.toThrow('was not found');
  });

  it('refuses what names no issue', async () => {
    await expect(reviewDiscussionText('nonsense', undefined, deps(json({})))).rejects.toThrow('not a GitHub issue');
    await expect(reviewDiscussionText('5', '../x', deps(json({})))).rejects.toThrow('--repo must be');
  });
});
