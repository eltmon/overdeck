/**
 * PAN-8358: one failed `tmux list-panes` must not restart a living conversation.
 * The liveness modules and both doors are real; only the tmux answers are faked,
 * and nothing can start or close a session.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFileRead: vi.fn(),
  readProcessTable: vi.fn(async () => '100 1 bash\n110 100 claude\n'),
  createSession: vi.fn(),
  killSession: vi.fn(),
}));

vi.mock('../../spawn-helper/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../spawn-helper/client.js')>()),
  execFileRead: mocks.execFileRead,
}));
vi.mock('../../tmux-process-tree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux-process-tree.js')>()),
  readProcessTable: mocks.readProcessTable,
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  createSession: mocks.createSession,
  killSession: mocks.killSession,
}));
vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return {
    ...actual,
    // No managed-server preflight: the test starts no tmux at all.
    loadConfigSync: () => {
      const loaded = actual.loadConfigSync();
      return { ...loaded, config: { ...loaded.config, tmux: { ...loaded.config.tmux, configMode: 'inherit-user' as const } } };
    },
  };
});
vi.mock('../../terminal-backends/select.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/select.js')>()),
  hostTerminalBackendName: async () => 'tmux' as const,
}));
vi.mock('../../terminal-backends/herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/herdr.js')>()),
  probeHerdrAgentLiveness: async () => ({ kind: 'absent' as const }),
}));

vi.setConfig({ testTimeout: 30_000 });

let testHome: string;
let originalHome: string | undefined;
let originalOverdeckHome: string | undefined;
/** Failures for the next `list-panes` calls; with none left the pane answers. */
let paneFailures: Error[] = [];

beforeEach(async () => {
  paneFailures = [];
  originalHome = process.env.HOME;
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-8358-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mocks.execFileRead.mockReset();
  mocks.execFileRead.mockImplementation(async (_file: string, args: string[]) => {
    if (!args.includes('list-panes')) return { stdout: '', stderr: '' };
    const failure = paneFailures.shift();
    if (failure) throw failure;
    return { stdout: '100\n', stderr: '' };
  });
  mocks.createSession.mockReset();
  mocks.createSession.mockReturnValue(Effect.fail(new Error('this test starts no session')));
  mocks.killSession.mockReset();
  mocks.killSession.mockReturnValue(Effect.succeed(undefined));
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  rmSync(testHome, { recursive: true, force: true });
});

function noAnswer(): Error {
  return Object.assign(new Error('spawn tmux EAGAIN'), { code: 'EAGAIN' });
}

function noSuchSession(): Error {
  return Object.assign(new Error('Command failed: tmux list-panes'), { code: 1, stderr: "can't find session: conv-a\n" });
}

async function createLiving(): Promise<void> {
  const { createConversation } = await import('../conversations.js');
  createConversation({ name: 'a', tmuxSession: 'conv-a', cwd: testHome, harness: 'claude-code' });
}

describe('handleConversationResume when one look fails', () => {
  it('reattaches to the living session and creates or closes none', async () => {
    await createLiving();
    const { handleConversationResume } = await import('../conversation-runtime.js');
    paneFailures = [noAnswer()];

    const response = await handleConversationResume('a', {}, { resolveSessionFile: async () => null });

    const { decodeDoorResponse } = await import('../scheduled-message-delivery.js');
    expect(decodeDoorResponse(response).body).toMatchObject({ reattached: true });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.killSession).not.toHaveBeenCalled();
  });
});

describe('deliverScheduledHeadNow when one look fails', () => {
  async function sendQueued() {
    await createLiving();
    const { scheduleConversationMessage } = await import('../conversation-scheduled-messages.js');
    await scheduleConversationMessage('a', 'continue', {
      readUsageLimit: async () => ({ limited: true, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), window: 'five_hour', source: 'quota-limits', errorAt: new Date().toISOString() }),
    });
    const { deliverScheduledHeadNow } = await import('../scheduled-message-delivery.js');
    const resume = vi.fn(async () => ({ status: 200, body: {} }));
    const deliver = vi.fn(async () => ({ status: 200, body: { ok: true } }));
    const result = await deliverScheduledHeadNow('a', { resume, deliver, paneBlocked: async () => false, emit: vi.fn() });
    return { result, resume, deliver };
  }

  it('delivers the message once and resumes nothing', async () => {
    paneFailures = [noAnswer()];
    const { result, resume, deliver } = await sendQueued();
    expect(result).toBe('sent');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it("resumes the conversation when tmux says can't find session", async () => {
    paneFailures = [noSuchSession()];
    const { result, resume, deliver } = await sendQueued();
    expect(result).toBe('sent');
    expect(resume).toHaveBeenCalledWith('a');
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
