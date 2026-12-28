import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDeferred } from '../../github-state/deferred.js';
import { KeptAnswers } from '../../kept-answers.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { UNKNOWN_CHANGES_WAIT_MS } from '../closed-by-reference.js';
import { CLOSED_BY_MERGE_MAX_MS, knowsWaitingIssues, type ListedIssue, listVerifyingOnMainIssues, resetVerifyingListingForTests, UNANNOUNCED_LISTING_MS } from '../verifying-on-main-listing.js';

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

  it.each([['known', 'b'], ['not announced', undefined]])('does not list a repository that rests, whose list stands, until it wakes up; its changes are %s (PAN-7684)', async (_, later) => {
    const run = vi.fn(async (query: string) => answer(query));
    let mark: string | undefined = later && 'a';
    const deps = { repos: () => repos.slice(3, 5), run, changedAt: () => mark, kept };
    await listVerifyingOnMainIssues(0, deps);
    mark = later;
    try {
      setResting({ projects: [], repositories: ['O/r3'], linear: false }, 24 * 60 * 60_000);
      for (let at = 20 * MINUTE; at < 120 * MINUTE; at += 20 * MINUTE) {
        expect(await listVerifyingOnMainIssues(at, deps)).toEqual([{ issueId: 'R3-7', labels: ['verifying-on-main'] }]);
      }
      expect(run.mock.calls.slice(1).length).toBeGreaterThan(0);
      expect(run.mock.calls.slice(1).join()).not.toContain('"r3"');
    } finally {
      setResting(NOTHING_RESTS, 0);
    }
    run.mockClear();
    await listVerifyingOnMainIssues(120 * MINUTE, deps);
    expect(run.mock.calls.join()).toContain('"r3"');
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

  describe('closed tickets (PAN-7611)', () => {
    const NOW = Date.parse('2026-12-27T16:00:00Z');
    const one = [{ owner: 'o', repo: 'r1', prefix: 'R1' }];
    const closedNode = (number: number, closer: object | null, closedAt = '2026-12-27T15:09:43Z') => ({
      number, updatedAt: 'u1', closedAt, labels: { nodes: [{ name: 'verifying-on-main' }] }, timelineItems: { nodes: [{ closer }] },
    });
    const answering = (closed: object[]) => vi.fn(async (_query: string) => JSON.stringify({ data: { r0: { issues: { nodes: [] }, closed: { nodes: closed } } } }));
    const deps = (run: (query: string) => Promise<string>, mark = 'a') => ({ repos: () => one, run, changedAt: () => mark, kept });

    it('lists the one that a merge closed, also that of another ticket, and none that was closed otherwise', async () => {
      // #2: by hand or by a command. #3: by a commit. #4: a pull request that did not merge.
      const run = answering([closedNode(1, { number: 7609, merged: true }), closedNode(2, null), closedNode(3, {}), closedNode(4, { number: 8, merged: false })]);
      expect(await listVerifyingOnMainIssues(NOW, deps(run))).toEqual([
        { issueId: 'R1-1', labels: ['verifying-on-main'], updatedAt: 'u1', closed: { at: '2026-12-27T15:09:43Z', by: 7609 } },
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![0]).toContain('since: "2026-12-20T16:00:00.000Z"');
      expect(run.mock.calls[0]![0]).toContain('issues(states: OPEN,');
    });

    it('drops it 7 days after its close, also from a list that did not change, and over a restart', async () => {
      const run = answering([closedNode(1, { number: 7, merged: true })]);
      const closedAt = Date.parse('2026-12-27T15:09:43Z');
      expect(await listVerifyingOnMainIssues(NOW, deps(run))).toHaveLength(1);
      expect(await listVerifyingOnMainIssues(closedAt + CLOSED_BY_MERGE_MAX_MS - 1, deps(run))).toHaveLength(1);
      expect(await listVerifyingOnMainIssues(closedAt + CLOSED_BY_MERGE_MAX_MS, deps(run))).toEqual([]);
      await restart();
      expect(await listVerifyingOnMainIssues(NOW, deps(run))).toHaveLength(1);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('asks once more when the list was kept by a build that knew only the open ones', async () => {
      kept.set('o/r1', 'a', [{ number: 9, labels: ['verifying-on-main'] }]);
      const run = answering([closedNode(1, { number: 7, merged: true })]);
      expect((await listVerifyingOnMainIssues(NOW, deps(run))).map(({ issueId }) => issueId)).toEqual(['R1-1']);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('knows which issues wait only once GitHub has answered for the repository', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const knows = () => knowsWaitingIssues('R1-1', () => one);
      expect(knows()).toBe(false);
      await listVerifyingOnMainIssues(NOW, deps(vi.fn(async () => { throw new TypeError('fetch failed'); })));
      expect(knows()).toBe(false);
      await listVerifyingOnMainIssues(NOW + 60 * MINUTE, deps(async () => JSON.stringify({ data: { r0: null } })));
      expect(knows()).toBe(false);
      await listVerifyingOnMainIssues(NOW + 120 * MINUTE, deps(answering([])));
      expect(knows()).toBe(true);
      expect(knowsWaitingIssues('GONE-1', () => one)).toBe(true);
      vi.restoreAllMocks();
    });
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

    it('does not list a repository whose turn has not come, and counts the 15 minutes from when it did (PAN-7683)', async () => {
      const run = vi.fn(async (query: string) => answer(query));
      const listed = { repos: () => [repos[3]!], run, changedAt: () => null, kept };
      try {
        setDeferred(['O/r3'], 24 * 60 * MINUTE);
        for (let at = 0; at <= 70 * MINUTE; at += MINUTE) expect(await listVerifyingOnMainIssues(at, listed)).toEqual([]);
        setDeferred([], 0);
        for (let at = 71 * MINUTE; at < 86 * MINUTE; at += MINUTE) await listVerifyingOnMainIssues(at, listed);
        expect(run).not.toHaveBeenCalled();
        expect(await listVerifyingOnMainIssues(86 * MINUTE, listed)).toHaveLength(1);
      } finally {
        setDeferred([], 0);
      }
    });
  });
});
