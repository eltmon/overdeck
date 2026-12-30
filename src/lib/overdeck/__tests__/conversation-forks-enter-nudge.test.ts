import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const mocks = vi.hoisted(() => ({
  capturePaneText: vi.fn(),
  capturePaneViewport: vi.fn(),
  deliverAgentMessage: vi.fn(),
  sendRawKeystroke: vi.fn(),
  tmuxSessionExists: vi.fn(),
}));

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tmux.js')>(),
  capturePane: mocks.capturePaneText,
  capturePaneViewport: mocks.capturePaneViewport,
  sendRawKeystroke: mocks.sendRawKeystroke,
  sessionExists: () => Effect.succeed(mocks.tmuxSessionExists()),
}));

vi.mock('../../agents.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents.js')>(),
  deliverAgentMessage: mocks.deliverAgentMessage,
  waitForReadySignal: vi.fn().mockResolvedValue(true),
}));

import type { LegacyConversation as Conversation } from '../conversations.js';
import {
  createConversation,
  getConversationByName,
  recordConversationHandoff,
} from '../conversations.js';
import { sessionFilePath } from '../../runtimes/storage/claude-code.js';
import * as forks from '../conversation-forks.js';

const conversation = {
  name: 'fork-conv',
  tmuxSession: 'fork-session',
  cwd: '/tmp/fork-conv',
  harness: 'codex',
} as Conversation;

describe('injectForkSummary standalone Enter recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.capturePaneText.mockReset();
    mocks.capturePaneViewport.mockReset().mockResolvedValue(null);
    mocks.deliverAgentMessage.mockReset().mockResolvedValue({ ok: true, path: 'tmux' });
    mocks.sendRawKeystroke.mockReset().mockReturnValue(Effect.void);
    mocks.tmuxSessionExists.mockReset().mockReturnValue(true);
  });

  it('fails the fork when the delivery is refused instead of dropping it (PAN-3921)', async () => {
    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, path: 'herdr', failure: 'refused: agent_blocked' });

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .rejects.toThrow('fork summary not delivered to fork-conv: refused: agent_blocked');
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('treats a Herdr agent.prompt delivery as submitted without the tmux composer check (PAN-3921)', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('still-idle');
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'herdr' });

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');
    expect(mocks.capturePaneText).not.toHaveBeenCalled();
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('does not strand a fork whose pane has no tmux session to read (Herdr, PAN-3921)', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('still-idle');
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'supervisor' });
    mocks.tmuxSessionExists.mockReturnValue(false);

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('submits with one standalone Enter when confirmation then reports accepted', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted')
      .mockResolvedValueOnce('unknown')
      .mockResolvedValueOnce('accepted');
    mocks.capturePaneText.mockResolvedValue('summary verify line');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledOnce();
    expect(mocks.sendRawKeystroke).toHaveBeenCalledWith(
      'fork-session',
      'C-m',
      'summary-fork:enter-nudge',
    );
  });

  it('nudges when the verification prefix wraps across bordered rows before Enter recovery', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted')
      .mockResolvedValueOnce('unknown')
      .mockResolvedValueOnce('accepted');
    mocks.capturePaneText.mockResolvedValue('summary veri\n│fy line');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledOnce();
  });

  it('keeps nudging when the verification prefix remains wrapped after Enter', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneText.mockResolvedValue('summary veri\nfy line');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('stranded');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledTimes(2);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
  });

  it('treats a cleared composer as submitted while the runtime mirror lags', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneText
      .mockResolvedValueOnce('summary verify line')
      .mockResolvedValueOnce('empty prompt');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledOnce();
  });

  it('does not re-deliver when unknown confirmation finds an empty prompt', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneText.mockResolvedValue('empty prompt');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');

    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('reports stranded when still-idle confirmation finds an empty prompt', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('still-idle');
    mocks.capturePaneText.mockResolvedValue('empty prompt');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('stranded');

    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('returns stranded after two nudges without re-delivering onto a full composer', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneText.mockResolvedValue('summary verify line');

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('stranded');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledTimes(2);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
  });

  it('ignores the delivered summary sitting in transcript scrollback when the composer is empty', async () => {
    // Codex TUIs keep the submitted prompt as a scrollback bubble above the
    // turn markers; a whole-pane substring match would stay positive forever
    // and strand a healthy fork. The cursor row sits in the empty composer
    // below the transcript, so the composer region must win over scrollback.
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneViewport.mockResolvedValue({
      text: [
        'previous assistant output',
        'summary verify line',
        '[turn] started',
        '[turn] completed',
        '',
        '',
      ].join('\n'),
      cursorY: 5,
    });

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('submitted');

    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
    expect(mocks.sendRawKeystroke).not.toHaveBeenCalled();
    expect(mocks.capturePaneText).not.toHaveBeenCalled();
  });

  it('still nudges when the payload tail genuinely sits at the composer cursor row', async () => {
    vi.spyOn(forks, 'confirmForkPromptAccepted').mockResolvedValue('unknown');
    mocks.capturePaneViewport.mockResolvedValue({
      text: ['[turn] completed', '', 'summary verify line'].join('\n'),
      cursorY: 2,
    });

    await expect(forks.injectForkSummary(conversation, 'summary verify line', 'summary-fork'))
      .resolves.toBe('stranded');

    expect(mocks.sendRawKeystroke).toHaveBeenCalledTimes(2);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
    expect(mocks.capturePaneText).not.toHaveBeenCalled();
  });
});

describe('runForkPipeline stranded status', () => {
  let testHome: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    testHome = join(tmpdir(), `pan-2568-fork-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.HOME = testHome;
    process.env.OVERDECK_HOME = testHome;
    mkdirSync(testHome, { recursive: true });
    const { closeOverdeckDatabase } = await import('../infra.js');
    closeOverdeckDatabase();
    forks.__setForkPipelineRuntimeOverridesForTest({ isHarnessProcessAlive: async () => true });
  });

  afterEach(async () => {
    forks.__resetForkPipelineRuntimeOverridesForTest();
    const { closeOverdeckDatabase } = await import('../infra.js');
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    delete process.env.OVERDECK_HOME;
    rmSync(testHome, { recursive: true, force: true });
  });

  async function runWithInjectionResult(result: 'submitted' | 'stranded') {
    const parentCwd = join(testHome, 'project');
    const parentSessionId = 'parent-session';
    const parentFile = sessionFilePath(parentCwd, parentSessionId);
    const handoffDocPath = join(testHome, 'handoff.md');
    mkdirSync(dirname(parentFile), { recursive: true });
    writeFileSync(parentFile, '{"type":"prompt"}\n');
    writeFileSync(handoffDocPath, 'summary verify line');
    createConversation({
      name: 'status-parent',
      tmuxSession: 'status-parent-session',
      cwd: parentCwd,
      claudeSessionId: parentSessionId,
      harness: 'claude-code',
    });
    createConversation({
      name: 'status-fork',
      tmuxSession: 'status-fork-session',
      cwd: parentCwd,
      harness: 'codex',
    });
    recordConversationHandoff('status-parent', 'status-fork', handoffDocPath);
    vi.spyOn(forks, 'ensureForkSessionReady').mockResolvedValue(undefined);
    vi.spyOn(forks, 'injectForkSummary').mockResolvedValue(result);

    await forks.runForkPipeline(
      'status-fork',
      getConversationByName('status-parent')!,
      'fork-session-id',
      undefined,
      'handoff',
    );
    return getConversationByName('status-fork')!;
  }

  it('surfaces a stranded injection as actionable failure without ending the live session', async () => {
    const fork = await runWithInjectionResult('stranded');

    expect(fork.forkStatus).toBe('failed');
    expect(fork.forkError).toContain('Open the Terminal tab and press Enter');
    expect(fork.endedAt).toBeNull();
  });

  it('clears fork status after a submitted injection', async () => {
    const fork = await runWithInjectionResult('submitted');

    expect(fork.forkStatus).toBeNull();
    expect(fork.forkError).toBeNull();
  });
});
