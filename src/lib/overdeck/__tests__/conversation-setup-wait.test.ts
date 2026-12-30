/** PAN-8132 WI-6: a message sent before setup is done is kept on the row and sent once when it is. */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = join(tmpdir(), `setup-wait-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));

const { closeOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, createConversation, getConversationByName, markConversationActive, markConversationEnded, updateSpawnError } = await import('../conversations.js');
const { markConversationRowsEnded } = await import('../conversation-lifecycle-rows.js');
const { readSetupWait } = await import('../conversation-setup-store.js');
const { isStartingAfterSetup, resumeSetupWaits, setupRefusal, startWhenReady } = await import('../conversation-setup-wait.js');
const { handleConversationMessage } = await import('../conversation-message.js');
const { withCurrentRows } = await import('../conversation-list.js');
const { isRespawnPending } = await import('../../../dashboard/server/services/pending-respawn.js');

type Blocker = { blocker: 'tools' | 'coding-agent' | 'sign-in'; agent: 'claude' | null } | null;
const TOOLS: Blocker = { blocker: 'tools', agent: null };
const NOT_INSTALLED: Blocker = { blocker: 'coding-agent', agent: 'claude' };
const SIGN_IN: Blocker = { blocker: 'sign-in', agent: 'claude' };

let blocker: Blocker;
let count = 0;
const findBlocker = vi.fn(async (what: { signIn?: boolean; cwd: string }): Promise<Blocker> => (blocker?.blocker === 'sign-in' && what.signIn === false ? null : blocker));
const start = vi.fn(async (_input: { message: string; tmuxSession: string; claudeSessionId: string }) => undefined);
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sent = () => start.mock.calls.map(([input]) => input.message);

function conversation(startedBy: 'operator' | 'agent' | 'pipeline' = 'operator') {
  const name = `wait-${count += 1}`;
  return createConversation({
    name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code', claudeSessionId: `session-${name}`, workspaceId: null,
    startOrigin: { startedBy } as never,
  });
}
const begin = (conv: ReturnType<typeof conversation>, message = 'hello') => startWhenReady({
  conv, tmuxSession: conv.tmuxSession, cwd: conv.cwd, claudeSessionId: conv.claudeSessionId!, harness: 'claude-code',
  launchContext: { bareContext: false, skipClaudeMd: false, skillOverrides: null } as never, message,
}, start as never, { findBlocker });
const row = async (name: string) => (await withCurrentRows([], 100, 0)).find((r) => r.name === name)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  blocker = null;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('startWhenReady', () => {
  it('starts at once when nothing is in the way', async () => {
    const conv = conversation();
    await begin(conv);
    expect(sent()).toEqual(['hello']);
    expect(readSetupWait(conv.name)).toBeNull();
  });

  it('keeps the message, says what it waits for without the text, and sends it once', async () => {
    blocker = NOT_INSTALLED;
    const conv = conversation();
    const done = begin(conv, 'a private plan');
    await later(0);

    const waiting = await row(conv.name);
    expect(waiting.setupWait).toEqual({ blocker: 'coding-agent', agent: 'claude', since: expect.any(String) });
    expect(waiting.spawnError).toBeNull();
    expect(JSON.stringify(waiting)).not.toContain('a private plan');

    blocker = SIGN_IN;
    await later(3_000);
    expect((await row(conv.name)).setupWait).toMatchObject({ blocker: 'sign-in' });
    expect(start).not.toHaveBeenCalled();

    blocker = null;
    await later(3_000);
    await done;
    await later(60_000);
    expect(sent()).toEqual(['a private plan']);
    expect(start.mock.calls[0]![0]).toMatchObject({ tmuxSession: conv.tmuxSession, claudeSessionId: conv.claudeSessionId, harness: 'claude-code' });
    expect((await row(conv.name)).setupWait).toBeUndefined();
  });

  it('sends a second message after the first, in the same turn', async () => {
    blocker = TOOLS;
    const conv = conversation();
    const done = begin(conv, 'first');
    await later(0);
    const response = await handleConversationMessage(conv.name, { message: 'second' });
    expect(response.status).toBe(202);
    blocker = null;
    await later(3_000);
    await done;
    expect(sent()).toEqual(['first\n\nsecond']);
  });

  it('waits for hours without the row being ended, and then says that it starts', async () => {
    blocker = SIGN_IN;
    const conv = conversation();
    const done = begin(conv);
    await later(3 * 60 * 60_000);
    expect(isRespawnPending(conv.tmuxSession)).toBe(true);
    expect(getConversationByName(conv.name)!.status).toBe('active');

    let sessionIsUp = () => {};
    start.mockImplementationOnce(() => new Promise<undefined>((resolve) => { sessionIsUp = () => resolve(undefined); }));
    blocker = null;
    await later(3_000);
    expect(isStartingAfterSetup(conv.name)).toBe(true);
    expect(await row(conv.name)).toMatchObject({ startingAfterSetup: true });
    sessionIsUp();
    await done;
    expect(isStartingAfterSetup(conv.name)).toBe(false);
    expect(isRespawnPending(conv.tmuxSession)).toBe(false);
  });

  it.each([
    ['stopped', (name: string) => markConversationEnded(name)],
    ['archived', (name: string) => archiveConversation(name)],
    ['ended by the repair of stale rows', (name: string) => { markConversationRowsEnded([{ name, endedAtMs: Date.now() }]); }],
  ])('drops the message of a conversation that is %s, also when it runs again before the next look', async (_how, end) => {
    blocker = NOT_INSTALLED;
    const conv = conversation();
    const done = begin(conv);
    await later(0);
    end(conv.name);
    markConversationActive(conv.name);
    blocker = null;
    await later(3_000);
    await done;
    expect(start).not.toHaveBeenCalled();
    expect(isRespawnPending(conv.tmuxSession)).toBe(false);
  });

  it('does not start a conversation that was stopped during the first check', async () => {
    const conv = conversation();
    findBlocker.mockImplementationOnce(async () => { markConversationEnded(conv.name); return null; });
    await begin(conv);
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['agent', 'pipeline'] as const)('never holds a start by %s: its caller reads the spawn error', async (startedBy) => {
    blocker = NOT_INSTALLED;
    const conv = conversation(startedBy);
    start.mockImplementationOnce(async () => { updateSpawnError(conv.name, 'claude not found'); return undefined; });
    await begin(conv);
    expect(findBlocker).not.toHaveBeenCalled();
    expect(sent()).toEqual(['hello']);
    expect(getConversationByName(conv.name)!.spawnError).toBe('claude not found');
  });

  it('starts when the check itself breaks', async () => {
    findBlocker.mockRejectedValueOnce(new Error('no answer'));
    await begin(conversation());
    expect(sent()).toEqual(['hello']);
  });
});

describe('resumeSetupWaits', () => {
  it('sends the kept messages once after a restart of the dashboard', async () => {
    blocker = SIGN_IN;
    const conv = conversation();
    // The first process never looks again: its timer is dropped with it.
    void begin(conv, 'before the restart');
    await later(0);
    vi.clearAllTimers();

    resumeSetupWaits(start as never, { findBlocker });
    expect(isRespawnPending(conv.tmuxSession)).toBe(true);
    await later(6_000);
    expect(start).not.toHaveBeenCalled();
    blocker = null;
    await later(3_000);
    expect(sent()).toEqual(['before the restart']);
  });
});

describe('setupRefusal', () => {
  const answer = async (response: Awaited<ReturnType<typeof setupRefusal>>) =>
    response && { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as { error: string } };

  it('waits for Herdr, then lets the resume go on', async () => {
    blocker = TOOLS;
    const refusal = setupRefusal(conversation(), false, { findBlocker });
    await later(30_000);
    blocker = null;
    await later(3_000);
    expect(await refusal).toBeNull();
  });

  it('answers 409 after 60 seconds, and at once for a coding agent that is not installed', async () => {
    blocker = TOOLS;
    const refusal = setupRefusal(conversation(), false, { findBlocker });
    await later(63_000);
    expect(await answer(await refusal)).toMatchObject({ status: 409, body: { error: expect.stringContaining('still setting up') } });

    blocker = NOT_INSTALLED;
    expect(await answer(await setupRefusal(conversation(), false, { findBlocker }))).toMatchObject({ status: 409, body: { error: expect.stringContaining('Claude Code is not installed yet') } });
  });

  it('refuses a second start of a conversation that still waits', async () => {
    blocker = SIGN_IN;
    const conv = conversation();
    void begin(conv);
    await later(0);
    expect((await setupRefusal(conv, false, { findBlocker }))!.status).toBe(409);
    markConversationEnded(conv.name);
    await later(3_000);
  });

  it('starts a conversation that waits for a sign-in when the user says so, with its kept message', async () => {
    blocker = SIGN_IN;
    const conv = conversation();
    const done = begin(conv, 'kept');
    await later(0);
    expect(findBlocker).toHaveBeenCalledWith(expect.objectContaining({ cwd: TEST_HOME, signIn: true }));
    expect((await setupRefusal(conv, true, { findBlocker }))!.status).toBe(202);
    await later(3_000);
    await done;
    expect(sent()).toEqual(['kept']);
  });

  it('does not start without the program, whatever the user says', async () => {
    blocker = NOT_INSTALLED;
    const conv = conversation();
    void begin(conv);
    await later(0);
    expect((await setupRefusal(conv, true, { findBlocker }))!.status).toBe(409);
    await later(3_000);
    expect(start).not.toHaveBeenCalled();
    markConversationEnded(conv.name);
    await later(3_000);
  });

  it('forgets Start anyway when the conversation is stopped before it starts', async () => {
    blocker = SIGN_IN;
    const conv = conversation();
    void begin(conv);
    await later(0);
    await setupRefusal(conv, true, { findBlocker });
    markConversationEnded(conv.name);
    await later(3_000);
    markConversationActive(conv.name);
    void begin(conv, 'again');
    await later(6_000);
    expect(start).not.toHaveBeenCalled();
    markConversationEnded(conv.name);
    await later(3_000);
  });
});
