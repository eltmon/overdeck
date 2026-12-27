/**
 * PAN-7434: `pan reopen` removes the labels of the finished round from a GitHub issue. A `merged` or
 * `verifying-on-main` that stays would let a stored merge show the reopened issue as merged.
 *
 * Real: the command and the tracker resolution. Fake: the GitHub API, the write refusal and the workspace reset.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  labels: [] as Array<string | { name: string }>,
  added: [] as string[],
  removed: [] as string[],
  updates: [] as unknown[],
  failing: new Set<string>(),
  refusal: null as string | null,
}));

vi.mock('../../../src/lib/github-quota/octokit-meter.js', () => ({
  createMeteredOctokit: () => ({
    issues: {
      get: async () => ({ data: { number: 1, title: 'T', state: 'closed', body: null, html_url: 'https://github.com/O/R/issues/1', comments: 0, labels: mocks.labels } }),
      update: async (args: unknown) => { mocks.updates.push(args); },
      addLabels: async ({ labels }: { labels: string[] }) => { mocks.added.push(...labels); },
      removeLabel: async ({ name }: { name: string }) => {
        if (mocks.failing.has(name)) throw Object.assign(new Error('Server error'), { status: 500 });
        mocks.removed.push(name);
      },
      createComment: async () => {},
    },
  }),
}));
vi.mock('../../../src/lib/tracker/github-issue-write.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tracker/github-issue-write.js')>()),
  githubIssueWriteRefusal: async () => mocks.refusal,
}));
vi.mock('../../../src/lib/reopen.js', () => ({ reopenWorkspaceState: async () => ({ continueFileUpdated: false }) }));

const { reopenCommand } = await import('../../../src/cli/commands/reopen.js');
const { saveProjectsConfig } = await import('../../../src/lib/projects.js');
const { OVERDECK_HOME } = await import('../../../src/lib/paths.js');

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: { app: { name: 'app', path: '/repos/app', tracker: 'github', github_repo: 'O/R', issue_prefix: 'PAN' } } });
  vi.stubEnv('GITHUB_TOKEN', 'the token of the test');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.labels = ['bug', { name: 'Merged' }, 'verifying-on-main'];
  mocks.added = [];
  mocks.removed = [];
  mocks.updates = [];
  mocks.failing.clear();
  mocks.refusal = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(OVERDECK_HOME, { recursive: true, force: true });
});

describe('pan reopen on a GitHub issue', () => {
  it('removes the labels of the finished round by the names GitHub gave, keeps the others and adds in-progress', async () => {
    await reopenCommand('PAN-1', { force: true });

    expect(mocks.updates).toMatchObject([{ state: 'open' }]);
    expect(mocks.removed).toEqual(['Merged', 'verifying-on-main']);
    expect(mocks.added).toEqual(['in-progress']);
  });

  it('removes the others and goes on when one removal fails', async () => {
    mocks.failing.add('Merged');

    await reopenCommand('PAN-1', { force: true });

    expect(mocks.removed).toEqual(['verifying-on-main']);
    expect(mocks.added).toEqual(['in-progress']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Merged'));
  });

  it('writes nothing when the write is refused', async () => {
    mocks.refusal = 'another issue has this number';

    await reopenCommand('PAN-1', { force: true });

    expect([mocks.updates, mocks.removed, mocks.added]).toEqual([[], [], []]);
  });
});
