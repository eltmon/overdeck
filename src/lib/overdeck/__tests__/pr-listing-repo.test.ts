/**
 * PAN-6813: every cached PR listing names its repository with `--repo`. `gh`
 * run in a fork checkout with an `upstream` remote answers for the upstream,
 * so a listing that passes only a cwd reads another project's PRs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import type { ProjectConfig } from '../../projects.js';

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
    throw new Error('execFile callback form is not used in pr-listing-repo tests');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.execFileAsync;
  return { execFile };
});

import { PR_LISTING_LIMIT_MS, readMergedPullRequestForBranch, readOpenRepoPullRequests, readRepoPullRequests } from '../pr-listing.js';

const BOTLAND = {
  name: 'botland', path: '/repos/botland', github_repo: 'eltmon/bot-land', workspace: { type: 'polyrepo' },
} as ProjectConfig;

/** The `origin` URL `git remote get-url origin` answers, or the error it fails with. */
let origin: string | Error;

function repoArgs(): Array<string | undefined> {
  return mocks.runGh.mock.calls.map(([args]) => {
    const index = (args as string[]).indexOf('--repo');
    return index === -1 ? undefined : (args as string[])[index + 1];
  });
}

describe('PR listing repository (PAN-6813)', () => {
  // Module-level caches outlive a test, so each test uses its own checkout path.
  let seq = 0;
  let checkout = '';

  beforeEach(() => {
    checkout = `/repos/botland/member-${++seq}`;
    origin = 'git@github.com:eltmon/botland-android-app.git';
    mocks.runGh.mockReset().mockResolvedValue({ stdout: '[]' });
    mocks.findProjectByPath.mockReset().mockReturnValue(BOTLAND);
    mocks.execFileAsync.mockReset().mockImplementation(async (_file: string, args: string[]) => {
      if (!args.includes('get-url')) return { stdout: 'origin\nupstream\n', stderr: '' };
      if (origin instanceof Error) throw origin;
      return { stdout: `${origin}\n`, stderr: '' };
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads a polyrepo member's open, closed and merged listings at the member's own origin, not the project's github_repo", async () => {
    await readRepoPullRequests(checkout);
    await readMergedPullRequestForBranch(checkout, 'feature/bot-1');

    expect(repoArgs()).toEqual(Array(3).fill('eltmon/botland-android-app'));
  });

  it.each([
    ['open listing', () => readOpenRepoPullRequests(checkout), []],
    ['merged PR of a branch', () => readMergedPullRequestForBranch(checkout, 'feature/bot-2'), null],
  ])('gives up a %s that never answers as a failed read, and reads again for the next caller (PAN-7164)', async (_name, read, nothing) => {
    vi.useFakeTimers();
    try {
      mocks.runGh.mockReturnValueOnce(new Promise(() => {}));
      const callers = [read(), read()];
      // The checkout's config file is read first, on the real clock.
      await eventually(() => expect(mocks.runGh).toHaveBeenCalled(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(PR_LISTING_LIMIT_MS);
      await expect(Promise.all(callers)).resolves.toEqual([null, null]);
      expect(mocks.runGh).toHaveBeenCalledTimes(1);
      await expect(read()).resolves.toEqual(nothing);
      expect(mocks.runGh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a single-repo project at its configured github_repo, which the merge gate uses", async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'krux', path: checkout, github_repo: 'eltmon/krux' } as ProjectConfig);
    origin = 'git@github.com:someone/krux-fork.git';

    await readOpenRepoPullRequests(checkout);

    expect(repoArgs()).toEqual(['eltmon/krux']);
  });

  it.each([
    ['no origin', Object.assign(new Error('Command failed'), { code: 2, stderr: "error: No such remote 'origin'\n" })],
    ['no origin on git before 2.30', Object.assign(new Error('Command failed'), { code: 128, stderr: "fatal: No such remote 'origin'\n" })],
    ['a non-GitHub origin', 'git@git.example.com:team/app.git'],
  ])('leaves the choice to gh for a checkout with %s', async (_name, answer) => {
    origin = answer;

    await readOpenRepoPullRequests(checkout);

    expect(repoArgs()).toEqual([undefined]);
  });

  it('fails the read, instead of listing whatever gh picks, when the origin cannot be read', async () => {
    origin = Object.assign(new Error('Command failed'), { code: 128, stderr: 'fatal: not a git repository\n' });

    await expect(readOpenRepoPullRequests(checkout)).resolves.toBeNull();

    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});
