import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn<[string, string[], any?], Promise<{ stdout: string; stderr: string }>>(),
  createReviewArtifact: vi.fn(),
  readPlanIssueTitle: vi.fn(),
}));

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function exec() {
    throw new Error('exec is not used by this test');
  }
  function execFile() {
    throw new Error('execFile should be called through its promisify.custom shim');
  }
  (execFile as any)[kCustom] = mocks.execFile;
  return { exec, execFile };
});

vi.mock('../../../lib/project-repos.js', () => ({
  resolveProjectReposForIssue: () => null,
  computeWorkspaceRepoRoots: (_repos: unknown, issueId: string, workspacePath: string) => [{
    repoKey: issueId.toLowerCase(),
    dir: workspacePath,
    sourceBranch: `feature/${issueId.toLowerCase()}`,
    targetBranch: 'main',
    isPolyrepo: false,
  }],
}));

vi.mock('../../../lib/forge.js', () => ({
  getForgeAdapter: () => ({ forge: 'github', createReviewArtifact: mocks.createReviewArtifact }),
}));

vi.mock('../../../lib/review-artifact-title.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/review-artifact-title.js')>();
  return { ...actual, readPlanIssueTitle: mocks.readPlanIssueTitle };
});

vi.mock('../../../lib/overdeck/conversation-pull-requests.js', () => ({
  linkCreatedPullRequestToIssueConversations: () => {},
}));

const { openOrUpdatePullRequests } = await import('../done.js');

describe('openOrUpdatePullRequests PR title (PAN-6130)', () => {
  let workspacePath: string;

  beforeEach(() => {
    workspacePath = mkdtempSync(join(tmpdir(), 'pan-done-pr-title-'));
    mkdirSync(join(workspacePath, '.git'), { recursive: true });
    mocks.execFile.mockReset();
    mocks.createReviewArtifact.mockReset();
    mocks.readPlanIssueTitle.mockReset();
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'git' && args[0] === 'diff') throw new Error('has changes');
      return { stdout: '', stderr: '' };
    });
    mocks.createReviewArtifact.mockResolvedValue({ forge: 'github', created: true, url: 'https://github.com/eltmon/overdeck/pull/1' });
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('titles the PR "<ID>: <plan title>" when readPlanIssueTitle resolves a title', async () => {
    mocks.readPlanIssueTitle.mockResolvedValue('Fix the board');

    await openOrUpdatePullRequests('PAN-1', workspacePath);

    expect(mocks.createReviewArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'PAN-1: Fix the board' }),
    );
  });

  it('falls back to the bare issue id when readPlanIssueTitle resolves null', async () => {
    mocks.readPlanIssueTitle.mockResolvedValue(null);

    await openOrUpdatePullRequests('PAN-1', workspacePath);

    expect(mocks.createReviewArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'PAN-1' }),
    );
  });
});
