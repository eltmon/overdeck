/**
 * PAN-7265. The real case: #7230, the pull request of PAN-7191, says "Closes
 * #7192. Closes #7193. Part of #7191 and #7178". The app merged it, GitHub
 * closed neither issue, and Overdeck looked only at PAN-7191.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setDeferred } from '../../github-state/deferred.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { CLOSED_BY_REFERENCE_SCAN_MS, listClosedByReferenceIssues, resetClosedByReferenceForTests, UNANNOUNCED_SEARCH_MS, UNKNOWN_CHANGES_WAIT_MS, type AutoCloseOutCandidate } from '../closed-by-reference.js';

interface Ref { number: number; branch: string; state?: string; repository?: string }
const issue = (number: number, refs: Ref[], labels: string[] = [], state = 'OPEN') => ({
  number, state,
  labels: { nodes: labels.map((name) => ({ name })) },
  closedByPullRequestsReferences: {
    nodes: refs.map(({ number: pr, branch, state = 'MERGED', repository = 'eltmon/overdeck' }) => ({
      number: pr, state, mergedAt: '2026-12-24T06:41:15Z', headRefName: branch, repository: { nameWithOwner: repository },
    })),
  },
});
const PR_7230: Ref = { number: 7230, branch: 'feature/pan-7191' };
const page = (nodes: unknown[], endCursor: string | null = null) => JSON.stringify({ data: { search: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } });
const overdeck = { owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' };

type Kept = NonNullable<Parameters<typeof listClosedByReferenceIssues>[1]>['kept'] & object;
/** What `KeptAnswers` does, without its file. */
function keptInMemory(): Kept {
  const entries = new Map<string, { mark: string; value: never; at: number }>();
  return { get: (key, mark) => (entries.get(key)?.mark === mark ? entries.get(key)! : null), set: (key, mark, value) => void entries.set(key, { mark, value: structuredClone(value) as never, at: 0 }) };
}

function deps(gh: (args: string[]) => Promise<string>, extra: { repos?: typeof overdeck[]; workspaces?: string[]; changeMark?: (slug: string) => string | null | undefined; kept?: Kept } = {}) {
  return { repos: () => extra.repos ?? [overdeck], gh, hasWorkspace: (id: string) => extra.workspaces?.includes(id) ?? false, changeMark: extra.changeMark ?? (() => undefined), kept: extra.kept ?? keptInMemory() };
}
const ids = async (nodes: unknown[], workspaces?: string[]) =>
  (await listClosedByReferenceIssues(0, deps(async () => page(nodes), { workspaces }))).map(({ issueId }) => issueId);

/** The answer about what changed since the last look, for one repository. */
const changed = (nodes: unknown[]) => JSON.stringify({ data: { r0: { issues: { pageInfo: { hasNextPage: false }, nodes }, merged: { nodes: [] } } } });
const asksForChanges = (args: string[]) => args.some((arg) => arg.includes('filterBy'));

beforeEach(resetClosedByReferenceForTests);

describe('listClosedByReferenceIssues', () => {
  it('finds both further issues of #7230, with their labels', async () => {
    const found = await listClosedByReferenceIssues(0, deps(async () => page([
      issue(7193, [PR_7230], ['performance']),
      issue(7192, [PR_7230], ['performance']),
    ])));
    expect(found).toEqual([{ issueId: 'PAN-7193', labels: ['performance'] }, { issueId: 'PAN-7192', labels: ['performance'] }]);
  });

  it('leaves out an issue whose own branch delivered the pull request: its label decides', async () => {
    expect(await ids([issue(7191, [PR_7230]), issue(5972, [{ number: 7245, branch: 'feature/pan-5972' }, PR_7230])])).toEqual([]);
  });

  it('leaves out an issue with work of its own', async () => {
    const labelled = ['epic', 'verifying-on-main', 'planned', 'planning', 'in-planning', 'in-progress', 'in-review'];
    expect(await ids([...labelled.map((label, n) => issue(100 + n, [PR_7230], [label])), issue(200, [PR_7230])], ['PAN-200'])).toEqual([]);
  });

  it("counts only a merged pull request of the issue's own repository", async () => {
    expect(await ids([issue(1, [{ ...PR_7230, state: 'OPEN' }]), issue(2, [{ ...PR_7230, state: 'CLOSED' }]), issue(3, [{ ...PR_7230, repository: 'stranger/overdeck' }])])).toEqual([]);
  });

  it('leaves out work that Overdeck did not do, and an issue that was closed a moment ago', async () => {
    const others = ['main', 'fix/scroll', 'feature/orc-12'].map((branch, n) => issue(300 + n, [{ number: 9, branch }]));
    expect(await ids([...others, issue(310, [PR_7230], [], 'CLOSED')])).toEqual([]);
  });

  it('reads every page, and each repository once', async () => {
    const gh = vi.fn(async (args: string[]) => (args.includes('after=p2') ? page([issue(2, [PR_7230])]) : page([issue(1, [PR_7230])], 'p2')));
    const found = await listClosedByReferenceIssues(0, deps(gh, { repos: [overdeck, { ...overdeck, owner: 'Eltmon' }] }));
    expect(found.map(({ issueId }) => issueId)).toEqual(['PAN-1', 'PAN-2']);
    expect(gh).toHaveBeenCalledTimes(2);
  });

  it('skips a repository that fails, and lists again only after half an hour', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gh = vi.fn(async (args: string[]) => {
      if (args.some((arg) => arg.includes('repo:eltmon/gone'))) throw new Error('HTTP 404');
      return page([issue(1, [PR_7230])]);
    });
    const both = deps(gh, { repos: [{ owner: 'eltmon', repo: 'gone', prefix: 'GON' }, overdeck] });
    expect(await listClosedByReferenceIssues(0, both)).toHaveLength(1);
    expect(await listClosedByReferenceIssues(CLOSED_BY_REFERENCE_SCAN_MS - 1, both)).toEqual([]);
    expect(await listClosedByReferenceIssues(CLOSED_BY_REFERENCE_SCAN_MS, both)).toHaveLength(1);
    vi.restoreAllMocks();
  });

  describe('how often a repository is searched (PAN-7396)', () => {
    const scan = CLOSED_BY_REFERENCE_SCAN_MS;

    it('only after its issues or its main branch changed, and gives the found ones in between', async () => {
      let mark = 'a';
      const gh = vi.fn(async (args: string[]) => (asksForChanges(args) ? changed([]) : page([issue(1, [PR_7230])])));
      const d = deps(gh, { changeMark: () => mark });
      for (let pass = 0; pass < 20; pass += 1) expect(await listClosedByReferenceIssues(pass * scan, d)).toHaveLength(1);
      expect(gh).toHaveBeenCalledTimes(1);
      mark = 'b';
      await listClosedByReferenceIssues(20 * scan, d);
      expect(gh).toHaveBeenCalledTimes(2);
    });

    it('not while it rests, also when it changed, and again after it woke up (PAN-7684)', async () => {
      let mark = 'a';
      const gh = vi.fn(async (args: string[]) => (asksForChanges(args) ? changed([]) : page([issue(1, [PR_7230])])));
      const d = deps(gh, { changeMark: () => mark });
      await listClosedByReferenceIssues(0, d);
      mark = 'b';
      try {
        setResting({ projects: [], repositories: ['Eltmon/overdeck'], linear: false }, 24 * 60 * 60_000);
        for (let pass = 1; pass < 60; pass += 1) expect(await listClosedByReferenceIssues(pass * scan, d)).toHaveLength(1);
        expect(gh).toHaveBeenCalledTimes(1);
      } finally {
        setResting(NOTHING_RESTS, 0);
      }
      await listClosedByReferenceIssues(60 * scan, d);
      expect(gh).toHaveBeenCalledTimes(2);
    });

    it('not after a restart, when nothing changed meanwhile (PAN-7419)', async () => {
      const gh = vi.fn(async (args: string[]) => (asksForChanges(args) ? changed([]) : page([issue(1, [PR_7230])])));
      const kept = keptInMemory();
      await listClosedByReferenceIssues(0, deps(gh, { changeMark: () => 'a', kept }));
      resetClosedByReferenceForTests();
      expect(await listClosedByReferenceIssues(scan, deps(gh, { changeMark: () => 'a', kept }))).toHaveLength(1);
      expect(gh).toHaveBeenCalledTimes(1);
      resetClosedByReferenceForTests();
      await listClosedByReferenceIssues(2 * scan, deps(gh, { changeMark: () => 'b', kept }));
      expect(gh).toHaveBeenCalledTimes(2);
    });

    it('not after a restart for a repository without issues, whose mark stays (PAN-7441)', async () => {
      const gh = vi.fn(async () => page([]));
      const kept = keptInMemory();
      for (let pass = 0; pass < 3; pass += 1) {
        await listClosedByReferenceIssues(pass * scan, deps(gh, { changeMark: () => 'none main-1', kept }));
        resetClosedByReferenceForTests();
      }
      expect(gh).toHaveBeenCalledTimes(1);
    });

    it('not before it is known what changed, but looks again soon, and in the end asks anyway (PAN-7419)', async () => {
      const gh = vi.fn(async () => page([issue(1, [PR_7230])]));
      let mark: string | null = null;
      const d = deps(gh, { changeMark: () => mark });
      expect(await listClosedByReferenceIssues(0, d)).toEqual([]);
      expect(gh).not.toHaveBeenCalled();
      mark = 'a';
      expect(await listClosedByReferenceIssues(60_000, d)).toHaveLength(1);
      expect(gh).toHaveBeenCalledTimes(1);

      resetClosedByReferenceForTests();
      mark = null;
      for (let at = 0; at <= UNKNOWN_CHANGES_WAIT_MS; at += 60_000) await listClosedByReferenceIssues(at, d);
      expect(gh).toHaveBeenCalledTimes(2);
    });

    it('not while its turn has not come, which is no reason to look again soon, and 15 minutes after it did (PAN-7683)', async () => {
      const gh = vi.fn(async () => page([issue(1, [PR_7230])]));
      const changeMark = vi.fn(() => null);
      const d = deps(gh, { changeMark });
      const MINUTE = 60_000;
      try {
        setDeferred(['eltmon/overdeck'], 24 * 60 * MINUTE);
        for (let at = 0; at < scan; at += MINUTE) await listClosedByReferenceIssues(at, d);
        expect(changeMark).toHaveBeenCalledTimes(1);
        for (let at = scan; at <= 6 * scan; at += MINUTE) await listClosedByReferenceIssues(at, d);
        setDeferred([], 0);
        const known = 7 * scan;
        for (let at = 6 * scan + MINUTE; at < known + UNKNOWN_CHANGES_WAIT_MS; at += MINUTE) await listClosedByReferenceIssues(at, d);
        expect(gh).not.toHaveBeenCalled();
        expect(await listClosedByReferenceIssues(known + UNKNOWN_CHANGES_WAIT_MS, d)).toHaveLength(1);
      } finally {
        setDeferred([], 0);
      }
    });

    it('every six hours while nobody knows whether it changed', async () => {
      const gh = vi.fn(async () => page([]));
      for (let at = 0; at < UNANNOUNCED_SEARCH_MS; at += scan) await listClosedByReferenceIssues(at, deps(gh));
      expect(gh).toHaveBeenCalledTimes(1);
      await listClosedByReferenceIssues(UNANNOUNCED_SEARCH_MS, deps(gh));
      expect(gh).toHaveBeenCalledTimes(2);
    });

    it('searches again after a failure that says nothing about the network', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const gh = vi.fn(async () => page([issue(1, [PR_7230])]));
      gh.mockRejectedValueOnce(new Error('something odd'));
      const d = deps(gh, { changeMark: () => 'a' });
      expect(await listClosedByReferenceIssues(0, d)).toEqual([]);
      expect(await listClosedByReferenceIssues(scan, d)).toHaveLength(1);
      vi.restoreAllMocks();
    });

    it('asks once, not for each repository, when GitHub does not answer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const gh = vi.fn(async (): Promise<string> => { throw Object.assign(new Error('gh failed'), { stderr: 'error connecting to api.github.com' }); });
      const repos = Array.from({ length: 27 }, (_, n) => ({ owner: 'o', repo: `r${n}`, prefix: `R${n}` }));
      expect(await listClosedByReferenceIssues(0, deps(gh, { repos }))).toEqual([]);
      expect(gh).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    });
  });
});
