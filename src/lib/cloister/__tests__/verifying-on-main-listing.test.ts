import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeptAnswers } from '../../kept-answers.js';
import { UNKNOWN_CHANGES_WAIT_MS } from '../closed-by-reference.js';
import { type ListedIssue, listVerifyingOnMainIssues, resetVerifyingListingForTests, UNANNOUNCED_LISTING_MS } from '../verifying-on-main-listing.js';

const MINUTE = 60_000;
const repos = Array.from({ length: 27 }, (_, n) => ({ owner: 'o', repo: `r${n}`, prefix: `R${n}` }));
const answer = (query: string) => JSON.stringify({ data: Object.fromEntries([...query.matchAll(/(r\d+): repository\(owner: "o", name: "r(\d+)"\)/g)]
  .map(([, alias, n]) => [alias, n === '5' ? null : { issues: { nodes: n === '3' ? [{ number: 7, labels: { nodes: [{ name: 'verifying-on-main' }] } }] : [] } }])) });

describe('listVerifyingOnMainIssues (PAN-7396)', () => {
  let dir: string;
  let kept: KeptAnswers<ListedIssue[]>;
  /** A stop and a start: what was not saved is gone. */
  const restart = async () => {
    await kept?.flush();
    resetVerifyingListingForTests();
    kept = new KeptAnswers('close-out-listings', { path: join(dir, 'kept.json') });
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'listing-'));
    await restart();
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('lists 27 repositories in one request, and then only those that changed', async () => {
    const run = vi.fn(async (query: string) => answer(query));
    const marks = new Map(repos.map(({ repo }) => [`o/${repo}`, 'a']));
    const deps = { repos: () => repos, run, changedAt: (slug: string) => marks.get(slug)!, kept };
    for (let at = 0; at < 14 * MINUTE; at += 5 * MINUTE) {
      expect(await listVerifyingOnMainIssues(at, deps)).toEqual([{ issueId: 'R3-7', labels: ['verifying-on-main'] }]);
    }
    expect(run).toHaveBeenCalledTimes(1);

    marks.set('o/r4', 'b');
    await listVerifyingOnMainIssues(14 * MINUTE, deps);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].match(/repository\(/g)).toHaveLength(1);
  });

  it('lists at once and every 15 minutes where nobody will know what changed', async () => {
    const run = vi.fn(async (query: string) => answer(query));
    const deps = { repos: () => repos, run, changedAt: () => undefined, kept };
    for (let at = 0; at <= UNANNOUNCED_LISTING_MS; at += 5 * MINUTE) await listVerifyingOnMainIssues(at, deps);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps the last list when GitHub does not answer, and asks ever more rarely', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async (query: string) => answer(query));
    const deps = { repos: () => repos, run, changedAt: () => undefined, kept };
    await listVerifyingOnMainIssues(0, deps);
    run.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    for (let at = UNANNOUNCED_LISTING_MS; at <= 195 * MINUTE; at += 5 * MINUTE) expect(await listVerifyingOnMainIssues(at, deps)).toHaveLength(1);
    expect(run.mock.calls.length).toBeLessThanOrEqual(10);
    vi.restoreAllMocks();
  });

  describe('over a restart (PAN-7441)', () => {
    const named = (run: { mock: { calls: string[][] } }) => run.mock.calls.map(([query]) => [...query!.matchAll(/name: "(r\d+)"/g)].map(([, name]) => name));
    const all = repos.map(({ repo }) => repo);
    const readable = repos.filter(({ repo }) => repo !== 'r5');

    it('asks nothing when nothing changed, and names only the repository that did', async () => {
      const run = vi.fn(async (query: string) => answer(query));
      const marks = new Map(readable.map(({ repo }) => [`o/${repo}`, 'a']));
      const deps = () => ({ repos: () => readable, run, changedAt: (slug: string) => marks.get(slug)!, kept });
      const before = await listVerifyingOnMainIssues(0, deps());
      expect(before).toHaveLength(1);
      await restart();
      run.mockClear();
      expect(await listVerifyingOnMainIssues(8 * 60 * MINUTE, deps())).toEqual(before);
      expect(run).not.toHaveBeenCalled();
      await restart();
      marks.set('o/r3', 'b');
      expect(await listVerifyingOnMainIssues(16 * 60 * MINUTE, deps())).toEqual(before);
      expect(named(run)).toEqual([['r3']]);
    });

    it('keeps nothing for a repository without an answer, nor for a request that failed', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const run = vi.fn(async (query: string) => answer(query));
      const deps = () => ({ repos: () => repos, run, changedAt: () => 'a', kept });
      run.mockRejectedValueOnce(new TypeError('fetch failed'));
      await listVerifyingOnMainIssues(0, deps());
      await restart();
      run.mockClear();
      await listVerifyingOnMainIssues(MINUTE, deps());
      expect(named(run)).toEqual([all]);
      await restart();
      run.mockClear();
      await listVerifyingOnMainIssues(2 * MINUTE, deps());
      expect(named(run)).toEqual([['r5']]);
      vi.restoreAllMocks();
    });

    it('waits 15 minutes for a repository nobody knows yet, and lists it when it is known or then', async () => {
      const run = vi.fn(async (query: string) => answer(query));
      const marks = new Map<string, string | null>([['o/r3', null], ['o/r4', null]]);
      const deps = { repos: () => [repos[3]!, repos[4]!], run, changedAt: (slug: string) => marks.get(slug)!, kept };
      for (let at = 0; at < 5 * MINUTE; at += MINUTE) expect(await listVerifyingOnMainIssues(at, deps)).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      marks.set('o/r3', 'a');
      for (let at = 5 * MINUTE; at < UNKNOWN_CHANGES_WAIT_MS; at += MINUTE) expect(await listVerifyingOnMainIssues(at, deps)).toHaveLength(1);
      expect(named(run)).toEqual([['r3']]);
      await listVerifyingOnMainIssues(UNKNOWN_CHANGES_WAIT_MS, deps);
      expect(named(run)).toEqual([['r3'], ['r4']]);
    });
  });
});
