/**
 * PAN-7128 WI-16: for an operator-push issue, createReviewArtifactsForIssue
 * finds the operator's pull request and never creates one.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeSet } from '../merge-set.js';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  createReviewArtifact: vi.fn(),
  discoverArtifact: vi.fn(),
  policy: 'operator' as 'agent' | 'operator',
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const exec = vi.fn();
  (exec as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.exec;
  return { ...actual, exec };
});
vi.mock('../merge-set.js', () => ({
  ensureMergeSetForIssue: (issueId: string) => makeMergeSet(issueId),
  upsertMergeSet: () => {},
  withRepoArtifactUrl: (mergeSet: MergeSet) => mergeSet,
  withRepoState: (mergeSet: MergeSet) => mergeSet,
}));
vi.mock('../git/trusted-git-env.js', () => ({ workspaceRootGitEnv: async () => process.env }));
vi.mock('../forge.js', () => ({
  getForgeAdapter: () => ({ forge: 'github', createReviewArtifact: mocks.createReviewArtifact, discoverArtifact: mocks.discoverArtifact }),
}));
vi.mock('../review-artifact-title.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review-artifact-title.js')>()),
  readPlanIssueTitle: async () => 'Title',
}));
vi.mock('../activity-logger.js', () => ({ emitActivityEntry: () => {} }));
vi.mock('../overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));
vi.mock('../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/push-policy.js')>()),
  issuePushPolicy: () => mocks.policy,
}));

const { createReviewArtifactsForIssue } = await import('../review-artifacts.js');

let workspacePath: string;

function makeMergeSet(issueId: string): MergeSet {
  return {
    issueId, projectKey: 'overdeck', projectPath: workspacePath, workspaceType: 'monorepo', status: 'draft',
    createdAt: 'x', updatedAt: 'x',
    repos: [{
      repoKey: 'app', repoPath: workspacePath, forge: 'github', sourceBranch: 'feature/pan-1', targetBranch: 'main',
      repoReview: 'pending', repoTests: 'pending', rebaseStatus: 'pending', repoVerification: 'pending', repoMerge: 'pending',
      mergeOrder: 1, required: true,
    }],
  } as MergeSet;
}

beforeEach(() => {
  workspacePath = mkdtempSync(join(tmpdir(), 'review-artifacts-policy-'));
  mkdirSync(join(workspacePath, '.git'), { recursive: true });
  mocks.exec.mockReset();
  mocks.exec.mockImplementation(async (command: string) => {
    if (command.includes('git diff --quiet')) throw Object.assign(new Error('has changes'), { code: 1 });
    return { stdout: '', stderr: '' };
  });
  mocks.createReviewArtifact.mockReset();
  mocks.discoverArtifact.mockReset();
  mocks.policy = 'operator';
});

afterEach(() => {
  rmSync(workspacePath, { recursive: true, force: true });
});

describe('createReviewArtifactsForIssue for an operator-push issue (PAN-7128)', () => {
  it('returns the open pull request the operator opened (ac3)', async () => {
    mocks.discoverArtifact.mockResolvedValue({ forge: 'github', created: false, url: 'https://github.com/o/r/pull/3', id: '3' });
    const { artifacts } = await createReviewArtifactsForIssue('PAN-1', workspacePath);
    expect(artifacts).toEqual([{ repoKey: 'app', created: false, skipped: false, url: 'https://github.com/o/r/pull/3', id: '3' }]);
    expect(mocks.discoverArtifact).toHaveBeenCalledWith(expect.objectContaining({ sourceBranch: 'feature/pan-1' }));
    expect(mocks.createReviewArtifact).not.toHaveBeenCalled();
  });

  it('creates no pull request when the operator has opened none (ac3)', async () => {
    mocks.discoverArtifact.mockResolvedValue(null);
    const { artifacts } = await createReviewArtifactsForIssue('PAN-1', workspacePath);
    expect(artifacts).toEqual([{ repoKey: 'app', created: false, skipped: true }]);
    expect(mocks.createReviewArtifact).not.toHaveBeenCalled();
  });

  it('still creates the pull request for an ordinary issue', async () => {
    mocks.policy = 'agent';
    mocks.createReviewArtifact.mockResolvedValue({ forge: 'github', created: true, url: 'https://github.com/o/r/pull/4', id: '4' });
    await createReviewArtifactsForIssue('PAN-1', workspacePath);
    expect(mocks.createReviewArtifact).toHaveBeenCalledOnce();
    expect(mocks.discoverArtifact).not.toHaveBeenCalled();
  });
});
