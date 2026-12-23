/**
 * PAN-7057: a permission prompt keeps its age across a dashboard restart,
 * allowing an old one needs a confirmation that repeats its start time, every
 * answer is recorded without the command, and the agent hears of a long wait.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7057-late-permission-'));
process.env.OVERDECK_HOME = TEST_HOME;

vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));

const { createConversation, getConversationByName } = await import('../conversations.js');
const { closeOverdeckDatabase } = await import('../infra.js');
const { conversationPendingPermission, handleConversationPermissionAnswer } = await import('../conversation-permission.js');
const { settlePermissionOnHook } = await import('../conversation-permission-release.js');
const { listPermissionRequests, recordPermissionRequest, resetPermissionRegistryForTests } = await import('../conversation-permission-registry.js');
const { guardSessionPermissionAnswer } = await import('../session-permission-guard.js');
const { parsePermissionPrompt } = await import('../../agents/permission-prompt.js');
const { waitingToolCall } = await import('../../agents/permission-prompt-start.js');
const { answerSessionPaneChoice, paneChoiceFromText } = await import('../../session-pane-choice.js');

const fixture = (name: string, version = '2.1.280') =>
  readFileSync(new URL(`../../agents/__fixtures__/claude-code-${version}/${name}`, import.meta.url), 'utf8');
const BASH = fixture('permission-bash.txt');
const RM = fixture('permission-dangerous-rm.txt');
const SUBAGENT = fixture('permission-subagent.txt');
const ANSWERED = fixture('permission-answered.txt');
const signature = (screen: string) => parsePermissionPrompt(screen)!.signature;

const ASKED = '2026-12-21T14:56:09.000Z';
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.parse(ASKED) + ms).toISOString();
const COMMAND = 'touch /tmp/pan4278-probe-marker.txt';

createConversation({ name: 'late', tmuxSession: 'conv-late', cwd: TEST_HOME, title: 'Late' });
const conv = getConversationByName('late')!;

const transcript = join(TEST_HOME, 'session.jsonl');
const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const assistant = (messageId: string, timestamp: string, ...calls: Array<{ id: string; name?: string; input: unknown }>) => line({
  type: 'assistant', timestamp,
  message: { id: messageId, content: calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name ?? 'Bash', input: call.input })) },
});
const toolResult = (id: string, timestamp: string) => line({ type: 'user', timestamp, message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

const waitingCall = (_conv: unknown, prompt: Parameters<typeof waitingToolCall>[0]) => waitingToolCall(prompt, transcript);
const record = vi.fn();
const recorded = () => record.mock.calls.map(([entry]) => entry as { message: string; details: string; link?: string });

/** Answers the prompt `screen` shows; the pane shows `after` once keys were sent. */
async function answer(choice: string, nowMs: number, extra: Record<string, unknown> = {}, screen = BASH, after = ANSWERED) {
  const sent: string[] = [];
  const io = { read: async () => (sent.length === 0 ? screen : after), sendKey: async (key: string) => { sent.push(key); } };
  const result = await handleConversationPermissionAnswer(
    'late',
    { choice, signature: signature(screen), ...extra },
    { io, sleep: async () => {}, now: () => Date.parse(ASKED) + nowMs, waitingCall, via: 'the dashboard', record },
  );
  return { ...result, sent };
}

beforeEach(() => {
  resetPermissionRegistryForTests();
  record.mockClear();
  writeFileSync(transcript, toolResult('earlier', at(-1000)) + assistant('m1', ASKED, { id: 't1', input: { command: COMMAND } }));
});

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('the age of a prompt', () => {
  it('comes from the transcript when the dashboard has no memory of the request', async () => {
    const pending = await conversationPendingPermission(conv, { read: async () => BASH, now: () => at(22 * HOUR), waitingCall });
    expect(pending?.since).toBe(ASKED);
    // The rebuilt entry lets a terminal answer be recorded after a restart.
    expect(listPermissionRequests('late')).toEqual([expect.objectContaining({ agentKey: 'main', toolName: 'Bash', requestedAt: ASKED })]);
  });

  it('is unknown until the first sight when there is no transcript, and then stays put', async () => {
    const read = (hours: number) => conversationPendingPermission(conv, { read: async () => BASH, now: () => at(hours * HOUR), waitingCall: async () => null });
    expect((await read(1))?.since).toBe(at(HOUR));
    expect((await read(5))?.since).toBe(at(HOUR));
  });

  it('starts again when the same command is asked a second time', async () => {
    const read = (screen: string, hours: number) => conversationPendingPermission(conv, { read: async () => screen, now: () => at(hours * HOUR), waitingCall: async () => null });
    await read(BASH, 1);
    await read(ANSWERED, 2);
    expect((await read(BASH, 9))?.since).toBe(at(9 * HOUR));
  });

  it('ignores calls that have a result and calls of an earlier message', async () => {
    writeFileSync(transcript,
      assistant('m0', at(-50 * HOUR), { id: 'lost', input: { command: COMMAND } })
      + assistant('m1', at(-2 * HOUR), { id: 'done', input: { command: COMMAND } }, { id: 't2', input: { command: COMMAND } })
      + toolResult('done', at(-HOUR)));
    expect(await waitingToolCall(parsePermissionPrompt(BASH)!, transcript)).toMatchObject({ startedAt: at(-2 * HOUR) });
    writeFileSync(transcript, assistant('m1', ASKED, { id: 't1', input: { command: COMMAND } }) + toolResult('t1', at(1)));
    expect(await waitingToolCall(parsePermissionPrompt(BASH)!, transcript)).toBeNull();
  });

  it('finds a subagent\'s call in its own transcript', async () => {
    const command = parsePermissionPrompt(SUBAGENT)!.detailLines[0]!;
    const path = join(TEST_HOME, 'session', 'subagents', 'agent-a9ef.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, assistant('s1', at(-3 * HOUR), { id: 's', input: { command } }));
    expect(await waitingToolCall(parsePermissionPrompt(SUBAGENT)!, transcript)).toMatchObject({ agentId: 'a9ef', startedAt: at(-3 * HOUR) });
  });
});

describe('allowing an old prompt', () => {
  it('is refused with its age, and no key is sent', async () => {
    const result = await answer('allow-once', 22 * HOUR);
    expect(result).toMatchObject({ status: 409, sent: [], body: { code: 'late-approval-unconfirmed', since: ASKED, ageMs: 22 * HOUR } });
    expect(result.body['error']).toContain('waited 22 h');
    expect(result.body['error']).toContain('workspace may have changed');
    expect(record).not.toHaveBeenCalled();
  });

  it('needs the confirmation for allow-always too, and only this prompt\'s own start time confirms', async () => {
    expect((await answer('allow-always', 2 * HOUR)).status).toBe(409);
    for (const confirmedSince of [true, 'yes', at(1)]) {
      expect(await answer('allow-once', 2 * HOUR, { confirmedSince })).toMatchObject({ status: 409, sent: [] });
    }
    expect(await answer('allow-once', 2 * HOUR, { confirmedSince: ASKED })).toMatchObject({ body: { ok: true }, sent: ['Enter'] });
  });

  it('stays one step up to an hour', async () => {
    expect(await answer('allow-once', HOUR)).toMatchObject({ body: { ok: true }, sent: ['Enter'] });
  });

  it('never delays a denial', async () => {
    expect(await answer('deny', 22 * HOUR)).toMatchObject({ body: { ok: true, answered: 'deny' }, sent: ['Down', 'Down', 'Enter'] });
  });
});

describe('the record', () => {
  it('names the conversation, tool, age, answer, path and time, and never the command', async () => {
    await answer('allow-once', 22 * HOUR, { confirmedSince: ASKED });
    expect(recorded()).toHaveLength(1);
    const [row] = recorded();
    expect(row!.message).toBe('late: permission for Bash allowed once through the dashboard after 22 h');
    for (const part of ['Conversation: late', 'Tool: Bash', `since ${ASKED}`, 'Answer: allowed once', 'Through: the dashboard', `Answered: ${at(22 * HOUR)}`]) {
      expect(row!.details).toContain(part);
    }
    expect(JSON.stringify(row)).not.toContain('pan4278-probe-marker');
  });

  it('is not written when the prompt did not take the answer', async () => {
    expect((await answer('deny', HOUR, {}, BASH, BASH)).body['code']).toBe('delivery-unconfirmed');
    expect(record).not.toHaveBeenCalled();
  });
});

describe('what the finished call\'s hook reveals', () => {
  const finished = (startedAt: string, inputPreview = COMMAND) =>
    settlePermissionOnHook(conv, 'main', { kind: 'call-finished', toolName: 'Bash', inputPreview, startedAt }, record);
  const poll = (screen: string, ms: number) => conversationPendingPermission(conv, { read: async () => screen, now: () => at(ms), waitingCall });

  it('records a terminal approval and tells the agent about a long wait', async () => {
    await poll(BASH, HOUR);
    await poll(ANSWERED, 22 * HOUR);
    const note = finished(at(22 * HOUR));
    expect(note).toContain('waited 22 h');
    expect(note).toContain('may have changed');
    expect(recorded().map((row) => row.message)).toEqual(['late: permission for Bash allowed through the terminal after 22 h']);
    expect(finished(at(23 * HOUR))).toBeNull();
  });

  it('says nothing to the agent after a short wait, but still records it', async () => {
    await poll(BASH, 1000);
    expect(finished(at(60_000))).toBeNull();
    expect(recorded()).toHaveLength(1);
  });

  it('tells the agent about a confirmed late approval without recording it twice', async () => {
    await answer('allow-once', 22 * HOUR, { confirmedSince: ASKED });
    // A parallel Bash call that finishes first does not take the note.
    expect(finished(at(22 * HOUR), 'git status')).toBeNull();
    expect(finished(at(22 * HOUR))).toContain('waited 22 h');
    expect(recorded()).toHaveLength(1);
  });

  it('leaves the waiting call alone when a parallel call finishes', async () => {
    await poll(BASH, HOUR);
    expect(finished(at(2 * HOUR), 'git status')).toBeNull();
    expect(listPermissionRequests('late')).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('does not keep an entry the pane never showed once the thread moves on', () => {
    // The finishing hook of an approved call was lost; nothing else would clear it before the turn ends.
    recordPermissionRequest('late', {
      agentKey: 'main', agentId: null, agentType: null, agentDescription: null, toolName: 'Bash', toolInputPreview: COMMAND, requestedAt: ASKED,
    });
    finished(at(HOUR), 'git status');
    expect(listPermissionRequests('late')).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it('records a prompt that left the terminal without running its call', async () => {
    await poll(BASH, HOUR);
    await poll(ANSWERED, 2 * HOUR);
    settlePermissionOnHook(conv, 'main', { kind: 'turn-ended', at: at(3 * HOUR) }, record);
    expect(recorded().map((row) => row.message)).toEqual(['late: permission prompt for Bash closed in the terminal after 2 h, outcome unknown']);
  });
});

describe('a permission prompt answered as a menu', () => {
  // "1. Yes / 2. No" also reads as a numbered menu (`pan answer`, answer_pane_choice).
  const menu = (deps: Parameters<typeof answerSessionPaneChoice>[2], body: Record<string, unknown> = {}, session = 'conv-late') => {
    const sent: string[] = [];
    return answerSessionPaneChoice(session, { selectedIndex: 0, signature: paneChoiceFromText(RM)!.signature, ...body }, {
      capture: async () => (sent.length === 0 ? RM : ANSWERED),
      sendKey: async (_name, key) => { sent.push(key); },
      sleep: async () => {},
      sessionExists: async () => true,
      ...deps,
    }).then((result) => ({ ...result, sent }));
  };
  const guard = (hours: number) => ({
    permissionGuard: (session: string, prompt: Parameters<typeof waitingToolCall>[0], choice: 'allow-once' | 'allow-always' | 'deny', confirmedSince: unknown) =>
      guardSessionPermissionAnswer(session, prompt, choice, confirmedSince, {
        via: 'the pan CLI', now: () => Date.parse(ASKED) + hours * HOUR, record, transcriptPath: async () => transcript,
      }),
  });

  it('is refused by a path with no guard', async () => {
    expect(await menu({})).toMatchObject({ status: 409, body: { code: 'permission-prompt' }, sent: [] });
  });

  it('gets the same age check for a conversation and for an agent', async () => {
    recordPermissionRequest('late', {
      agentKey: 'main', agentId: null, agentType: null, agentDescription: null, toolName: 'Bash', toolInputPreview: '', requestedAt: ASKED,
    });
    for (const session of ['conv-late', 'agent-pan-1']) {
      const refused = await menu(guard(5), {}, session);
      expect(refused).toMatchObject({ status: 409, body: { code: 'late-approval-unconfirmed', since: ASKED }, sent: [] });
      expect(await menu(guard(5), { confirmedSince: ASKED }, session)).toMatchObject({ body: { ok: true }, sent: ['Enter'] });
    }
    expect(recorded().map((row) => row.details.split('\n')[0])).toEqual(['Conversation: late', 'Agent: agent-pan-1']);
  });

  it('lets a denial through at any age', async () => {
    expect(await menu(guard(50), { selectedIndex: 1 })).toMatchObject({ body: { ok: true }, sent: ['Down', 'Enter'] });
  });
});
