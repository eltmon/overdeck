/**
 * PAN-7431 WI-2: a conversation or agent stored as Gemini on another harness is
 * refused with the reason and the way out, before anything is stopped, written
 * or launched. The rows, state files, resolver and policy are real.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const REASON = 'Gemini models run only through Antigravity. Select the Antigravity harness.';
const mocks = vi.hoisted(() => ({
  launchAgentPane: vi.fn(),
  closeAgentPane: vi.fn(async () => true),
  closeConversationPane: vi.fn(async () => undefined),
}));

vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  launchAgentPane: mocks.launchAgentPane,
  closeAgentPane: mocks.closeAgentPane,
}));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  conversationHarnessAlive: vi.fn(async () => false),
  listLiveConversationSessions: vi.fn(async () => new Set(['conv-old-gemini'])),
  closeConversationPane: mocks.closeConversationPane,
}));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: vi.fn(async () => ({ alive: false, reason: 'no-session' })),
}));
vi.mock('../../workspace/stack-health.js', () => ({
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: null })),
}));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityEntryPortable: vi.fn(async () => true),
}));

const HOME = process.env.OVERDECK_HOME!;
const CWD = join(homedir(), 'pan-7431-stored');

const { createOverdeckDatabase } = await import('../../../../scripts/create-overdeck-db.js');
const { createConversation, getConversationByName } = await import('../conversations.js');
const { handleConversationCreate, handleConversationResume, handleConversationSwitchModel } = await import('../conversation-runtime.js');
const { handleConversationRestartAll } = await import('../conversation-restart-all.js');
const { fireScheduledPrompt } = await import('../../../dashboard/server/services/conversation-schedule-service.js');
const { recoverAgent, restartAgent, resumeAgent } = await import('../../agents.js');
const { getAgentDir, saveAgentStateSync } = await import('../../agents/agent-state.js');
const { appendSessionIdToHistory } = await import('../../session-history.js');

function read(response: { status: number; body: unknown }) {
  const payload = response.body as { body?: Uint8Array } | null;
  return { status: response.status, json: JSON.parse(payload?.body ? new TextDecoder().decode(payload.body) : '{}') as Record<string, unknown> };
}
const resolveSessionFile = async () => null;

beforeAll(() => {
  mkdirSync(CWD, { recursive: true });
  createOverdeckDatabase({ dbPath: join(HOME, 'overdeck.db') });
  createConversation({ name: 'old-gemini', tmuxSession: 'conv-old-gemini', cwd: CWD, model: 'gemini-4-argon', harness: 'pi' });
  createConversation({ name: 'draft', tmuxSession: 'conv-draft', cwd: CWD, model: 'glm-5.3', harness: 'pi' });
});
beforeEach(() => { vi.clearAllMocks(); });

describe('conversations stored as Gemini on pi (PAN-7431)', () => {
  const advice = `${REASON} This conversation ran on Pi. Hand it off to a new conversation on Antigravity to go on.`;

  it('resume answers 409 with the way out and changes nothing', async () => {
    const { status, json } = read(await handleConversationResume('old-gemini', { model: 'gemini-4-neon' }, { resolveSessionFile }));
    expect(status).toBe(409);
    expect(json['error']).toBe(advice);
    expect(getConversationByName('old-gemini')).toMatchObject({ harness: 'pi', model: 'gemini-4-argon' });
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('a schedule reports the same refusal', async () => {
    const message = vi.fn();
    const outcome = await fireScheduledPrompt({ id: 1, conversationName: 'old-gemini', cron: '* * * * *', timeZone: 'UTC', prompt: 'x' } as never, {
      getConversation: getConversationByName, harnessAlive: async () => false, message,
      resume: (name) => handleConversationResume(name, {}, { resolveSessionFile, resumeCause: 'message' }),
    });
    expect(outcome).toEqual({ ok: false, error: `resume failed: ${advice}` });
    expect(message).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('switch model refuses Gemini on the unchanged and on an explicit harness', async () => {
    for (const body of [{ model: 'gemini-4-argon' }, { model: 'gemini-4-argon', harness: 'claude-code' }]) {
      const { status, json } = read(await handleConversationSwitchModel('draft', body));
      expect(status).toBe(400);
      expect(json['error']).toBe(REASON);
    }
    expect(getConversationByName('draft')).toMatchObject({ harness: 'pi', model: 'glm-5.3' });
  });

  it('create refuses an explicit other harness with 400 and starts nothing', async () => {
    const startRuntime = vi.fn(async () => undefined);
    const { status, json } = read(await handleConversationCreate({ model: 'gemini-4-argon', harness: 'pi', message: 'hi' }, { generateAiTitle: async () => undefined, startRuntime }));
    expect(status).toBe(400);
    expect(json['error']).toBe(REASON);
    expect(startRuntime).not.toHaveBeenCalled();
  });

  it('restart-all reports failed and leaves the live pane open', async () => {
    const { json } = read(await handleConversationRestartAll({ resolveSessionFile }));
    expect(json['results']).toEqual([{ name: 'old-gemini', model: 'gemini-4-argon', status: 'failed' }]);
    expect(mocks.closeConversationPane).not.toHaveBeenCalled();
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
  });
});

describe('agents stored as Gemini on pi (PAN-7431)', () => {
  const wayOut = `${REASON} Start it again on Antigravity: pan start PAN-7431 --fresh --harness antigravity.`;

  function storedAgent(id: string, status: 'stopped' | 'running'): () => string {
    mkdirSync(getAgentDir(id), { recursive: true });
    appendSessionIdToHistory(id, `${id}-session`, 'launcher');
    const readyPath = join(getAgentDir(id), 'sessions', 's.jsonl');
    mkdirSync(dirname(readyPath), { recursive: true });
    writeFileSync(readyPath, '{}\n');
    saveAgentStateSync({
      id, issueId: 'PAN-7431', workspace: CWD, harness: 'pi', role: 'work', model: 'gemini-4-argon', status,
      startedAt: new Date().toISOString(), kickoffDelivered: true,
    } as never);
    return () => readFileSync(join(getAgentDir(id), 'state.json'), 'utf8');
  }

  it('resume fails with the command that starts it again and leaves state.json unchanged', async () => {
    const state = storedAgent('agent-pan-7431', 'stopped');
    const before = state();
    await expect(resumeAgent('agent-pan-7431', 'go on')).resolves.toEqual({ success: false, error: wayOut });
    expect(state()).toBe(before);
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('restart fails the same way without stopping the agent', async () => {
    const state = storedAgent('agent-pan-7431-3', 'running');
    const before = state();
    const stopAgent = vi.fn();
    await expect(restartAgent('agent-pan-7431-3', { force: true }, { stopAgent })).resolves.toEqual({ success: false, error: wayOut });
    expect(state()).toBe(before);
    expect(stopAgent).not.toHaveBeenCalled();
  });

  it('recovery throws the same text before it closes a pane or counts a recovery', async () => {
    const state = storedAgent('agent-pan-7431-2', 'running');
    const before = state();
    await expect(recoverAgent('agent-pan-7431-2', { force: true })).rejects.toMatchObject({ name: 'GeminiHarnessError', message: wayOut });
    expect(state()).toBe(before);
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });
});
