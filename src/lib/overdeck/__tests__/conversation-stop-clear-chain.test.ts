/**
 * PAN-4485: stop on a superseded /clear row stops the chain head, never
 * the superseded row's own (shared) runtime twice.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `stop-clear-chain-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

const { closeConversationPane, conversationHarnessAlive } = vi.hoisted(() => ({
  closeConversationPane: vi.fn().mockResolvedValue(undefined),
  conversationHarnessAlive: vi.fn().mockResolvedValue(false),
}));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  closeConversationPane,
  conversationHarnessAlive,
}));
vi.mock('../companion-terminal/index.js', () => ({ closeCompanionTerminalForOwner: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../dashboard/server/services/conversation-attachments.js', () => ({
  cleanupConversationAttachments: vi.fn().mockResolvedValue(undefined),
  cleanupUnreferencedConversationAttachments: vi.fn().mockResolvedValue(undefined),
}));
// PAN-6224: the resume surface wait polls a blank screen for 20s of real time
// otherwise, since this file's capturePane mock returns ''.
vi.mock('../claude-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claude-readiness.js')>()),
  waitForClaudeResumeSurface: vi.fn(async () => ({ kind: 'composer' as const })),
  confirmClaudeSurvivedResume: vi.fn(async () => undefined),
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation, getConversationByName, markConversationEnded, setClearedToConvId, archiveConversation } = await import('../conversations.js');
const { handleConversationResume, handleConversationStop } = await import('../conversation-runtime.js');
const { conversationStoppedSince } = await import('../conversation-stop-marks.js');
const { createKeptConversation } = await import('../kept-start.js');
const { cleanupUnreferencedConversationAttachments } = await import('../../../dashboard/server/services/conversation-attachments.js');
const { closeOverdeckDatabase: reopenDatabase } = await import('../infra.js');

const CWD = join(TEST_HOME, 'projects', 'fixture');
const PARENT_ENDED_AT_MS = 1_700_000_000_000;

beforeAll(() => {
  mkdirSync(CWD, { recursive: true });
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

function makeChain(suffix: string) {
  const parent = createConversation({ name: `parent-${suffix}`, tmuxSession: `conv-${suffix}`, cwd: CWD, harness: 'claude-code' });
  const sibling = createConversation({ name: `parent-${suffix}-post-clear`, tmuxSession: `conv-${suffix}`, cwd: CWD, harness: 'claude-code' });
  setClearedToConvId(parent.name, sibling.id);
  markConversationEnded(parent.name, PARENT_ENDED_AT_MS);
  return { parent, sibling };
}

describe('handleConversationStop clear-chain redirect', () => {
  it('stopping the sibling (chain head) stops the shared pane once; parent endedAt is unchanged', async () => {
    const { parent, sibling } = makeChain('a');

    await handleConversationStop(sibling.name, {});

    expect(closeConversationPane).toHaveBeenCalledTimes(1);
    expect(closeConversationPane).toHaveBeenCalledWith(`conv-a`);
    expect(getConversationByName(sibling.name)?.status).toBe('ended');
    expect(getConversationByName(parent.name)?.endedAt).toBe(new Date(PARENT_ENDED_AT_MS).toISOString());
  });

  it('stopping the superseded parent redirects to the chain head; parent endedAt is unchanged', async () => {
    const { parent, sibling } = makeChain('b');

    const response = await handleConversationStop(parent.name, {});
    const payload = JSON.parse(new TextDecoder().decode((response as unknown as { body: { body: Uint8Array } }).body.body));

    expect(closeConversationPane).toHaveBeenCalledTimes(1);
    expect(closeConversationPane).toHaveBeenCalledWith('conv-b');
    expect(getConversationByName(sibling.name)?.status).toBe('ended');
    expect(getConversationByName(parent.name)?.endedAt).toBe(new Date(PARENT_ENDED_AT_MS).toISOString());
    expect(payload['stoppedConversation']).toBe(sibling.name);
  });

  it('stopping the parent of a broken chain stops nothing', async () => {
    const { parent, sibling } = makeChain('c');
    archiveConversation(sibling.name);

    await handleConversationStop(parent.name, {});

    expect(closeConversationPane).not.toHaveBeenCalled();
    expect(getConversationByName(parent.name)?.endedAt).toBe(new Date(PARENT_ENDED_AT_MS).toISOString());
  });
});

describe('handleConversationStop records a deliberate stop (PAN-5091)', () => {
  it('marks the stopped conversation, so restart recovery never offers it', async () => {
    const conv = createConversation({ name: 'stop-mark-plain', tmuxSession: 'conv-stop-mark-plain', cwd: CWD, harness: 'claude-code' });
    const before = Date.now();
    expect(conversationStoppedSince(conv.name, before)).toBe(false);
    await handleConversationStop(conv.name, {});
    expect(conversationStoppedSince(conv.name, before)).toBe(true);
    expect(getConversationByName(conv.name)?.status).toBe('ended');
  });

  it('the mark is on the row, so it outlives the dashboard process (PAN-5673)', async () => {
    const conv = createConversation({ name: 'stop-mark-durable', tmuxSession: 'conv-stop-mark-durable', cwd: CWD, harness: 'claude-code' });
    const before = Date.now();
    await handleConversationStop(conv.name, {});
    reopenDatabase(); // the next read opens overdeck.db again, as a restarted dashboard does
    expect(conversationStoppedSince(conv.name, before)).toBe(true);
  });

  it('re-attaching a resume to a live harness clears the mark (PAN-5673)', async () => {
    const conv = createConversation({ name: 'stop-mark-reattach', tmuxSession: 'conv-stop-mark-reattach', cwd: CWD, harness: 'claude-code' });
    const before = Date.now();
    await handleConversationStop(conv.name, {});
    expect(conversationStoppedSince(conv.name, before)).toBe(true);
    conversationHarnessAlive.mockResolvedValueOnce(true);
    await handleConversationResume(conv.name, {}, { resolveSessionFile: async () => null });
    expect(conversationStoppedSince(conv.name, 0)).toBe(false);
  });
});

describe('the files of a stopped conversation', () => {
  it('stay while its message waits for the first start (PAN-8169)', async () => {
    const waiting = createKeptConversation({ name: 'stop-waiting', tmuxSession: 'conv-stop-waiting', cwd: CWD, harness: 'claude-code' }, '@shot.png');
    const started = createConversation({ name: 'stop-started', tmuxSession: 'conv-stop-started', cwd: CWD, harness: 'claude-code' });
    for (const { name } of [waiting, started]) await handleConversationStop(name, {});
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.mocked(cleanupUnreferencedConversationAttachments).mock.calls).toEqual([[{ name: started.name, sessionFile: null }]]);
  });
});
