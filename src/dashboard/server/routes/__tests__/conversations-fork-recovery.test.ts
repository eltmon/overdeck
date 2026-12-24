import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect } from 'effect';
import { withHandoffBranchRule } from '../../../../lib/overdeck/handoff-branch-rule.js';

const mocks = vi.hoisted(() => ({
  deliverAgentMessage: vi.fn(),
  waitForReadySignal: vi.fn(),
  getAgentRuntimeStateSync: vi.fn(),
  generateSummaryForFork: vi.fn(),
  authorHandoffExternal: vi.fn(),
  getTranscriptAdapter: vi.fn(),
}));

vi.mock('../../../../lib/agents.js', async () => {
  const actual = await vi.importActual('../../../../lib/agents.js');
  return {
    ...(actual as object),
    deliverAgentMessage: mocks.deliverAgentMessage,
    waitForReadySignal: mocks.waitForReadySignal,
    getAgentRuntimeStateSync: mocks.getAgentRuntimeStateSync,
    clearReadySignal: vi.fn(),
  };
});

vi.mock('../../../../lib/conversations/summary-fork.js', async () => {
  const actual = await vi.importActual('../../../../lib/conversations/summary-fork.js');
  return {
    ...(actual as object),
    generateSummaryForFork: mocks.generateSummaryForFork,
    authorHandoffExternal: mocks.authorHandoffExternal,
  };
});

vi.mock('../../../../lib/conversations/transcript-adapter.js', () => ({
  getTranscriptAdapter: mocks.getTranscriptAdapter,
}));

let TEST_HOME: string;
let sourceSessionFile: string;
let sessionAlive: Map<string, boolean>;
let harnessAlive: Map<string, boolean>;
const spawnCalls: string[] = [];
const waitCalls: string[] = [];

async function resetDb() {
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
}

async function createForkPair(options: { forkStatus?: string; forkMode?: 'summary' | 'handoff' | 'plain'; title?: string } = {}) {
  const { createConversation, setForkRequest } = await import('../../../../lib/overdeck/conversations.js');
  const { buildForkRequest } = await import('../../../../lib/overdeck/conversation-forks.js');

  const parent = createConversation({
    name: 'source-conv',
    tmuxSession: 'conv-source-conv',
    cwd: TEST_HOME,
    claudeSessionId: 'source-session',
    title: 'Source conversation',
    harness: 'claude-code',
  });
  const fork = createConversation({
    name: 'fork-conv',
    tmuxSession: 'conv-fork-conv',
    cwd: TEST_HOME,
    claudeSessionId: 'fork-session',
    title: 'Fork conversation',
    harness: 'claude-code',
    forkStatus: options.forkStatus ?? null,
  });
  setForkRequest(fork.name, JSON.stringify(buildForkRequest({
    parentConversationName: parent.name,
    sessionId: 'fork-session',
    forkMode: options.forkMode ?? 'handoff',
    localSummaryOnly: false,
    includeThinkingInSummary: false,
    handoffAuthor: 'external',
    ...(options.title !== undefined ? { title: options.title } : {}),
  })));
  return { parent, fork };
}

beforeEach(async () => {
  await resetDb();
  TEST_HOME = join(tmpdir(), `pan-1744-fork-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(TEST_HOME, { recursive: true });
  sourceSessionFile = join(TEST_HOME, 'source.jsonl');
  writeFileSync(sourceSessionFile, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'continue' } })}\n`);
  process.env.OVERDECK_HOME = TEST_HOME;
  process.env.OVERDECK_DOCKER_WORKSPACE = '1';

  sessionAlive = new Map();
  harnessAlive = new Map();
  spawnCalls.length = 0;
  waitCalls.length = 0;

  mocks.deliverAgentMessage.mockReset().mockResolvedValue({ ok: true, path: 'tmux' });
  mocks.waitForReadySignal.mockReset().mockResolvedValue(true);
  mocks.getAgentRuntimeStateSync.mockReset().mockImplementation((sessionName: string) => (
    harnessAlive.get(sessionName) ? { state: 'active' } : null
  ));
  mocks.generateSummaryForFork.mockReset().mockResolvedValue({ summary: '## Summary\n\nContinue from here.' });
  mocks.authorHandoffExternal.mockReset();
  mocks.getTranscriptAdapter.mockReset().mockReturnValue({
    name: 'claude-code',
    supportsPlainForkAsSource: true,
    supportsSourceAuthoredHandoff: true,
    resolveSessionFile: vi.fn(async () => sourceSessionFile),
  });

  const {
    __setForkPipelineRuntimeOverridesForTest,
    waitForInFlightForkPipelines,
  } = await import('../../../../lib/overdeck/conversation-forks.js');
  await waitForInFlightForkPipelines(0);
  __setForkPipelineRuntimeOverridesForTest({
    sessionExists: async (sessionName: string) => sessionAlive.get(sessionName) ?? false,
    isHarnessProcessAlive: async (sessionName: string) => harnessAlive.get(sessionName) ?? false,
    spawnConversationSession: async (tmuxSession: string) => {
      spawnCalls.push(tmuxSession);
      sessionAlive.set(tmuxSession, true);
      harnessAlive.set(tmuxSession, true);
    },
    waitForTmuxSession: async (tmuxSession: string) => {
      waitCalls.push(tmuxSession);
    },
    getAgentRuntimeStateSync: mocks.getAgentRuntimeStateSync,
  });
}, 15_000);

afterEach(async () => {
  const {
    __resetForkPipelineRuntimeOverridesForTest,
    waitForInFlightForkPipelines,
  } = await import('../../../../lib/overdeck/conversation-forks.js');
  __resetForkPipelineRuntimeOverridesForTest();
  await waitForInFlightForkPipelines(0);
  await resetDb();
  delete process.env.OVERDECK_HOME;
  delete process.env.OVERDECK_DOCKER_WORKSPACE;
  rmSync(TEST_HOME, { recursive: true, force: true });
}, 15_000);

describe('fork pipeline recovery and re-entry', () => {
  it('re-enters a handoff fork without re-authoring or double-spawning when doc and live session already exist', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { runForkPipeline } = await import('../../../../lib/overdeck/conversation-forks.js');
    const { parent } = await createForkPair({ forkMode: 'handoff' });
    const docPath = join(TEST_HOME, 'handoff.md');
    const docText = '## Suggested skills\n\nContinue with the fork recovery fix and keep the existing handoff document. '.repeat(4);
    mocks.authorHandoffExternal.mockImplementation(async () => {
      writeFileSync(docPath, docText);
      return { docText, docPath };
    });

    await runForkPipeline('fork-conv', parent, 'fork-session', undefined, 'handoff', false, false, undefined, 'focus', 'external');
    await runForkPipeline('fork-conv', parent, 'fork-session', undefined, 'handoff', false, false, undefined, 'focus', 'external');

    expect(mocks.authorHandoffExternal).toHaveBeenCalledTimes(1);
    expect(spawnCalls).toEqual(['conv-fork-conv']);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(2);
    expect(getConversationByName('fork-conv')?.forkStatus).toBeNull();
  });

  it('recreates a tmux keep-alive corpse instead of treating session existence as a reusable fork runtime', async () => {
    const { runForkPipeline } = await import('../../../../lib/overdeck/conversation-forks.js');
    const { parent } = await createForkPair({ forkMode: 'summary' });
    sessionAlive.set('conv-fork-conv', true);
    harnessAlive.set('conv-fork-conv', false);

    await runForkPipeline('fork-conv', parent, 'fork-session', undefined, 'summary', false, false);

    expect(spawnCalls).toEqual(['conv-fork-conv']);
    expect(waitCalls).toEqual(['conv-fork-conv']);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'conv-fork-conv',
      '## Summary\n\nContinue from here.',
      'summary-fork',
      'auto',
      { origin: 'handoff' },
    );
  });

  it('marks a tmux-alive runtime-active fork recovered without killing or re-running the pipeline', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'spawning', forkMode: 'handoff' });
    sessionAlive.set('conv-fork-conv', true);
    harnessAlive.set('conv-fork-conv', true);

    await expect(recoverStuckForks()).resolves.toBe(1);

    const recovered = getConversationByName('fork-conv');
    expect(recovered?.forkStatus).toBeNull();
    expect(recovered?.forkRetryCount).toBe(0);
    expect(spawnCalls).toEqual([]);
    expect(mocks.authorHandoffExternal).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('salvages a retry-capped fork when its successor harness is already active', async () => {
    const { getConversationByName, incrementForkRetryCount } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'spawning', forkMode: 'handoff' });
    incrementForkRetryCount('fork-conv');
    incrementForkRetryCount('fork-conv');
    sessionAlive.set('conv-fork-conv', true);
    harnessAlive.set('conv-fork-conv', true);

    await expect(recoverStuckForks()).resolves.toBe(1);

    const recovered = getConversationByName('fork-conv');
    expect(recovered?.forkStatus).toBeNull();
    expect(recovered?.forkRetryCount).toBe(2);
    expect(spawnCalls).toEqual([]);
    expect(mocks.authorHandoffExternal).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('ends the row (not just fails forkStatus) when a retry-capped fork has no live successor to salvage (PAN-3860)', async () => {
    const { getConversationByName, incrementForkRetryCount } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'spawning', forkMode: 'handoff' });
    incrementForkRetryCount('fork-conv');
    incrementForkRetryCount('fork-conv');
    // Neither the tmux session nor a harness process survived the restart —
    // there is nothing to salvage, and no in-memory pipeline can resume.
    sessionAlive.set('conv-fork-conv', false);
    harnessAlive.set('conv-fork-conv', false);

    await expect(recoverStuckForks()).resolves.toBe(0);

    const recovered = getConversationByName('fork-conv');
    expect(recovered?.forkStatus).toBe('failed');
    expect(recovered?.forkError).toMatch(/retry limit/i);
    // The conversation-lifecycle sweeper's PAN-3860 skip only protects a
    // non-'failed' forkStatus — a row left status='active' here would never
    // be revisited by anything and would show as phantom-active forever.
    expect(recovered?.status).toBe('ended');
  });

  it('ends the row when a dashboard restart lost the fork request before it was ever persisted (PAN-3860)', async () => {
    const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    createConversation({
      name: 'orphan-fork-conv',
      tmuxSession: 'conv-orphan-fork-conv',
      cwd: TEST_HOME,
      claudeSessionId: 'orphan-fork-session',
      title: 'Orphaned fork',
      harness: 'claude-code',
      forkStatus: 'handoff',
      // No setForkRequest() call — the row was created but the crash landed
      // before the fork-request metadata was persisted.
    });

    await expect(recoverStuckForks()).resolves.toBe(0);

    const recovered = getConversationByName('orphan-fork-conv');
    expect(recovered?.forkStatus).toBe('failed');
    expect(recovered?.forkError).toMatch(/restarted during fork/i);
    expect(recovered?.status).toBe('ended');
  });

  it('re-enters a stale runtime-active tmux corpse instead of clearing fork status', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'handoff', forkMode: 'handoff' });
    sessionAlive.set('conv-fork-conv', true);
    harnessAlive.set('conv-fork-conv', false);
    mocks.getAgentRuntimeStateSync.mockReturnValue({ state: 'active' });
    const docPath = join(TEST_HOME, 'corpse-recovery-handoff.md');
    const docText = '## Suggested skills\n\nRe-enter the fork because the tmux session is only a keep-alive corpse. '.repeat(4);
    mocks.authorHandoffExternal.mockImplementation(async () => {
      writeFileSync(docPath, docText);
      return { docText, docPath };
    });

    await expect(recoverStuckForks()).resolves.toBe(1);

    const recovered = getConversationByName('fork-conv');
    expect(mocks.authorHandoffExternal).toHaveBeenCalledTimes(1);
    expect(spawnCalls).toEqual(['conv-fork-conv']);
    expect(waitCalls).toEqual(['conv-fork-conv']);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith('conv-fork-conv', withHandoffBranchRule(docText), 'handoff', 'auto', { origin: 'handoff' });
    expect(recovered?.forkStatus).toBeNull();
    expect(recovered?.forkRetryCount).toBe(1);
  });

  it('recovers an existing handoff document through the in-flight registry without re-authoring', async () => {
    const { getConversationByName, recordConversationHandoff } = await import('../../../../lib/overdeck/conversations.js');
    const {
      getInFlightForkPipelineCount,
      recoverStuckForks,
    } = await import('../../../../lib/overdeck/conversation-forks.js');
    const { parent, fork } = await createForkPair({ forkStatus: 'handoff', forkMode: 'handoff' });
    const docPath = join(TEST_HOME, 'persisted-handoff.md');
    const docText = '## Suggested skills\n\nReuse this existing handoff document during restart recovery. '.repeat(4);
    writeFileSync(docPath, docText);
    recordConversationHandoff(parent.name, fork.name, docPath);

    let releaseDelivery!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => {
      mocks.deliverAgentMessage.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((deliveryResolve) => {
          releaseDelivery = deliveryResolve;
        });
        return { ok: true, path: 'tmux' };
      });
    });

    const recovery = recoverStuckForks();
    await deliveryStarted;

    expect(getInFlightForkPipelineCount()).toBe(1);
    expect(mocks.authorHandoffExternal).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith('conv-fork-conv', withHandoffBranchRule(docText), 'handoff', 'auto', { origin: 'handoff' });

    releaseDelivery();
    await expect(recovery).resolves.toBe(1);
    expect(getInFlightForkPipelineCount()).toBe(0);
    expect(getConversationByName('fork-conv')?.forkStatus).toBeNull();
  });

  it('recovers a pre-doc handoff fork by authoring, spawning, and injecting from scratch', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'handoff', forkMode: 'handoff' });
    const docPath = join(TEST_HOME, 'new-handoff.md');
    const docText = '## Suggested skills\n\nAuthor a fresh handoff document because recovery started before one existed. '.repeat(4);
    mocks.authorHandoffExternal.mockImplementation(async () => {
      writeFileSync(docPath, docText);
      return { docText, docPath };
    });

    await expect(recoverStuckForks()).resolves.toBe(1);

    const recovered = getConversationByName('fork-conv');
    expect(mocks.authorHandoffExternal).toHaveBeenCalledTimes(1);
    expect(spawnCalls).toEqual(['conv-fork-conv']);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith('conv-fork-conv', withHandoffBranchRule(docText), 'handoff', 'auto', { origin: 'handoff' });
    expect(recovered?.forkStatus).toBeNull();
    expect(recovered?.forkRetryCount).toBe(1);
  });
});

describe('fork pipeline custom title (PAN-3774)', () => {
  function mockHandoffAuthoring(fileName: string, docText: string) {
    const docPath = join(TEST_HOME, fileName);
    mocks.authorHandoffExternal.mockImplementation(async () => {
      writeFileSync(docPath, docText);
      return { docText, docPath };
    });
  }

  it('keeps an operator-provided --title through handoff authoring instead of the focus-derived fallback', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { runForkPipeline } = await import('../../../../lib/overdeck/conversation-forks.js');
    const { parent } = await createForkPair({ forkMode: 'handoff' });
    mockHandoffAuthoring('titled-handoff.md', '## Handoff\n\nContinue the work.');

    await runForkPipeline(
      'fork-conv', parent, 'fork-session', undefined, 'handoff', false, false, undefined,
      'Read /home/eltmon/Projects/lexerra-c2/.pan/handoff-brief.md FIRST and follow it exactly. Begin now.',
      'external', undefined, undefined,
      'C2 Mountains iter11 (crown anisotropy)',
    );

    expect(getConversationByName('fork-conv')?.title).toBe('C2 Mountains iter11 (crown anisotropy)');
  });

  it('keeps the custom title when a stuck fork is recovered from its persisted request', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { recoverStuckForks } = await import('../../../../lib/overdeck/conversation-forks.js');
    await createForkPair({ forkStatus: 'handoff', forkMode: 'handoff', title: 'Recovered custom title' });
    mockHandoffAuthoring('recovered-handoff.md', '## Handoff\n\nRecovered.');

    await expect(recoverStuckForks()).resolves.toBe(1);

    expect(getConversationByName('fork-conv')?.title).toBe('Recovered custom title');
  });

  it('still derives the focus fallback when no custom title was given', async () => {
    const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const { runForkPipeline } = await import('../../../../lib/overdeck/conversation-forks.js');
    const { parent } = await createForkPair({ forkMode: 'handoff' });
    mockHandoffAuthoring('untitled-handoff.md', '## Handoff\n\nNo custom title.');

    await runForkPipeline(
      'fork-conv', parent, 'fork-session', undefined, 'handoff', false, false, undefined,
      'Short focus text', 'external',
    );

    expect(getConversationByName('fork-conv')?.title).toBe('Handoff: Short focus text');
  });
});
