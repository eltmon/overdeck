import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listVerifyingOnMainIssues, resetVerifyingListingForTests, UNANNOUNCED_LISTING_MS } from '../verifying-on-main-listing.js';

const MINUTE = 60_000;
const repos = Array.from({ length: 27 }, (_, n) => ({ owner: 'o', repo: `r${n}`, prefix: `R${n}` }));
const answer = (query: string) => JSON.stringify({ data: Object.fromEntries([...query.matchAll(/(r\d+): repository\(owner: "o", name: "r(\d+)"\)/g)]
  .map(([, alias, n]) => [alias, n === '5' ? null : { issues: { nodes: n === '3' ? [{ number: 7, labels: { nodes: [{ name: 'verifying-on-main' }] } }] : [] } }])) });

describe('listVerifyingOnMainIssues (PAN-7396)', () => {
  beforeEach(resetVerifyingListingForTests);

  it('lists 27 repositories in one request, and then only those that changed', async () => {
    const run = vi.fn(async (query: string) => answer(query));
    const marks = new Map(repos.map(({ repo }) => [`o/${repo}`, 'a']));
    const deps = { repos: () => repos, run, changedAt: (slug: string) => marks.get(slug)! };
    for (let at = 0; at < 14 * MINUTE; at += 5 * MINUTE) {
      expect(await listVerifyingOnMainIssues(at, deps)).toEqual([{ issueId: 'R3-7', labels: ['verifying-on-main'] }]);
    }
    expect(run).toHaveBeenCalledTimes(1);

    marks.set('o/r4', 'b');
    await listVerifyingOnMainIssues(14 * MINUTE, deps);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].match(/repository\(/g)).toHaveLength(1);
  });

  it('lists every 15 minutes while nobody knows what changed', async () => {
    const run = vi.fn(async (query: string) => answer(query));
    const deps = { repos: () => repos, run, changedAt: () => null };
    for (let at = 0; at <= UNANNOUNCED_LISTING_MS; at += 5 * MINUTE) await listVerifyingOnMainIssues(at, deps);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps the last list when GitHub does not answer, and asks ever more rarely', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async (query: string) => answer(query));
    const deps = { repos: () => repos, run, changedAt: () => null };
    await listVerifyingOnMainIssues(0, deps);
    run.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    for (let at = UNANNOUNCED_LISTING_MS; at <= 195 * MINUTE; at += 5 * MINUTE) expect(await listVerifyingOnMainIssues(at, deps)).toHaveLength(1);
    expect(run.mock.calls.length).toBeLessThanOrEqual(10);
    vi.restoreAllMocks();
  });
});
