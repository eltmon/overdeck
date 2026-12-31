/** PAN-8349 WI-4: only an idle conversation with a saved history is restarted; every refusal leaves its session alone. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  closeConversationPane: vi.fn(async () => undefined),
  spawnConversationSession: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('../conversation-liveness.js', () => ({ listLiveConversationSessions: vi.fn(), closeConversationPane: runtime.closeConversationPane, conversationSessionAlive: vi.fn() }));
vi.mock('../conversation-runtime.js', () => ({
  resolveAllowedHarness: async (harness: string) => harness,
  spawnConversationSession: runtime.spawnConversationSession,
  stopConversationRuntime: vi.fn(),
  waitForConversationRuntimeReady: vi.fn(),
}));
vi.mock('../conversation-launch-context.js', () => ({ conversationLaunchContext: () => ({}) }));
vi.mock('../conversation-stop-marks.js', () => ({ clearConversationStop: vi.fn() }));
vi.mock('../conversations.js', async (original) => ({ ...(await original<object>()), setConversationHarness: vi.fn(), markConversationActive: vi.fn() }));

const { restartIdleConversation } = await import('../conversation-idle-restart.js');
const { restartConversationSession } = await import('../conversation-restart-all.js');
const { forgetToolReport, readOutdatedTools, recordToolReport } = await import('../mcp-tool-reports.js');
type Deps = NonNullable<Parameters<typeof restartIdleConversation>[1]>;
type Conv = NonNullable<ReturnType<Deps['getConversation']>>;

const dir = mkdtempSync(join(tmpdir(), 'pan-8349-'));
const history = join(dir, 'rollout.jsonl');
writeFileSync(history, '{}\n');
const SESSION = 'conv-otter';

const conversation = (over: Partial<Conv> = {}): Conv => ({
  id: 1, name: 'otter', tmuxSession: SESSION, harness: 'codex', claudeSessionId: 'thread-1', cwd: dir, model: null, effort: null,
  issueId: null, clearedToConvId: null, awaitingStart: null, archivedAt: null, releasedTo: null, origin: null, bareContext: false, ...over,
} as Conv);

function world(over: Partial<Deps> = {}, conv: Conv | null = conversation()) {
  const deps: Deps = {
    getConversation: () => conv,
    chainHead: (row) => row,
    isDraining: () => false,
    liveSessions: async () => new Set([SESSION]),
    isRespawnPending: () => false,
    resolveSessionFile: async () => history,
    readWork: async () => ({ isWorking: false, currentTool: null, isKnown: true }),
    waitsForAnswer: () => false,
    restart: restartConversationSession,
    ...over,
  };
  return () => restartIdleConversation('otter', deps);
}

beforeEach(() => {
  vi.clearAllMocks();
  recordToolReport(SESSION, { session: 'a', startedAt: 1, outdated: { digest: 'd', added: ['new'], changed: [] } }, { digest: 'd', names: ['new'] });
});
afterEach(() => { forgetToolReport(SESSION); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('restartIdleConversation', () => {
  it('restarts an idle session once, as a resume of the same session, and forgets its old tool list', async () => {
    expect(await world()()).toEqual({ status: 200, body: { restarted: 'otter' } });
    expect(runtime.closeConversationPane).toHaveBeenCalledTimes(1);
    expect(runtime.spawnConversationSession).toHaveBeenCalledTimes(1);
    const [session, , sessionId, , , , resume] = runtime.spawnConversationSession.mock.calls[0]!;
    expect([session, sessionId, resume]).toEqual([SESSION, 'thread-1', true]);
    expect(readOutdatedTools(SESSION)).toBeNull();
  });

  it('restarts the conversation that owns the session after a /clear', async () => {
    const head = conversation({ id: 2, name: 'otter-2', claudeSessionId: 'thread-2' });
    expect(await world({ chainHead: () => head }, conversation({ clearedToConvId: 2 }))()).toEqual({ status: 200, body: { restarted: 'otter-2' } });
    expect(runtime.spawnConversationSession.mock.calls[0]?.[2]).toBe('thread-2');
  });

  const working = { isWorking: true, currentTool: null, isKnown: true };
  const refusals: [string, number, string, Partial<Deps>, (Conv | null)?][] = [
    ['an unknown conversation', 404, 'not-found', {}, null],
    ['a cleared one without its continuation', 409, 'conversation-cleared', { chainHead: () => null }],
    ['a released one', 409, 'conversation-released', {}, conversation({ releasedTo: 'env-desk' })],
    ['a saved copy', 409, 'vault-browse-copy', {}, conversation({ origin: 'vault' })],
    ['a shutdown', 409, 'shutdown-draining', { isDraining: () => true }],
    ['one that is still starting', 409, 'starting', {}, conversation({ awaitingStart: 'waiting' } as Partial<Conv>)],
    ['a silent terminal backend', 503, 'backend-silent', { liveSessions: async () => null }],
    ['a stopped one', 409, 'not-running', { liveSessions: async () => new Set<string>() }],
    ['one that restarts through another door', 409, 'restarting', { isRespawnPending: () => true }],
    ['a working one', 409, 'working', { readWork: async () => working }],
    ['one that waits for an answer', 409, 'waiting', { waitsForAnswer: () => true }],
    ['one whose work cannot be read', 409, 'work-unknown', { readWork: async () => ({ ...working, isWorking: false, isKnown: false }) }],
    ['one without a session id', 409, 'no-history', {}, conversation({ claudeSessionId: null })],
    ['one without a history path', 409, 'no-history', { resolveSessionFile: async () => null }],
    ['one whose history file is gone', 409, 'no-history', { resolveSessionFile: async () => join(dir, 'gone.jsonl') }],
  ];

  it.each(refusals)('refuses %s with %i %s, and leaves the session alone', async (_what, status, code, over, conv = conversation()) => {
    const result = await world(over, conv)();
    expect(result).toMatchObject({ status, body: { code, error: expect.stringMatching(/\w/) } });
    expect(runtime.closeConversationPane).not.toHaveBeenCalled();
    expect(runtime.spawnConversationSession).not.toHaveBeenCalled();
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new'], changed: [] });
  });

  it('does not restart a working conversation later, when its turn ends', async () => {
    let work = working;
    const restart = vi.fn(async () => 'restarted' as const);
    const press = world({ readWork: async () => work, restart });
    expect((await press()).status).toBe(409);
    work = { ...working, isWorking: false };
    await new Promise((resolve) => setImmediate(resolve));
    expect(restart).not.toHaveBeenCalled();
    expect((await press()).status).toBe(200);
  });

  it('refuses a second restart at the same time', async () => {
    const results = await Promise.all([world()(), world()()]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(runtime.spawnConversationSession).toHaveBeenCalledTimes(1);
  });

  it('answers 502 when the restart fails, and can be pressed again', async () => {
    runtime.spawnConversationSession.mockRejectedValueOnce(new Error('no pane'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await world()()).toMatchObject({ status: 502, body: { code: 'restart-failed', error: expect.stringContaining('failed') } });
    error.mockRestore();
    expect((await world()()).status).toBe(200);
  });
});
