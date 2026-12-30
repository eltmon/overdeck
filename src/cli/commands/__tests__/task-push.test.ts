/**
 * PAN-6131: `pan task push` pushes the workspace the command runs in: the issue's feature
 * workspace, or its `-strike` or `-slot-<n>` sibling, found from the working directory.
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), create: vi.fn(), deft: vi.fn(async () => false) }));
vi.mock('../../../lib/github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));
vi.mock('../../../lib/forge.js', async (original) => ({ ...(await original<object>()), getForgeAdapter: () => ({ forge: 'github', createReviewArtifact: mocks.create }) }));
vi.mock('../../../lib/overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));
vi.mock('../../../lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: mocks.deft }));

import { privateTicketRepo, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { branchPushRepos, issueWorkspaceFromCwd, pushAndOpen } from '../task-push.js';

const PROJECT = '/srv/proj';

describe('issueWorkspaceFromCwd (PAN-6131)', () => {
  it.each([
    ['/srv/proj/workspaces/feature-pan-61', '/srv/proj/workspaces/feature-pan-61'],
    ['/srv/proj/workspaces/feature-pan-61/api/src', '/srv/proj/workspaces/feature-pan-61'],
    ['/srv/proj/workspaces/feature-pan-61-strike', '/srv/proj/workspaces/feature-pan-61-strike'],
    ['/srv/proj/workspaces/feature-pan-61-slot-2/fe', '/srv/proj/workspaces/feature-pan-61-slot-2'],
  ])('%s -> %s', (cwd, expected) => {
    expect(issueWorkspaceFromCwd(PROJECT, 'PAN-61', cwd)).toBe(expected);
  });

  it.each([
    '/srv/proj/workspaces/feature-pan-6131',
    '/srv/proj/workspaces/feature-pan-61-evil',
    '/srv/proj',
    '/srv/other/workspaces/feature-pan-61',
  ])('finds no workspace for %s', (cwd) => {
    expect(issueWorkspaceFromCwd(PROJECT, 'PAN-61', cwd)).toBeNull();
  });
});

describe('the pull request of a private ticket (PAN-8090)', () => {
  const URL = 'https://github.com/o/code/pull/7';
  let number = 500;
  let repo: PrivateTicketRepo;
  let strike: string;

  beforeEach(() => {
    repo = privateTicketRepo(`ABC-${++number}`);
    strike = join(repo.source, 'workspaces', `feature-abc-${number}-strike`);
    repo.git(repo.source, 'worktree', 'add', '-q', '-b', `strike/abc-${number}`, strike, 'main');
    commitIn(strike, 'fix: keep the last line');
    mocks.runGh.mockReset().mockResolvedValue({ stdout: ticketJson() });
    mocks.deft.mockReset().mockResolvedValue(false);
    // As the real one: an open pull request is found again.
    mocks.create.mockReset().mockImplementation(async () => ({ forge: 'github', url: URL, created: mocks.create.mock.calls.length === 1 }));
  });
  afterEach(() => repo.remove());

  const commitIn = (dir: string, message: string) => repo.git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  const push = async (dir: string) => (await pushAndOpen(repo.id, branchPushRepos(repo.id, dir)))[0]!;

  it('is opened by the push of a strike, which prints its address', async () => {
    expect(await push(strike)).toMatchObject({ ok: true, branch: `strike/abc-${number}`, message: expect.stringContaining(URL) });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({
      title: `${repo.id}: fix: keep the last line`, body: `**Issue:** ${repo.id}\n\n- fix: keep the last line`,
      sourceBranch: `strike/abc-${number}`, targetBranch: 'main', repository: 'o/code', cwd: strike,
    });
  });

  it('is found again by a later push', async () => {
    await push(strike);
    commitIn(strike, 'fix: another line');
    expect(await push(strike)).toMatchObject({ ok: true, message: expect.stringContaining(URL) });
    expect((await mocks.create.mock.results[1]!.value).created).toBe(false);
  });

  it('is not opened for a refused push', async () => {
    commitIn(strike, 'fix: store\n\nCloses #1');
    expect(await push(strike)).toMatchObject({ ok: false });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('says that the branch is pushed when the forge refuses it', async () => {
    mocks.create.mockReset().mockRejectedValue(new Error('rate limit'));
    expect(await push(strike)).toMatchObject({ ok: false, message: expect.stringMatching(/is pushed, but its pull request could not be opened: rate limit/) });
  });

  it('is left to pan done for a feature branch, but not on the pipeline of Deft', async () => {
    commitIn(repo.workspace, 'fix: store');
    expect(await push(repo.workspace)).toMatchObject({ ok: true, branch: repo.branch });
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.deft.mockResolvedValue(true);
    expect((await push(repo.workspace)).message).toContain(URL);
  });

  it('is left to the agent of a strike in a project with one repository', async () => {
    repo.register({ issues_repo: undefined });
    expect((await push(strike)).message).not.toContain(URL);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
