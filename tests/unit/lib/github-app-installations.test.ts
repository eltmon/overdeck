import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getInstallationAccessTokenMock } = vi.hoisted(() => ({
  getInstallationAccessTokenMock: vi.fn(async (id?: string) => (id ? `token-${id}` : 'token-home')),
}));

vi.mock('../../../src/lib/github-app-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/github-app-auth.js')>();
  return { ...actual, getInstallationAccessToken: getInstallationAccessTokenMock };
});

import { eventually } from '../../helpers/eventually.js';
import { resetBreakersForTests } from '../../../src/lib/network/breaker.js';
import { currentGitHubCaller, withGitHubCaller } from '../../../src/lib/github-quota/caller-context.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../src/lib/github-state/local-state.js';
import { collectGitHubIdentities } from '../../../src/lib/github-repo-identity.js';
import { setGitHubBudgetDoor } from '../../../src/lib/github-quota/budget.js';
import { flushLedgerWrites } from '../../../src/lib/github-quota/ledger.js';
import { APP_INSTALLATION_TTL_MS } from '../../../src/lib/github-quota/installation-cache.js';
import {
  appCoversRepo,
  appSeemsToCover,
  forgetAppInstallations,
  getRepoInstallationToken,
  repoFromApiPath,
  resetRepoInstallationCache,
  resolveRepoInstallationId,
  type RepoInstallationDeps,
} from '../../../src/lib/github-app-installations.js';
import {
  clearAppNotInstalled,
  flushRepoNotesForTests,
  readAppMissingRepos,
  resetRepoNotesForTests,
} from '../../../src/lib/github-quota/repo-notes.js';

// PAN-5153 W2: which App installation covers owner/repo.
describe('repo installation lookup (PAN-5153)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  const fetchImpl = vi.fn();
  let installations: unknown[] = [];
  const isListing = (url: string) => url.includes('/app/installations') || url.includes('/installation/repositories');

  function deps(overrides: Partial<RepoInstallationDeps> = {}): RepoInstallationDeps {
    return {
      isConfigured: () => true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      loadConfig: () => ({ appId: '1', installationId: '111', privateKey: 'k' }),
      makeJwt: () => 'jwt',
      ...overrides,
    };
  }

  function respondWith(status: number, body: unknown = {}): void {
    fetchImpl.mockImplementation(async (url: string) => isListing(url)
      ? new Response(JSON.stringify(url.includes('/installation/repositories') ? { repositories: [] } : installations), { status: 200 })
      : new Response(JSON.stringify(body), { status }));
  }

  /** The requests about one repository, without the App's own listing. */
  const repoRequests = () => fetchImpl.mock.calls.filter(([url]) => !isListing(String(url)));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 11, 15, 0));
    home = mkdtempSync(join(tmpdir(), 'pan-app-installations-'));
    process.env.OVERDECK_HOME = home;
    resetRepoNotesForTests();
    resetRepoInstallationCache();
    resetBreakersForTests();
    fetchImpl.mockReset();
    installations = [];
    getInstallationAccessTokenMock.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // Both write in the background, into the home that goes away here.
    await Promise.all([flushLedgerWrites(), flushRepoNotesForTests()]);
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('parses the repository out of /repos/ paths only', () => {
    expect(repoFromApiPath('/repos/a/b/pulls/1')).toEqual({ owner: 'a', repo: 'b' });
    expect(repoFromApiPath('/rate_limit')).toBeNull();
    expect(repoFromApiPath('/app')).toBeNull();
  });

  it('requests the repository installation with the App JWT', async () => {
    respondWith(200, { id: 222 });
    await resolveRepoInstallationId('a', 'b', deps());
    expect(repoRequests()).toHaveLength(1);
    const [url, init] = repoRequests()[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/a/b/installation');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer jwt',
      Accept: 'application/vnd.github+json',
      'User-Agent': 'overdeck',
    });
  });

  it('caches a 200 for the TTL and shares one request between concurrent callers', async () => {
    respondWith(200, { id: 222 });
    const [first, second] = await Promise.all([
      resolveRepoInstallationId('a', 'b', deps()),
      resolveRepoInstallationId('a', 'b', deps()),
    ]);
    expect(first).toBe('222');
    expect(second).toBe('222');
    await expect(resolveRepoInstallationId('A', 'B', deps())).resolves.toBe('222');
    expect(repoRequests()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(APP_INSTALLATION_TTL_MS + 1);
    await expect(resolveRepoInstallationId('a', 'b', deps())).resolves.toBe('222');
    expect(repoRequests()).toHaveLength(2);
  });

  it('marks a 404 in repo notes and does not ask again', async () => {
    respondWith(404, { message: 'Not Found' });
    await expect(appCoversRepo('a', 'b', deps())).resolves.toBe(false);
    await expect(appCoversRepo('a', 'b', deps())).resolves.toBe(false);
    expect(repoRequests()).toHaveLength(1);
    await vi.waitFor(() => expect(readAppMissingRepos().map((r) => r.repo)).toEqual(['a/b']));
  });

  it('asks again after clearAppNotInstalled', async () => {
    respondWith(404, { message: 'Not Found' });
    await expect(resolveRepoInstallationId('a', 'b', deps())).resolves.toBeNull();
    clearAppNotInstalled('a', 'b');
    respondWith(200, { id: 222 });
    await expect(resolveRepoInstallationId('a', 'b', deps())).resolves.toBe('222');
    expect(repoRequests()).toHaveLength(2);
  });

  it('treats a 500 as a failure: resolve rejects, coverage is assumed, the home token is used', async () => {
    respondWith(500, { message: 'boom' });
    await expect(resolveRepoInstallationId('a', 'b', deps())).rejects.toThrow(
      'GitHub App installation lookup for a/b failed: 500',
    );
    await expect(appCoversRepo('a', 'b', deps())).resolves.toBe(true);
    await expect(getRepoInstallationToken('a', 'b', deps())).resolves.toBe('token-home');
    expect(getInstallationAccessTokenMock).toHaveBeenCalledWith();
    // A rejected lookup is not cached: every call above asked again.
    expect(repoRequests()).toHaveLength(3);
  });

  it('mints for the covering installation and returns null where the App is not installed', async () => {
    respondWith(200, { id: 222 });
    await expect(getRepoInstallationToken('a', 'b', deps())).resolves.toBe('token-222');
    respondWith(404, { message: 'Not Found' });
    await expect(getRepoInstallationToken('c', 'd', deps())).resolves.toBeNull();
  });

  it('does nothing when the App is not configured', async () => {
    respondWith(200, { id: 222 });
    const off = deps({ isConfigured: () => false });
    await expect(appCoversRepo('a', 'b', off)).resolves.toBe(false);
    await expect(getRepoInstallationToken('a', 'b', off)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getInstallationAccessTokenMock).not.toHaveBeenCalled();
  });

  // PAN-7396: one listing in place of a lookup per repository, and an answer that survives a restart.
  it('settles every repository of an account that gave the App all of them with one listing', async () => {
    respondWith(404);
    installations = [
      { id: 7, account: { login: 'Octo' }, repository_selection: 'all' },
      { id: 8, account: { login: 'picky' }, repository_selection: 'selected' },
      { id: 9, account: { login: 'paused' }, repository_selection: 'all', suspended_at: '2026-01-01T00:00:00Z' },
    ];
    const ids = await Promise.all(['a', 'b', 'c'].map((repo) => resolveRepoInstallationId('octo', repo, deps())));
    expect(ids).toEqual(['7', '7', '7']);
    // The installations, and the repositories of the one that has selected ones.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(resolveRepoInstallationId('picky', 'x', deps())).resolves.toBeNull();
    await expect(resolveRepoInstallationId('paused', 'x', deps())).resolves.toBeNull();
    expect(repoRequests()).toHaveLength(2);
  });

  describe('an App with selected repositories (PAN-7657)', () => {
    const HOURS_6 = 6 * 60 * 60_000;
    const names = Array.from({ length: 10 }, (_, index) => `r${index}`);
    let selected: string[];
    /** Installations that GitHub finds for a repository by itself, as with an account that was renamed. */
    let alone: Record<string, number>;
    let listStatus: number;
    const paths = () => fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);
    const lookUpAll = () => Promise.all([...names, 'mine'].map((repo) => resolveRepoInstallationId('picky', repo, deps())));

    beforeEach(() => {
      installations = [{ id: 8, account: { login: 'picky' }, repository_selection: 'selected' }];
      selected = ['picky/Mine'];
      alone = {};
      listStatus = 200;
      fetchImpl.mockImplementation(async (address: string, init: RequestInit) => {
        const url = new URL(address);
        const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
        if (url.pathname === '/app/installations') return answer(200, installations);
        if (url.pathname === '/installation/repositories') {
          expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-8');
          const page = Number(url.searchParams.get('page'));
          return answer(listStatus, { total_count: selected.length, repositories: selected.slice((page - 1) * 100, page * 100).map((full_name) => ({ full_name })) });
        }
        const id = alone[url.pathname];
        return id ? answer(200, { id }) : answer(404, {});
      });
    });

    it('asks for each repository once, and after that two questions for all, every 6 hours', async () => {
      expect((await lookUpAll()).filter(Boolean)).toEqual(['8']);
      expect(paths().filter((path) => path.startsWith('/repos/'))).toHaveLength(10);
      for (let round = 1; round <= 3; round += 1) {
        fetchImpl.mockClear();
        await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
        expect((await lookUpAll()).filter(Boolean)).toEqual(['8']);
        expect(paths()).toEqual(['/app/installations', '/installation/repositories']);
        // `pan doctor` still names them.
        await eventually(() => expect(readAppMissingRepos()).toHaveLength(10), { advanceFakeTimers: false });
      }
    });

    it('finds the App on a repository that got it without a message, after 6 hours', async () => {
      await lookUpAll();
      selected.push('picky/r3');
      await vi.advanceTimersByTimeAsync(HOURS_6 - 1_000);
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBe('8');
    });

    it('never says "not installed" for longer than 6 hours after the lists were read', async () => {
      await lookUpAll();
      await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
      await resolveRepoInstallationId('picky', 'r1', deps());
      // Hours later another repository asks: it gets what is left of the 6 hours, not new ones.
      await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
      await resolveRepoInstallationId('picky', 'r3', deps());
      selected.push('picky/r3');
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBe('8');
    });

    it('asks for the repository of a renamed account by itself, and again when the lists changed', async () => {
      await expect(resolveRepoInstallationId('old-name', 'app', deps())).resolves.toBeNull();
      alone['/repos/old-name/app/installation'] = 9;
      await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
      await expect(resolveRepoInstallationId('old-name', 'app', deps())).resolves.toBeNull();
      selected.push('new-name/app');
      await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
      await expect(resolveRepoInstallationId('old-name', 'app', deps())).resolves.toBe('9');
    });

    describe('while the regular question brings the present names (PAN-7743)', () => {
      let nameNow: Record<string, string>;
      let forget: () => void;
      const single = () => paths().filter((path) => path.startsWith('/repos/'));
      beforeEach(() => {
        nameNow = {};
        forget = setGitHubLocalState({
          defaultBranch: (repository: string) => (nameNow[repository] ? { value: { sha: 's', checks: 'none', nameOnGitHub: nameNow[repository] }, confirmedAt: 1, restored: false } : null),
        } as unknown as GitHubLocalState);
      });
      afterEach(() => { forget(); });

      it('a hint for 500 repositories asks for none by itself, also after the lists changed (`appSeemsToCover`)', async () => {
        const many = Array.from({ length: 500 }, (_, index) => `m${index}`);
        const askAll = async () => (await Promise.all(many.map(async (repo) => (await appSeemsToCover('picky', repo, deps()) ? [repo] : [])))).flat();
        expect(await askAll()).toEqual([]);
        expect(paths()).toEqual(['/app/installations', '/installation/repositories']);
        selected.push('picky/m7');
        fetchImpl.mockClear();
        expect(await askAll()).toEqual([]);
        expect(paths()).toEqual([]);
        await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
        expect(await askAll()).toEqual(['m7']);
        expect(paths()).toEqual(['/app/installations', '/installation/repositories']);
      });

      it('its "no" is stored nowhere: who acts asks GitHub, and gets the App that no list names yet', async () => {
        expect(await appSeemsToCover('picky', 'late', deps())).toBe(false);
        expect(readAppMissingRepos()).toEqual([]);
        alone['/repos/picky/late/installation'] = 9;
        await expect(resolveRepoInstallationId('picky', 'late', deps())).resolves.toBe('9');
        expect(await appSeemsToCover('picky', 'late', deps())).toBe(true);
      });

      it('the hint is no when a list cannot be read, and in a start nothing is asked for it', async () => {
        await lookUpAll();
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        fetchImpl.mockClear();
        vi.spyOn(process, 'uptime').mockReturnValue(60);
        setGitHubBudgetDoor({ enforced: false, enter: () => null, settle: () => undefined });
        try {
          expect([await appSeemsToCover('picky', 'mine', deps()), await appSeemsToCover('picky', 'r1', deps()), await appSeemsToCover('picky', 'new', deps())]).toEqual([true, false, false]);
          expect(paths()).toEqual([]);
        } finally {
          setGitHubBudgetDoor(null);
        }
        vi.mocked(process.uptime).mockReturnValue(3_600);
      });

      it('without a readable list the hint asks about the repository, and in a start it reads lists that were never read', async () => {
        vi.spyOn(process, 'uptime').mockReturnValue(60);
        setGitHubBudgetDoor({ enforced: false, enter: () => null, settle: () => undefined });
        try {
          expect(await appSeemsToCover('picky', 'mine', deps())).toBe(true);
          expect(paths()).toEqual(['/app/installations', '/installation/repositories']);
        } finally {
          setGitHubBudgetDoor(null);
        }
        vi.mocked(process.uptime).mockReturnValue(3_600);
        resetRepoInstallationCache();
        listStatus = 500;
        alone['/repos/picky/new/installation'] = 9;
        expect(await appSeemsToCover('picky', 'new', deps())).toBe(true);
        expect(single()).toEqual(['/repos/picky/new/installation']);
      });

      it('the page that shows who acts on 500 projects takes the lists alone, also after they changed; a fresh one asks about each', async () => {
        const projects = Array.from({ length: 500 }, (_, index) => ({ key: `m${index}`, config: { github_repo: `picky/m${index}` } }));
        const page = async (fresh = false) => (await collectGitHubIdentities({ fresh }, {
          listProjects: () => projects, isAppConfigured: () => true, botName: () => 'bot', ghLogin: async () => 'me',
          appCoversRepo: (owner, repo) => appCoversRepo(owner, repo, deps()), appSeemsToCover: (owner, repo) => appSeemsToCover(owner, repo, deps()),
        })).owners.flatMap(({ projects: rows }) => rows.filter(({ mode }) => mode === 'app').map(({ key }) => key));
        expect(await page()).toEqual([]);
        expect(await page()).toEqual([]);
        installations.push({ id: 5, account: { login: 'other' }, repository_selection: 'all' });
        selected.push('picky/m7');
        await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
        expect(await page()).toEqual(['m7']);
        expect(single()).toEqual([]);
        expect(paths()).toHaveLength(4);
        expect(await page(true)).toEqual(['m7']);
        expect(single()).toHaveLength(499);
      });

      it('a renamed repository is found under its new name, and one whose name is not known is asked about', async () => {
        nameNow['old-name/app'] = 'picky/Mine';
        await expect(resolveRepoInstallationId('old-name', 'app', deps())).resolves.toBe('8');
        expect(single()).toEqual([]);
        await expect(resolveRepoInstallationId('picky', 'hidden', deps())).resolves.toBeNull();
        expect(single()).toEqual(['/repos/picky/hidden/installation']);
        // Its "no" holds on disk while the lists say the same, also after a day.
        await eventually(() => expect(readFileSync(join(home, 'github-quota', 'repo-notes.json'), 'utf8')).toContain('picky/hidden'), { advanceFakeTimers: false });
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        resetRepoNotesForTests();
        await expect(resolveRepoInstallationId('picky', 'hidden', deps())).resolves.toBeNull();
        expect(single()).toHaveLength(1);
      });

      describe('moved to an account that gave the App everything, which changes nothing in the lists', () => {
        beforeEach(() => { installations = [{ id: 9, account: { login: 'whole' }, repository_selection: 'all' }]; });

        it('a name from before the move does not make a "no": GitHub is asked', async () => {
          nameNow['old/app'] = 'old/app';
          alone['/repos/old/app/installation'] = 9;
          await expect(resolveRepoInstallationId('old', 'app', deps())).resolves.toBe('9');
          expect(single()).toEqual(['/repos/old/app/installation']);
        });

        it.each([1, HOURS_6 + 1, 30 * 60 * 60_000])('a "no" from before the move ends with the new name, %i ms later', async (laterMs) => {
          nameNow['old/app'] = 'old/app';
          await expect(resolveRepoInstallationId('old', 'app', deps())).resolves.toBeNull();
          await vi.advanceTimersByTimeAsync(laterMs);
          nameNow['old/app'] = 'whole/app';
          fetchImpl.mockClear();
          await expect(resolveRepoInstallationId('old', 'app', deps())).resolves.toBe('9');
          expect(single()).toEqual([]);
          expect(readAppMissingRepos()).toEqual([]);
          await expect(getRepoInstallationToken('old', 'app', deps())).resolves.toBe('token-9');
        });
      });
    });

    it('its questions are named github-app, and inside a merge they stay those of the merge (PAN-7743)', async () => {
      const names: Array<string | undefined> = [];
      fetchImpl.mockImplementation(async () => { names.push(currentGitHubCaller()); return new Response('{}', { status: 404 }); });
      await resolveRepoInstallationId('a', 'b', deps());
      await withGitHubCaller('merge', () => resolveRepoInstallationId('a', 'c', deps()));
      expect([...new Set(names.slice(0, 2))]).toEqual(['github-app']);
      expect(names.at(-1)).toBe('merge');
    });

    it('asks nothing of it in the first 10 minutes of the server, and everything after them', async () => {
      await lookUpAll();
      const uptime = vi.spyOn(process, 'uptime').mockReturnValue(60);
      setGitHubBudgetDoor({ enforced: false, enter: () => null, settle: () => undefined });
      try {
        // Off for a night and a day: the lists and every answer have run out.
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        selected.push('picky/r3');
        fetchImpl.mockClear();
        expect((await lookUpAll()).filter(Boolean)).toEqual(['8']);
        expect(paths()).toEqual([]);
        // One that nobody knows yet is asked about at once.
        await resolveRepoInstallationId('picky', 'new', deps());
        expect(paths().length).toBeGreaterThan(0);
        uptime.mockReturnValue(600);
        expect((await lookUpAll()).filter(Boolean)).toEqual(['8', '8']);
      } finally {
        setGitHubBudgetDoor(null);
      }
    });

    describe('in a start, when two answers of different age are there', () => {
      const inStart = async <R>(run: () => Promise<R>): Promise<R> => {
        const uptime = vi.spyOn(process, 'uptime').mockReturnValue(60);
        setGitHubBudgetDoor({ enforced: false, enter: () => null, settle: () => undefined });
        fetchImpl.mockClear();
        try {
          return await run();
        } finally {
          setGitHubBudgetDoor(null);
          uptime.mockRestore();
        }
      };
      const r3 = () => resolveRepoInstallationId('picky', 'r3', deps());

      it.each([0, 3 * 24 * 60])('the App that a list found counts, and not the "not installed" from before it, %i minutes later', async (minutes) => {
        await lookUpAll();
        selected.push('picky/r3');
        await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
        await expect(r3()).resolves.toBe('8');
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        await expect(inStart(r3)).resolves.toBe('8');
        expect(paths()).toEqual([]);
      });

      it('the same when a list that another repository asked for found it, for an account with all repositories, and for a single answer', async () => {
        await lookUpAll();
        await expect(resolveRepoInstallationId('octo', 'web', deps())).resolves.toBeNull();
        selected.push('picky/r3');
        installations.push({ id: 7, account: { login: 'octo' }, repository_selection: 'all' });
        alone['/repos/picky/r4/installation'] = 9;
        await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
        await expect(resolveRepoInstallationId('picky', 'r4', deps())).resolves.toBe('9');
        await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60_000);
        await expect(inStart(async () => [await r3(), await resolveRepoInstallationId('octo', 'web', deps()), await resolveRepoInstallationId('picky', 'r4', deps())])).resolves.toEqual(['8', '7', '9']);
        expect(readAppMissingRepos().map(({ repo }) => repo)).not.toContain('picky/r3');
      });

      it('"not installed" counts when it is the newer one', async () => {
        await lookUpAll();
        selected = [];
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        await expect(resolveRepoInstallationId('picky', 'mine', deps())).resolves.toBeNull();
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        await expect(inStart(() => resolveRepoInstallationId('picky', 'mine', deps()))).resolves.toBeNull();
      });

      it('of two installations the one that was known last counts', async () => {
        alone['/repos/octo/web/installation'] = 5;
        await expect(resolveRepoInstallationId('octo', 'web', deps())).resolves.toBe('5');
        installations.push({ id: 7, account: { login: 'octo' }, repository_selection: 'all' });
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        await expect(resolveRepoInstallationId('octo', 'web', deps())).resolves.toBe('7');
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        await expect(inStart(() => resolveRepoInstallationId('octo', 'web', deps()))).resolves.toBe('7');
      });
    });

    it('without an answer for the list of repositories the first list and the single questions still count, and the list is tried again soon', async () => {
      installations.push({ id: 7, account: { login: 'octo' }, repository_selection: 'all' });
      const answered = fetchImpl.getMockImplementation()!;
      let isSilent = true;
      fetchImpl.mockImplementation(async (address: string, init: RequestInit) => {
        if (isSilent && address.includes('/installation/repositories')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        return answered(address, init);
      });
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBeNull();
      await expect(resolveRepoInstallationId('octo', 'web', deps())).resolves.toBe('7');
      expect(paths()).toContain('/repos/picky/r3/installation');
      isSilent = false;
      resetBreakersForTests();
      fetchImpl.mockClear();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await expect(resolveRepoInstallationId('picky', 'mine', deps())).resolves.toBe('8');
      expect(paths()).toEqual(['/app/installations', '/installation/repositories']);
    });

    it.each(['/repos/picky/r3/', '/installation/repositories'])('an answer from before a message of GitHub is not kept: %s', async (late) => {
      let release!: () => void;
      const answered = fetchImpl.getMockImplementation()!;
      fetchImpl.mockImplementation(async (address: string, init: RequestInit) => {
        const answer = await answered(address, init);
        if (address.includes(late)) await new Promise<void>((resolve) => { release = resolve; });
        return answer;
      });
      const before = resolveRepoInstallationId('picky', 'r3', deps());
      await eventually(() => expect(release).toBeDefined(), { advanceFakeTimers: false });
      selected.push('picky/r3');
      forgetAppInstallations();
      fetchImpl.mockImplementation(answered);
      release();
      await before;
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBe('8');
    });

    it('reads every page of the list', async () => {
      selected = Array.from({ length: 150 }, (_, index) => `picky/s${index}`);
      await expect(resolveRepoInstallationId('picky', 's149', deps())).resolves.toBe('8');
      expect(paths()).toEqual(['/app/installations', '/installation/repositories', '/installation/repositories']);
    });

    it('asks for each repository as before when the list is refused, and takes nothing for not installed', async () => {
      await lookUpAll();
      listStatus = 403;
      installations.push({ id: 7, account: { login: 'Octo' }, repository_selection: 'all' });
      alone['/repos/picky/r3/installation'] = 8;
      await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBe('8');
      await expect(resolveRepoInstallationId('picky', 'r4', deps())).resolves.toBeNull();
      // The other list still counts, and the known repository of this one too.
      await expect(resolveRepoInstallationId('octo', 'any', deps())).resolves.toBe('7');
      await expect(resolveRepoInstallationId('picky', 'mine', deps())).resolves.toBe('8');
      expect(paths().filter((path) => path.startsWith('/repos/picky/r4/'))).toHaveLength(2);
    });

    it('a repository that the App lost is no longer covered once the lists are read again', async () => {
      await lookUpAll();
      selected = ['picky/r1'];
      await vi.advanceTimersByTimeAsync(HOURS_6 + 1);
      await expect(resolveRepoInstallationId('picky', 'r1', deps())).resolves.toBe('8');
      await expect(resolveRepoInstallationId('picky', 'mine', deps())).resolves.toBeNull();
    });

    it('knows at once what GitHub tells', async () => {
      await lookUpAll();
      selected.push('picky/r3');
      forgetAppInstallations();
      await expect(resolveRepoInstallationId('picky', 'r3', deps())).resolves.toBe('8');
    });
  });

  it('answers from disk in a new process, but not for another App', async () => {
    respondWith(200, { id: 222 });
    await resolveRepoInstallationId('a', 'b', deps());
    vi.resetModules();
    const fresh = await import('../../../src/lib/github-app-installations.js');
    fetchImpl.mockClear();
    await expect(fresh.resolveRepoInstallationId('a', 'b', deps())).resolves.toBe('222');
    expect(fetchImpl).not.toHaveBeenCalled();
    respondWith(200, { id: 333 });
    const other = deps({ loadConfig: () => ({ appId: '2', installationId: '111', privateKey: 'k' }) });
    await expect(fresh.resolveRepoInstallationId('a', 'b', other)).resolves.toBe('333');
  });

  it('stores nothing without an answer', async () => {
    fetchImpl.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
    await expect(resolveRepoInstallationId('a', 'b', deps())).rejects.toThrow();
    await expect(getRepoInstallationToken('a', 'b', deps())).rejects.toThrow();
    expect(readAppMissingRepos()).toEqual([]);
    expect(getInstallationAccessTokenMock).not.toHaveBeenCalled();
    resetBreakersForTests();
    respondWith(200, { id: 222 });
    await expect(resolveRepoInstallationId('a', 'b', deps())).resolves.toBe('222');
  });

  it('looks again when GitHub no longer knows the stored installation', async () => {
    respondWith(200, { id: 222 });
    await resolveRepoInstallationId('a', 'b', deps());
    respondWith(200, { id: 333 });
    getInstallationAccessTokenMock.mockRejectedValueOnce(new Error('Failed to generate installation token: 404 Not Found'));
    await expect(getRepoInstallationToken('a', 'b', deps())).resolves.toBe('token-333');
  });
});
