import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
const listIssueConversations = vi.hoisted(() => vi.fn());
const getConversationByTmuxSession = vi.hoisted(() => vi.fn());
const listIssueCostConversations = vi.hoisted(() => vi.fn());
const isAlive = vi.hoisted(() => vi.fn());
const resolveJsonlPath = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/lib/overdeck/conversations.js', () => ({ getConversationByTmuxSession, listIssueConversations }));
vi.mock('../../../../src/lib/costs/issue-conversations.js', () => ({ listIssueCostConversations }));
vi.mock('../../../../src/lib/agents/liveness.js', () => ({
  isAlive,
  isConfirmedDead: (verdict: { alive: boolean; reason?: string }) => !verdict.alive && verdict.reason !== 'runtime-indeterminate',
}));
vi.mock('../../../../src/lib/agents/transcript-resolver.js', () => ({ resolveJsonlPath }));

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
  const fixFor = (working: boolean) => prOutsidePipelineFix({
    issueId: 'PAN-1', prNumber: 7, projectPath: '/repo', worktreePath: '/home/me/hoff', conversation: { name: '20261219-6193', working },
  });

  it('never tells the operator to detach the worktree of a working conversation', () => {
    expect(fixFor(true)).toContain('Conversation 20261219-6193 is still working on PR #7 (feature/pan-1) in /home/me/hoff');
    expect(fixFor(true)).toContain('do not detach that worktree');
    expect(fixFor(true)).not.toContain('git -C /home/me/hoff');
  });

  it('keeps the commands for an idle conversation and says to check it first', () => {
    expect(fixFor(false)).toContain('Conversation 20261219-6193 is open there but idle: check that it has finished.');
    expect(fixFor(false)).toContain('`git -C /home/me/hoff switch --detach`');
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

  it('names the working conversation that uses the worktree (PAN-6824)', async () => {
    const liveConversation = vi.fn(async () => ({ name: '20261219-6193', working: true }));
    const detail = await readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7,
      listWorktrees: async () => 'worktree /home/me/hoff\nHEAD def\nbranch refs/heads/feature/pan-1\n',
      deps: { ...noRegistry, liveConversation },
    });
    expect(liveConversation).toHaveBeenCalledWith('PAN-1', '/home/me/hoff');
    expect(detail).toEqual({
      prNumber: 7,
      worktreePath: '/home/me/hoff',
      workingConversation: '20261219-6193',
      fix: prOutsidePipelineFix({
        issueId: 'PAN-1', prNumber: 7, projectPath, worktreePath: '/home/me/hoff', conversation: { name: '20261219-6193', working: true },
      }),
    });
  });

  describe('the default live-conversation lookup (PAN-6824)', () => {
    const row = (name: string, cwd: string) => ({ name, cwd, tmuxSession: `conv-${name}`, harness: 'claude-code' });
    const NOW = new Date('2026-12-19T15:00:00.000Z');
    const transcript = (name: string, minutesAgo: number) => {
      const path = join(projectPath, `${name}.jsonl`);
      writeFileSync(path, '');
      const at = new Date(NOW.getTime() - minutesAgo * 60_000);
      utimesSync(path, at, at);
      return path;
    };
    const read = () => readPrOutsidePipeline({
      issueId: 'PAN-1', projectPath, prNumber: 7,
      listWorktrees: async () => 'worktree /home/me/hoff\nHEAD def\nbranch refs/heads/feature/pan-1\n',
      deps: { registryPath: () => null, remoteMetadata: () => null },
    });

    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      listIssueCostConversations.mockReturnValue([]);
      resolveJsonlPath.mockImplementation(async (session: string) => transcript(session, 1));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('picks the live row in the worktree and ignores rows in other directories', async () => {
      listIssueConversations.mockReturnValue([
        row('elsewhere', '/home/me/hoff-2'), row('dead', '/home/me/hoff'), row('live', '/home/me/hoff/src'),
      ]);
      isAlive.mockImplementation(async (session: string) => ({ alive: session !== 'conv-dead' }));
      expect((await read())?.workingConversation).toBe('live');
      expect(isAlive).not.toHaveBeenCalledWith('conv-elsewhere', expect.anything());
    });

    it('keeps the detach fix when no linked conversation is live', async () => {
      listIssueConversations.mockReturnValue([row('dead', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: false });
      const detail = await read();
      expect(detail?.workingConversation).toBeUndefined();
      expect(detail?.fix).toContain('`git -C /home/me/hoff switch --detach`');
    });

    it('does not call an open but idle conversation working, and keeps the commands', async () => {
      listIssueConversations.mockReturnValue([row('idle-new', '/home/me/hoff'), row('idle-old', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: true });
      for (const file of [transcript('old', 31), null]) {
        resolveJsonlPath.mockResolvedValue(file);
        const detail = await read();
        expect(detail?.workingConversation).toBeUndefined();
        expect(detail?.fix).toContain('Conversation idle-new is open there but idle');
        expect(detail?.fix).toContain('`git -C /home/me/hoff switch --detach`');
      }
    });

    it('finds an unlinked chat that works in the worktree through its cost record (PAN-6829)', async () => {
      listIssueConversations.mockReturnValue([]);
      listIssueCostConversations.mockReturnValue(['conv-chat', 'conv-archived']);
      getConversationByTmuxSession.mockImplementation((session: string) => (session === 'conv-chat' ? row('chat', '/home/me/hoff') : null));
      isAlive.mockResolvedValue({ alive: true });
      const detail = await read();
      expect(detail?.workingConversation).toBe('chat');
      expect(detail?.fix).not.toContain('git -C /home/me/hoff');
    });

    it('names a conversation whose liveness probe is inconclusive (PAN-6829)', async () => {
      listIssueConversations.mockReturnValue([row('unsure', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
      resolveJsonlPath.mockResolvedValue(transcript('unsure', 45));
      expect((await read())?.fix).toContain('Conversation unsure is open there but idle');
    });

    it('trusts the terminal backend when a long command keeps the transcript quiet', async () => {
      listIssueConversations.mockReturnValue([row('busy', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: true, backendState: 'working' });
      resolveJsonlPath.mockResolvedValue(transcript('busy', 45));
      expect((await read())?.workingConversation).toBe('busy');
    });

    it('prefers a working conversation over a newer idle one', async () => {
      listIssueConversations.mockReturnValue([row('idle-new', '/home/me/hoff'), row('busy-old', '/home/me/hoff')]);
      isAlive.mockResolvedValue({ alive: true });
      resolveJsonlPath.mockImplementation(async (session: string) => transcript(session, session === 'conv-busy-old' ? 1 : 99));
      expect((await read())?.workingConversation).toBe('busy-old');
    });

    it('keeps the worktree detail when the conversations read fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      listIssueConversations.mockImplementation(() => { throw new Error('db locked'); });
      expect(await read()).toMatchObject({ prNumber: 7, worktreePath: '/home/me/hoff' });
      warn.mockRestore();
    });
  });

  it('does not look for a conversation when no worktree holds the branch', async () => {
    const liveConversation = vi.fn(async () => ({ name: '20261219-6193', working: true }));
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
