import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeSet } from '../merge-set.js';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  createReviewArtifact: vi.fn(),
  readPlanIssueTitle: vi.fn(),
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
  withRepoArtifactUrl: (mergeSet: MergeSet, repoKey: string, artifactUrl: string, artifactId?: string) => ({
    ...mergeSet,
    repos: mergeSet.repos.map((repo) => (repo.repoKey === repoKey ? { ...repo, artifactUrl, artifactId } : repo)),
  }),
  withRepoState: (mergeSet: MergeSet, repoKey: string, patch: Record<string, unknown>) => ({
    ...mergeSet,
    repos: mergeSet.repos.map((repo) => (repo.repoKey === repoKey ? { ...repo, ...patch } : repo)),
  }),
}));

// PAN-6850: no registered checkout here; the resolver has its own real-git tests.
vi.mock('../git/trusted-git-env.js', () => ({ workspaceRootGitEnv: async () => process.env }));
vi.mock('../forge.js', () => ({
  getForgeAdapter: () => ({ forge: 'github', createReviewArtifact: mocks.createReviewArtifact }),
}));

vi.mock('../review-artifact-title.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../review-artifact-title.js')>();
  return { ...actual, readPlanIssueTitle: mocks.readPlanIssueTitle };
});

vi.mock('../activity-logger.js', () => ({ emitActivityEntry: () => {} }));
vi.mock('../overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));

const { createReviewArtifactsForIssue } = await import('../review-artifacts.js');

let workspacePath: string;

function makeMergeSet(issueId: string): MergeSet {
  return {
    issueId,
    projectKey: 'overdeck',
    projectPath: workspacePath,
    workspaceType: 'monorepo',
    status: 'draft',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    repos: [{
      repoKey: issueId.toLowerCase(),
      repoPath: workspacePath,
      forge: 'github',
      sourceBranch: `feature/${issueId.toLowerCase()}`,
      targetBranch: 'main',
      repoReview: 'pending',
      repoTests: 'pending',
      rebaseStatus: 'pending',
      repoVerification: 'pending',
      repoMerge: 'pending',
      mergeOrder: 1,
      required: true,
    }],
  };
}

describe('createReviewArtifactsForIssue title (PAN-6130)', () => {
  beforeEach(() => {
    workspacePath = mkdtempSync(join(tmpdir(), 'review-artifacts-title-'));
    mkdirSync(join(workspacePath, '.git'), { recursive: true });
    mocks.exec.mockReset();
    mocks.createReviewArtifact.mockReset();
    mocks.readPlanIssueTitle.mockReset();
    mocks.exec.mockImplementation(async (command: string) => {
      if (command.includes('git diff --quiet')) throw Object.assign(new Error('has changes'), { code: 1 });
      return { stdout: '', stderr: '' };
    });
    mocks.createReviewArtifact.mockResolvedValue({ forge: 'github', created: true, url: 'https://github.com/eltmon/overdeck/pull/1' });
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('titles the PR "<ID>: <plan title>" when readPlanIssueTitle resolves a title', async () => {
    mocks.readPlanIssueTitle.mockResolvedValue('Fix the board');

    await createReviewArtifactsForIssue('PAN-1', workspacePath);

    expect(mocks.createReviewArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'PAN-1: Fix the board' }),
    );
  });

  it('falls back to the bare issue id when readPlanIssueTitle resolves null', async () => {
    mocks.readPlanIssueTitle.mockResolvedValue(null);

    await createReviewArtifactsForIssue('PAN-1', workspacePath);

    expect(mocks.createReviewArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'PAN-1' }),
    );
  });
});
