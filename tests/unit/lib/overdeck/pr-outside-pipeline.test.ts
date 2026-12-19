import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
const listIssueConversations = vi.hoisted(() => vi.fn());
const isAlive = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/lib/overdeck/conversations.js', () => ({ listIssueConversations }));
vi.mock('../../../../src/lib/agents/liveness.js', () => ({ isAlive }));

import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';
import {
  findBranchWorktree,
  pipelineBranchFor,
  prOutsidePipelineFix,
  readPrOutsidePipeline,
} from '../../../../src/lib/overdeck/pr-outside-pipeline.js';

const PORCELAIN = [
  'worktree /repo',
  'HEAD 1111111111111111111111111111111111111111',
  'branch refs/heads/main',
  '',
  'worktree /repo/workspaces/feature-pan-1',
  'HEAD 2222222222222222222222222222222222222222',
  'branch refs/heads/feature/pan-1',
  '',
  'worktree /home/me/Projects/hoff-pan-1',
  'HEAD 3333333333333333333333333333333333333333',
  'branch refs/heads/feature/pan-1',
  '',
  'worktree /gone/hoff-pan-2',
  'HEAD 4444444444444444444444444444444444444444',
  'branch refs/heads/feature/pan-2',
  'prunable gitdir file points to non-existent location',
  '',
].join('\n');

describe('pipelineBranchFor', () => {
  it('lower-cases the issue id into the feature branch', () => {
    expect(pipelineBranchFor('PAN-1')).toBe('feature/pan-1');
  });
});

describe('findBranchWorktree', () => {
  it('returns the handoff worktree that holds the branch, skipping the excluded canonical path', () => {
    expect(findBranchWorktree(PORCELAIN, 'feature/pan-1', '/repo/workspaces/feature-pan-1')).toBe('/home/me/Projects/hoff-pan-1');
  });

  it('returns null when only the excluded canonical path holds the branch', () => {
    const onlyCanonical = PORCELAIN.split('\n\n').filter((block) => !block.includes('hoff-pan-1')).join('\n\n');
    expect(findBranchWorktree(onlyCanonical, 'feature/pan-1', '/repo/workspaces/feature-pan-1')).toBeNull();
  });

  it('skips a prunable entry', () => {
    expect(findBranchWorktree(PORCELAIN, 'feature/pan-2', '/repo/workspaces/feature-pan-2')).toBeNull();
  });

  it('returns null when no worktree holds the branch', () => {
    expect(findBranchWorktree(PORCELAIN, 'feature/pan-9', '/repo/workspaces/feature-pan-9')).toBeNull();
  });
});

describe('prOutsidePipelineFix', () => {
  it('names the blocking worktree and the exact commands when a worktree holds the branch', () => {
    const fix = prOutsidePipelineFix({ issueId: 'pan-1', prNumber: 7, projectPath: '/repo', worktreePath: '/home/me/hoff' });
    expect(fix).toContain('PR #7 (feature/pan-1) is checked out in /home/me/hoff');
    expect(fix).toContain('`git -C /home/me/hoff switch --detach`');
    expect(fix).not.toContain('worktree remove');
    expect(fix).toContain('`pan review request PAN-1`');
  });

  it('tells the operator to adopt the branch when no worktree holds it', () => {
    const fix = prOutsidePipelineFix({ issueId: 'PAN-1', prNumber: 7, projectPath: '/repo' });
    expect(fix).toContain('PR #7 (feature/pan-1) was opened outside a pipeline workspace');
    expect(fix).toContain('`pan review request PAN-1`');
    expect(fix).not.toContain('worktree remove');
  });
});

describe('prOutsidePipelineFix with a live conversation (PAN-6824)', () => {
  it('names the conversation and never tells the operator to detach its worktree', () => {
    const fix = prOutsidePipelineFix({
      issueId: 'PAN-1', prNumber: 7, projectPath: '/repo', worktreePath: '/home/me/hoff', conversation: '20261219-6193',
    });
    expect(fix).toContain('Conversation 20261219-6193 still has PR #7 (feature/pan-1) open in /home/me/hoff');
    expect(fix).toContain('Do not detach that worktree while the conversation is working');
    expect(fix).not.toContain('git -C /home/me/hoff');
  });
});

describe('readPrOutsidePipeline', () => {
  let projectPath: string;
  const noRegistry = { registryPath: () => null, remoteMetadata: () => null, liveConversation: async () => null };

  function makeWorkspace(): string {
    const ws = join(projectPath, 'workspaces', 'feature-pan-1');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, '.git'), 'gitdir: /repo/.git/worktrees/feature-pan-1\n');
    return ws;
  }

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'pan-4605-outside-pr-'));
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('returns a detail naming the worktree that holds the branch when no workspace exists', async () => {
    const porcelain = `worktree ${projectPath}\nHEAD abc\nbranch refs/heads/main\n\nworktree /home/me/hoff\nHEAD def\nbranch refs/heads/feature/pan-1\n`;
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees: async () => porcelain, deps: noRegistry,
    });
    expect(detail).toEqual({
      prNumber: 7,
      worktreePath: '/home/me/hoff',
      fix: prOutsidePipelineFix({ issueId: 'PAN-1', prNumber: 7, projectPath, worktreePath: '/home/me/hoff' }),
    });
  });

  it('names the live conversation that uses the worktree (PAN-6824)', async () => {
    const liveConversation = vi.fn(async () => '20261219-6193');
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7,
      listWorktrees: async () => 'worktree /home/me/hoff\nHEAD def\nbranch refs/heads/feature/pan-1\n',
      deps: { ...noRegistry, liveConversation },
    });
    expect(liveConversation).toHaveBeenCalledWith('PAN-1', '/home/me/hoff');
    expect(detail).toEqual({
      prNumber: 7,
      worktreePath: '/home/me/hoff',
      conversation: '20261219-6193',
      fix: prOutsidePipelineFix({ issueId: 'PAN-1', prNumber: 7, projectPath, worktreePath: '/home/me/hoff', conversation: '20261219-6193' }),
    });
  });

  describe('the default live-conversation lookup (PAN-6824)', () => {
    const row = (name: string, cwd: string) => ({ name, cwd, tmuxSession: `conv-${name}`, harness: 'claude-code' });
    const read = () => readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7,
      listWorktrees: async () => 'worktree /home/me/hoff\nHEAD def\nbranch refs/heads/feature/pan-1\n',
      deps: { registryPath: () => null, remoteMetadata: () => null },
    });

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('picks the newest live row in the worktree and ignores rows in other directories', async () => {
      listIssueConversations.mockReturnValue([
        row('elsewhere', '/home/me/hoff-2'), row('dead', '/home/me/hoff'), row('live', '/home/me/hoff/src'),
      ]);
      isAlive.mockImplementation(async (session: string) => ({ alive: session !== 'conv-dead' }));
      expect((await read())?.conversation).toBe('live');
      expect(isAlive).not.toHaveBeenCalledWith('conv-elsewhere', expect.anything());
    });

    it('keeps the detach fix when no linked conversation is live', async () => {
      listIssueConversations.mockReturnValue([row('dead', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: false });
      const detail = await read();
      expect(detail?.conversation).toBeUndefined();
      expect(detail?.fix).toContain('`git -C /home/me/hoff switch --detach`');
    });

    it('keeps the worktree detail when the conversations read fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      listIssueConversations.mockImplementation(() => { throw new Error('db locked'); });
      expect(await read()).toMatchObject({ prNumber: 7, worktreePath: '/home/me/hoff' });
      warn.mockRestore();
    });
  });

  it('does not look for a conversation when no worktree holds the branch', async () => {
    const liveConversation = vi.fn(async () => '20261219-6193');
    await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees: async () => '', deps: { ...noRegistry, liveConversation },
    });
    expect(liveConversation).not.toHaveBeenCalled();
  });

  it('returns the journaled fix when the workspace journal ends with workspace.adoption-failed', async () => {
    const ws = makeWorkspace();
    appendPipelineEntry(ws, { type: 'review.requested', issueId: 'PAN-1' });
    appendPipelineEntry(ws, { type: 'workspace.adoption-failed', issueId: 'PAN-1', data: { reason: 'head-moved', fix: 'journaled fix' } });
    const listWorktrees = vi.fn(async () => '');

    const detail = await readPrOutsidePipeline({ issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees, deps: noRegistry });

    expect(detail).toEqual({ prNumber: 7, fix: 'journaled fix' });
    expect(listWorktrees).not.toHaveBeenCalled();
  });

  it('returns undefined when the workspace journal ends with review.requested', async () => {
    const ws = makeWorkspace();
    appendPipelineEntry(ws, { type: 'workspace.adoption-failed', issueId: 'PAN-1', data: { fix: 'old' } });
    appendPipelineEntry(ws, { type: 'review.requested', issueId: 'PAN-1' });

    const detail = await readPrOutsidePipeline({ issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees: async () => '', deps: noRegistry });

    expect(detail).toBeUndefined();
  });

  it('resolves to a detail without worktreePath when listWorktrees rejects', async () => {
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees: async () => { throw new Error('git failed'); }, deps: noRegistry,
    });
    expect(detail).toEqual({ prNumber: 7, fix: prOutsidePipelineFix({ issueId: 'PAN-1', prNumber: 7, projectPath }) });
  });

  it('does not let a stale registry row pointing at a missing directory hide the PR', async () => {
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1',
      projectPath,
      prNumber: 7,
      listWorktrees: async () => '',
      deps: { registryPath: () => join(projectPath, 'reaped-workspace'), remoteMetadata: () => null },
    });
    expect(detail).toEqual({ prNumber: 7, fix: prOutsidePipelineFix({ issueId: 'PAN-1', prNumber: 7, projectPath }) });
  });

  it('returns undefined for a remote workspace', async () => {
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7, listWorktrees: async () => '',
      deps: { registryPath: () => null, remoteMetadata: () => ({ vmName: 'vm-1' }) },
    });
    expect(detail).toBeUndefined();
  });
});
