/**
 * PAN-7431 WI-2: a Gemini model without a chosen harness starts on Antigravity
 * on every start path. The resolver, the policy, the config and the binary
 * lookup are real (a fake `agy` is on PATH); only the pane launch and what
 * waits for the launched process are faked.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const MODEL = 'gemini-4-carbon';
const { launched } = vi.hoisted(() => ({ launched: [] as Array<{ agentId: string; harness: string; model: string }> }));

vi.mock('../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal-backends/launch.js')>()),
  agentPaneExists: vi.fn(async () => false),
  keepTmuxSessionOpen: vi.fn(async () => undefined),
  closeAgentPane: vi.fn(async () => undefined),
  launchAgentPane: vi.fn(async (request: { agentId: string; tokens: { harness: string; model: string } }) => {
    launched.push({ agentId: request.agentId, harness: request.tokens.harness, model: request.tokens.model });
    return { backend: 'tmux' as const, paneId: request.agentId, terminalId: undefined };
  }),
}));
vi.mock('../agents/delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/delivery.js')>()),
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'acp' })),
  deliverInitialPromptWithRetry: vi.fn(async () => ({ ok: true, path: 'acp' })),
}));
vi.mock('../agents/runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/runtime-command.js')>()),
  waitForPromptReady: vi.fn(async () => true),
  waitForHostReady: vi.fn(async () => undefined),
}));
vi.mock('../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux.js')>()),
  setOption: vi.fn(() => Effect.void),
}));
vi.mock('../overdeck/conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../overdeck/conversation-liveness.js')>()),
  conversationHarnessAlive: vi.fn(async () => false),
  waitForConversationSession: vi.fn(async () => undefined),
}));
vi.mock('../overdeck/conversation-undelivered-kickoff.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../overdeck/conversation-undelivered-kickoff.js')>()),
  deliverResumeNoticeOrKickoff: vi.fn(async () => 'skipped'),
}));
vi.mock('../agents/hook-readiness.js', () => ({
  ensureLifecycleHooksBeforeLaunch: vi.fn(async () => undefined),
  ensureAutoApproveHookReady: vi.fn(async () => undefined),
}));
vi.mock('../workspace/stack-health.js', () => ({
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: null })),
}));
vi.mock('../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));
vi.mock('../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));

const HOME = process.env.OVERDECK_HOME!;
const originalPath = process.env.PATH;
const PROJECT = join(homedir(), 'pan-7431', 'demo'); // the test home, so the cwd check passes
const WORKSPACE = join(PROJECT, 'workspaces', 'feature-pan-7431');
const ROLES = ['work', 'review', 'test', 'ship', 'plan', 'flywheel', 'strike', 'sequencer', 'knowledge', 'worker'] as const;

const { createOverdeckDatabase } = await import('../../../scripts/create-overdeck-db.js');
const { resolveHarness } = await import('../harness-resolve.js');
const { spawnAgent, spawnRun } = await import('../agents.js');
const { resolvePlanningSessionHarness } = await import('../planning/spawn-planning-session.js');
const { startWorker } = await import('../agents/worker/start.js');
const { createConversation, getConversationByName } = await import('../overdeck/conversations.js');
const { __setForkPipelineRuntimeOverridesForTest, handleConversationSummaryFork } = await import('../overdeck/conversation-forks.js');
const { resolveFlywheelLaunch, startFlywheel } = await import('../flywheel/actions.js');
const { fireScheduledPrompt } = await import('../../dashboard/server/services/conversation-schedule-service.js');
const { handleConversationResume, handleConversationCreate } = await import('../overdeck/conversation-runtime.js');
const { launchLane } = await import('../lanes/launch.js');

function json(response: { body: unknown }): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  return JSON.parse(payload?.body ? new TextDecoder().decode(payload.body) : '{}') as Record<string, unknown>;
}

beforeAll(() => {
  const bin = join(HOME, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'agy'), 0o755);
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  mkdirSync(join(WORKSPACE, '.overdeck'), { recursive: true });
  writeFileSync(join(WORKSPACE, '.overdeck', 'spec.vbrief.json'), JSON.stringify({
    xBRIEFInfo: { version: '0.8', created: '2026-12-26T00:00:00Z' },
    plan: { id: 'pan-7431', title: 'demo', status: 'running', items: [{ id: 'one', title: 'One', status: 'pending' }], edges: [] },
  }));
  writeFileSync(join(HOME, 'config.yaml'), [
    'models:', '  providers:', '    google:', '      enabled: true',
    'roles:', ...ROLES.flatMap((role) => [`  ${role}:`, `    model: ${MODEL}`]), '',
  ].join('\n'));
  createOverdeckDatabase({ dbPath: join(HOME, 'overdeck.db') });
});
afterAll(() => { process.env.PATH = originalPath; });
beforeEach(() => { launched.length = 0; });

describe('a Gemini start without a chosen harness uses Antigravity (PAN-7431)', () => {
  it('provider default', async () => {
    await expect(resolveHarness({ model: MODEL })).resolves.toBe('antigravity');
  });

  it('pan start', async () => {
    await spawnAgent({ issueId: 'PAN-7431', workspace: WORKSPACE, prompt: 'go', startedBy: 'operator' });
    expect(launched).toEqual([{ agentId: 'agent-pan-7431', harness: 'antigravity', model: MODEL }]);
  });

  it.each(ROLES)('role %s', async (role) => {
    await spawnRun('PAN-7432', role, { workspace: WORKSPACE, prompt: 'go', startedBy: 'operator' });
    expect(launched).toMatchObject([{ harness: 'antigravity', model: MODEL }]);
  });

  it('worker', async () => {
    await startWorker(
      { issueId: 'PAN-7431', prompt: 'look', parentId: null, readOnly: true },
      { resolveWorkspace: () => WORKSPACE },
    );
    expect(launched).toMatchObject([{ harness: 'antigravity', model: MODEL }]);
  });

  it('planning', async () => {
    await expect(resolvePlanningSessionHarness(MODEL)).resolves.toBe('antigravity');
  });

  it('handoff', async () => {
    createConversation({ name: 'source', tmuxSession: 'conv-source', cwd: WORKSPACE, model: 'claude-opus-5-5', harness: 'claude-code' });
    __setForkPipelineRuntimeOverridesForTest({ spawnConversationSession: vi.fn(async () => undefined) });
    const response = await handleConversationSummaryFork('source', { forkMode: 'handoff', fresh: true, focus: 'go on', model: MODEL });
    expect(json(response)).toMatchObject({ conversation: { harness: 'antigravity', model: MODEL } });
  });

  it('order book (Flywheel start)', async () => {
    const spawnSession = vi.fn(async () => undefined);
    await startFlywheel({ orders: 'release' }, {
      getConversation: () => null, sessionAlive: async () => false, tmuxSessionExists: async () => false,
      retireConversation: () => undefined, createConversation: () => undefined,
      spawnSession, waitReady: async () => undefined, sendMessage: async () => undefined,
    });
    expect(spawnSession.mock.calls[0]).toEqual(expect.arrayContaining([MODEL, 'antigravity']));
    await expect(resolveFlywheelLaunch({ harness: 'pi' })).rejects.toThrow('Gemini models run only through Antigravity.');
  });

  it('recurring schedule', async () => {
    createConversation({ name: 'nightly', tmuxSession: 'conv-nightly', cwd: WORKSPACE, model: MODEL, harness: 'antigravity' });
    const outcome = await fireScheduledPrompt(
      { id: 1, conversationName: 'nightly', cron: '0 3 * * *', timeZone: 'UTC', prompt: 'check' } as never,
      {
        getConversation: getConversationByName, harnessAlive: async () => false,
        resume: (name) => handleConversationResume(name, {}, { resolveSessionFile: async () => null, resumeCause: 'message' }),
        message: async () => ({ status: 200, body: null }),
      },
    );
    expect(outcome).toEqual({ ok: true, conversationName: 'nightly' });
    expect(launched).toEqual([{ agentId: 'conv-nightly', harness: 'antigravity', model: MODEL }]);
  });

  it('usage-limit fallback (a conversation create that names no harness)', async () => {
    const startRuntime = vi.fn(async () => undefined);
    const response = await handleConversationCreate({ model: MODEL, message: 'continue' }, { generateAiTitle: async () => undefined, startRuntime });
    expect(response.status).toBe(201);
    expect(startRuntime).toHaveBeenCalledWith(expect.objectContaining({ harness: 'antigravity', model: MODEL }));
  });

  it('lane', async () => {
    createConversation({ name: 'lane-root', tmuxSession: 'conv-lane-root', cwd: WORKSPACE, projectKey: 'demo' });
    const start = vi.fn(async () => undefined);
    const makeDir = async (_project: string, path: string) => { mkdirSync(path, { recursive: true }); };
    await launchLane({ parent: 'lane-root', run: 'r', key: 'k', role: 'builder', brief: '# Build' }, {
      git: { fetchBase: async () => null, addBranchWorktree: makeDir, addDetachedWorktree: makeDir, applySparse: async () => undefined },
      resolveConfig: async () => ({
        projectKey: 'demo', projectPath: PROJECT, lanesRoot: join(homedir(), 'pan-7431', 'demo-lanes'), baseRef: 'origin/main',
        sparseCheckout: null, roles: { builder: { model: MODEL } },
      }) as never,
      isAlive: async () => false, start, emitCreated: () => undefined, sleep: async () => undefined,
      homeDir: homedir, tmpRoot: join(HOME, 'tmp'), disk: { read: async () => 1024 ** 4, estimate: async () => 0 },
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ harness: 'antigravity', model: MODEL }));
  });
});
