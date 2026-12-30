/**
 * PAN-8044: a model its provider switched off runs on its successor at every
 * launch, and the id the user stored stays stored. Rows, state files, resolver,
 * policy and binary lookup are real; the pane launch and what waits for the
 * launched process are faked.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { launched, control } = vi.hoisted(() => ({
  launched: [] as Array<{ agentId: string; harness: string; model: string }>,
  control: vi.fn(async () => undefined),
}));

vi.mock('../../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/terminal-backends/launch.js')>()),
  agentPaneExists: vi.fn(async () => false),
  keepTmuxSessionOpen: vi.fn(async () => undefined),
  closeAgentPane: vi.fn(async () => true),
  launchAgentPane: vi.fn(async (request: { agentId: string; tokens: { harness: string; model: string } }) => {
    launched.push({ agentId: request.agentId, harness: request.tokens.harness, model: request.tokens.model });
    return { backend: 'tmux' as const, paneId: request.agentId, terminalId: undefined };
  }),
}));
vi.mock('../../../src/lib/agents/delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/delivery.js')>()),
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'acp' })),
  deliverInitialPromptWithRetry: vi.fn(async () => ({ ok: true, path: 'acp' })),
}));
vi.mock('../../../src/lib/agents/runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/runtime-command.js')>()),
  waitForPromptReady: vi.fn(async () => true),
  waitForHostReady: vi.fn(async () => undefined),
}));
vi.mock('../../../src/lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/liveness.js')>()),
  isAlive: vi.fn(async () => ({ alive: false, reason: 'no-session' })),
}));
vi.mock('../../../src/lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tmux.js')>()),
  setOption: vi.fn(() => Effect.void),
}));
vi.mock('../../../src/lib/overdeck/conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/conversation-liveness.js')>()),
  conversationHarnessAlive: vi.fn(async () => false),
  waitForConversationSession: vi.fn(async () => undefined),
  listLiveConversationSessions: vi.fn(async () => new Set(['conv-restart'])),
  closeConversationPane: vi.fn(async () => undefined),
}));
vi.mock('../../../src/lib/overdeck/conversation-undelivered-kickoff.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/conversation-undelivered-kickoff.js')>()),
  deliverResumeNoticeOrKickoff: vi.fn(async () => 'skipped'),
}));
vi.mock('../../../src/lib/overdeck/conversation-delivery.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendConversationControlCommand: control,
}));
vi.mock('../../../src/lib/agents/hook-readiness.js', () => ({
  ensureLifecycleHooksBeforeLaunch: vi.fn(async () => undefined),
  ensureAutoApproveHookReady: vi.fn(async () => undefined),
}));
vi.mock('../../../src/lib/workspace/stack-health.js', () => ({
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: null })),
}));
vi.mock('../../../src/lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityEntryPortable: vi.fn(async () => true),
  emitActivityTts: vi.fn(),
}));
vi.mock('../../../src/dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));

const HOME = process.env.OVERDECK_HOME!;
const originalPath = process.env.PATH;
const CWD = join(homedir(), 'pan-8044');

const { createOverdeckDatabase } = await import('../../../scripts/create-overdeck-db.js');
const { createConversation, getConversationByName, listConversations } = await import('../../../src/lib/overdeck/conversations.js');
const { handleConversationCreate, handleConversationResume, handleConversationSwitchModel } = await import('../../../src/lib/overdeck/conversation-runtime.js');
const { handleConversationRestartAll } = await import('../../../src/lib/overdeck/conversation-restart-all.js');
const { __setForkPipelineRuntimeOverridesForTest, handleConversationSummaryFork } = await import('../../../src/lib/overdeck/conversation-forks.js');
const { recoverAgent, restartAgent, resumeAgent } = await import('../../../src/lib/agents.js');
const { getAgentDir, saveAgentStateSync } = await import('../../../src/lib/agents/agent-state.js');
const { saveAgentRuntimeState } = await import('../../../src/lib/agents/runtime-state.js');
const { appendSessionIdToHistory } = await import('../../../src/lib/session-history.js');
const { __testInternals } = await import('../../../src/cli/commands/start.js');

function read(response: { status: number; body: unknown }) {
  const payload = response.body as { body?: Uint8Array } | null;
  return { status: response.status, json: JSON.parse(payload?.body ? new TextDecoder().decode(payload.body) : '{}') as Record<string, unknown> };
}
const resolveSessionFile = async () => null;

beforeAll(() => {
  const bin = join(HOME, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['agy', 'pi']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  mkdirSync(CWD, { recursive: true });
  writeFileSync(join(HOME, 'config.yaml'), 'models:\n  providers:\n    google:\n      enabled: true\n    xai:\n      enabled: true\n');
  createOverdeckDatabase({ dbPath: join(HOME, 'overdeck.db') });
});
afterAll(() => { process.env.PATH = originalPath; });
beforeEach(() => { launched.length = 0; control.mockClear(); });

describe('conversations stored on a retired model', () => {
  it('resume launches the successor on Antigravity and keeps the stored id', async () => {
    createConversation({ name: 'argon', tmuxSession: 'conv-argon', cwd: CWD, model: 'gemini-4-argon', harness: 'antigravity', claudeSessionId: 'argon-session' });
    const { status, json } = read(await handleConversationResume('argon', {}, { resolveSessionFile }));
    expect(status).toBe(200);
    expect(json['model']).toBe('gemini-4-argon');
    expect(launched).toEqual([{ agentId: 'conv-argon', harness: 'antigravity', model: 'gemini-4-carbon' }]);
    expect(getConversationByName('argon')?.model).toBe('gemini-4-argon');
  });

  it('resume with a newly named retired model stores its successor', async () => {
    createConversation({ name: 'neon', tmuxSession: 'conv-neon', cwd: CWD, model: 'gemini-4-neon', harness: 'antigravity' });
    expect(read(await handleConversationResume('neon', { model: 'gemini-4-argon' }, { resolveSessionFile })).status).toBe(200);
    expect(launched).toMatchObject([{ model: 'gemini-4-carbon' }]);
    expect(getConversationByName('neon')?.model).toBe('gemini-4-carbon');
  });

  it('create stores and starts the successor', async () => {
    const startRuntime = vi.fn(async () => undefined);
    const { status, json } = read(await handleConversationCreate({ model: 'gemini-4-argon', message: 'hi' }, { generateAiTitle: async () => undefined, startRuntime }));
    expect(status).toBe(201);
    expect(startRuntime).toHaveBeenCalledWith(expect.objectContaining({ harness: 'antigravity', model: 'gemini-4-carbon' }));
    expect(listConversations().find((conv) => conv.name === json['name'])?.model).toBe('gemini-4-carbon');
  });

  it('restart-all launches the successor and keeps the stored id', async () => {
    createConversation({ name: 'restart', tmuxSession: 'conv-restart', cwd: CWD, model: 'gemini-4-argon', harness: 'antigravity' });
    const { json } = read(await handleConversationRestartAll({ resolveSessionFile }));
    expect(json['results']).toMatchObject([{ name: 'restart', status: 'restarted' }]);
    expect(launched).toEqual([{ agentId: 'conv-restart', harness: 'antigravity', model: 'gemini-4-carbon' }]);
    expect(getConversationByName('restart')?.model).toBe('gemini-4-argon');
  });

  it('a fork of an old conversation starts on the successor', async () => {
    createConversation({ name: 'source', tmuxSession: 'conv-source', cwd: CWD, model: 'gemini-4-argon', harness: 'antigravity' });
    __setForkPipelineRuntimeOverridesForTest({ spawnConversationSession: vi.fn(async () => undefined) });
    const { json } = read(await handleConversationSummaryFork('source', { forkMode: 'handoff', fresh: true, focus: 'go on' }));
    expect(json).toMatchObject({ conversation: { harness: 'antigravity', model: 'gemini-4-carbon' } });
  });
});

describe('switch-model on a started conversation', () => {
  it('stores the successor without a relaunch or a control command', async () => {
    createConversation({ name: 'locked', tmuxSession: 'conv-locked', cwd: CWD, model: 'gemini-4-argon', harness: 'antigravity', claudeSessionId: 'locked-session' });
    createConversation({ name: 'live-pi', tmuxSession: 'conv-live-pi', cwd: CWD, model: 'grok-build-0.1', harness: 'pi', claudeSessionId: 'pi-session' });
    for (const [name, model] of [['locked', 'gemini-4-carbon'], ['live-pi', 'grok-4.7']] as const) {
      const { status, json } = read(await handleConversationSwitchModel(name, { model }));
      expect(status).toBe(200);
      expect(json['model']).toBe(model);
      expect(getConversationByName(name)?.model).toBe(model);
    }
    expect(launched).toEqual([]);
    expect(control).not.toHaveBeenCalled();
  });

  it('answers 409 for any other model and for another harness', async () => {
    createConversation({ name: 'locked-2', tmuxSession: 'conv-locked-2', cwd: CWD, model: 'grok-build-0.1', harness: 'claude-code', claudeSessionId: 'locked-2-session' });
    for (const body of [{ model: 'grok-4.3' }, { model: 'grok-build-0.1' }, { model: 'grok-4.7', harness: 'pi' }]) {
      expect(read(await handleConversationSwitchModel('locked-2', body)).status).toBe(409);
    }
    expect(getConversationByName('locked-2')).toMatchObject({ model: 'grok-build-0.1', harness: 'claude-code' });
  });
});

describe('agents stored on a retired model', () => {
  async function storedAgent(id: string, status: 'stopped' | 'running', model = 'gemini-4-argon') {
    mkdirSync(getAgentDir(id), { recursive: true });
    appendSessionIdToHistory(id, `${id}-session`, 'launcher');
    const transcript = join(getAgentDir(id), 'sessions', 's.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{}\n');
    writeFileSync(join(getAgentDir(id), 'acp-session-id'), `${id}-session`);
    saveAgentStateSync({
      id, issueId: 'PAN-8044', workspace: CWD, harness: 'antigravity', role: 'work', model, status,
      startedAt: new Date().toISOString(), kickoffDelivered: true,
    } as never);
    await saveAgentRuntimeState(id, { claudeSessionId: `${id}-session`, sessionModel: model, sessionHarness: 'antigravity' });
    return () => (JSON.parse(readFileSync(join(getAgentDir(id), 'state.json'), 'utf8')) as { model: string }).model;
  }

  it('resume goes on with the successor, not with a refused session rotation', async () => {
    const model = await storedAgent('agent-pan-8044', 'stopped');
    expect((await resumeAgent('agent-pan-8044', 'go on')).error).toBeUndefined();
    expect(launched).toEqual([{ agentId: 'agent-pan-8044', harness: 'antigravity', model: 'gemini-4-carbon' }]);
    expect(model()).toBe('gemini-4-argon');
  });

  it('restart launches the successor', async () => {
    const model = await storedAgent('agent-pan-8044-2', 'running');
    await expect(restartAgent('agent-pan-8044-2', { force: true, graceful: false })).resolves.toMatchObject({ success: true });
    expect(launched).toEqual([{ agentId: 'agent-pan-8044-2', harness: 'antigravity', model: 'gemini-4-carbon' }]);
    expect(model()).toBe('gemini-4-argon');
  });

  it('recovery launches the successor', async () => {
    const model = await storedAgent('agent-pan-8044-3', 'running');
    await recoverAgent('agent-pan-8044-3', { force: true });
    expect(launched).toEqual([{ agentId: 'agent-pan-8044-3', harness: 'antigravity', model: 'gemini-4-carbon' }]);
    expect(model()).toBe('gemini-4-argon');
  });
});

describe('pan start --model', () => {
  const stderr = vi.spyOn(process.stderr, 'write');
  beforeEach(() => { stderr.mockReset().mockReturnValue(true); });
  afterEach(() => { stderr.mockReset(); });

  it('starts the successor and says so once on stderr', () => {
    expect(__testInternals.replaceRetiredModel('grok-build-0.1')).toBe('grok-4.7');
    expect(stderr.mock.calls.map(([line]) => line)).toEqual(['Grok Build 0.1 is no longer offered by xAI since 2026-11-19. It runs on Grok 4.7.\n']);
  });

  it('is silent for a live model and for none', () => {
    expect(__testInternals.replaceRetiredModel('grok-4.7')).toBe('grok-4.7');
    expect(__testInternals.replaceRetiredModel(undefined)).toBeUndefined();
    expect(stderr).not.toHaveBeenCalled();
  });
});
