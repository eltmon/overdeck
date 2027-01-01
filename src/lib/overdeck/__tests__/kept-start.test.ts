/** PAN-8169 WI-1: messages kept until their conversation starts, and the doors around a waiting conversation. */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../conversation-reads.js', () => ({ resolveSessionFile: async () => null, generateAiTitle: async () => {} }));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, createConversation, getConversationByName, listConversations, markConversationEnded } = await import('../conversations.js');
const store = await import('../conversation-scheduled-messages.js');
const kept = await import('../kept-start.js');
const { handleConversationMessage } = await import('../conversation-message.js');
const { handleConversationResume, handleConversationSwitchModel } = await import('../conversation-runtime.js');
const { decodeDoorResponse, deliverScheduledHeadNow, tickScheduledMessages } = await import('../scheduled-message-delivery.js');
const { listConversationLifecycleRows, markConversationRowsEnded } = await import('../conversation-lifecycle-rows.js');

const NAME = 'fresh';
let testHome: string;
const originalEnv = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };

beforeEach(() => {
  testHome = join(tmpdir(), `pan-8169-kept-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testHome, { recursive: true, force: true });
});

function create(text = 'first', name = NAME, beganInSimpleView = false) {
  return kept.createKeptConversation({ name, tmuxSession: `conv-${name}`, cwd: testHome, harness: 'claude-code', title: 'New conversation', titleSource: 'default' }, text, beganInSimpleView);
}
const state = (name = NAME) => getConversationByName(name)!.awaitingStart;
const rows = (name = NAME) => store.listScheduledMessages(name, { includeDelivered: true }).map((row) => [row.text, row.status, row.resetSource]);
const everything = () => ({
  conversations: getOverdeckDatabase().prepare('SELECT * FROM conversations ORDER BY name').all(),
  messages: getOverdeckDatabase().prepare('SELECT * FROM conversation_scheduled_messages ORDER BY id').all(),
});

describe('createKeptConversation', () => {
  it('stores the waiting row and its message together', () => {
    expect(create()).toMatchObject({ name: NAME, status: 'active', awaitingStart: 'waiting' });
    expect(rows()).toEqual([['first', 'pending', 'start']]);
  });

  it('stores no message for an empty text', () => {
    create('');
    expect(state()).toBe('waiting');
    expect(rows()).toEqual([]);
  });

  it.each(['conversations', 'conversation_scheduled_messages'])('stores nothing when the insert into %s throws', (table) => {
    getOverdeckDatabase().exec(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    expect(() => create()).toThrow(/refused/);
    expect(everything()).toEqual({ conversations: [], messages: [] });
  });
});

describe('an attempt', () => {
  it('is taken by one caller, claims, and turns the rest into ordinary messages', () => {
    create();
    const token = kept.beginStartAttempt(NAME)!;
    expect(kept.beginStartAttempt(NAME)).toBeNull();
    expect(state()).toBe(token);
    expect(kept.ownsStartAttempt(NAME, token)).toBe(true);
    expect(kept.claimKeptMessages(NAME, token).map((row) => row.text)).toEqual(['first']);

    expect(kept.keepMessageForStart(NAME, 'during the launch')).toMatchObject({ status: 'kept' });
    expect(kept.finishStart(NAME, token)).toBe(1);
    expect(state()).toBeNull();
    expect(rows()).toEqual([['first', 'delivered', 'start'], ['during the launch', 'pending', null]]);
    expect(store.listConversationsWithDueWork(Date.now())).toEqual([NAME]);
    expect(kept.keepMessageForStart(NAME, 'late')).toEqual({ status: 'not-waiting' });
  });

  it('gives its messages back on release, and keeps them on a final failure', () => {
    create();
    const first = kept.beginStartAttempt(NAME)!;
    kept.claimKeptMessages(NAME, first);
    kept.releaseStart(NAME, first);
    expect([state(), rows()]).toEqual(['waiting', [['first', 'pending', 'start']]]);

    const second = kept.beginStartAttempt(NAME)!;
    kept.claimKeptMessages(NAME, second);
    kept.failStart(NAME, second, 'raw reason');
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: 'failed', status: 'active', spawnError: 'raw reason' });
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    expect(kept.beginStartAttempt(NAME)).toBeNull();

    expect(kept.retryStart(NAME)).toBe(true);
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: 'waiting', spawnError: null });
    expect(kept.retryStart(NAME)).toBe(false);
  });

  const replacements: [string, (token: string) => void][] = [
    ['its token was replaced', () => { kept.takeOverStartAttempts(); }],
    ['the conversation was stopped', () => markConversationEnded(NAME)],
    ['the conversation was archived', () => archiveConversation(NAME)],
  ];
  it.each(replacements)('writes nothing when %s', (_case, replace) => {
    create();
    const token = kept.beginStartAttempt(NAME)!;
    kept.claimKeptMessages(NAME, token);
    kept.keepMessageForStart(NAME, 'second');
    replace(token);
    const before = everything();

    expect(kept.ownsStartAttempt(NAME, token)).toBe(false);
    expect(kept.claimKeptMessages(NAME, token)).toEqual([]);
    expect(kept.finishStart(NAME, token)).toBe(0);
    kept.releaseStart(NAME, token);
    kept.failStart(NAME, token, 'late');
    expect(everything()).toEqual(before);
  });

  it('is taken over at boot only when it runs', () => {
    for (const name of ['running', 'waiting-one', 'failed-one', 'stopped']) create('hi', name);
    const old = kept.beginStartAttempt('running')!;
    kept.failStart('failed-one', kept.beginStartAttempt('failed-one')!, 'x');
    kept.beginStartAttempt('stopped');
    markConversationEnded('stopped');

    const taken = kept.takeOverStartAttempts();
    expect(taken.map((attempt) => attempt.name)).toEqual(['running']);
    expect(taken[0]!.token).not.toBe(old);
    expect(kept.ownsStartAttempt('running', taken[0]!.token)).toBe(true);
  });

  it('leaves a claimed message claimed when a stopped conversation starts again', () => {
    create();
    kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!);
    markConversationEnded(NAME);
    expect(kept.retryStart(NAME)).toBe(true);
    expect(getConversationByName(NAME)).toMatchObject({ status: 'active', endedAt: null, awaitingStart: 'waiting' });
    expect(rows()).toEqual([['first', 'sending', 'start']]);
  });
});

describe('the messages of one delivery (D-4)', () => {
  const long = (length: number) => 'x'.repeat(length);
  it.each([
    ['joins plain messages in order', ['a', 'b', 'c'], ['a', 'b', 'c']],
    ['ends before a command', ['a', '/compact', 'c'], ['a']],
    ['sends a leading command alone', ['/review it', 'b'], ['/review it']],
    ['counts the blank line between two messages', [long(25_000), long(24_998), 'c'], [long(25_000), long(24_998)]],
    ['ends before it passes the limit', [long(25_000), long(24_999)], [long(25_000)]],
  ])('%s', (_case, [first, ...others], group) => {
    create(first);
    for (const text of others) kept.keepMessageForStart(NAME, text);
    const claimed = kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!);
    expect(claimed.map((row) => row.text)).toEqual(group);
    expect(claimed.every((row) => row.status === 'sending')).toBe(true);
  });

  it('takes an edit and a cancel until the claim', () => {
    create('one');
    kept.keepMessageForStart(NAME, 'two');
    const [one, two] = store.listScheduledMessages(NAME);
    expect(store.editScheduledMessage(NAME, one!.id, 'one, changed', Date.now()).status).toBe('saved');
    expect(store.cancelScheduledMessage(NAME, two!.id).status).toBe('removed');
    expect(kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!).map((row) => row.text)).toEqual(['one, changed']);
    expect(store.cancelScheduledMessage(NAME, one!.id).status).toBe('already-sent');
  });
});

describe('the question about the account (PAN-8316)', () => {
  const CHATGPT = { harness: 'codex', model: 'gpt-6.1-terra', effort: 'high' } as const;
  const ask = (name = NAME) => create('first', name, true);

  it('is the first stored state of a conversation from the simple view only', () => {
    expect(ask()).toMatchObject({ awaitingStart: 'ask-account' });
    expect(create('hi', 'full')).toMatchObject({ awaitingStart: 'waiting' });
    expect(kept.beginStartAttempt(NAME)).toBeNull();
    expect(kept.listWaitingStarts().sort()).toEqual([NAME, 'full'].sort());
  });

  it('is no attempt, so a restart takes nothing over', () => {
    ask();
    ask('again');
    kept.changeStartAccount('again', null);
    expect(kept.takeOverStartAttempts()).toEqual([]);
    for (const [name, value] of [[NAME, 'ask-account'], ['again', 'change-account']] as const) {
      expect(state(name)).toBe(value);
      expect(kept.ownsStartAttempt(name, value)).toBe(false);
    }
    expect(kept.listWaitingStarts()).toEqual([NAME]);
  });

  it.each([
    ['ask-account', 'stopped', () => markConversationEnded(NAME)],
    ['ask-account', 'archived', () => archiveConversation(NAME)],
    ['change-account', 'stopped', () => markConversationEnded(NAME)],
    ['change-account', 'archived', () => archiveConversation(NAME)],
  ])('comes back at %s after it was %s and resumed', (value, _case, end) => {
    ask();
    if (value === 'change-account') kept.changeStartAccount(NAME, null);
    end();
    expect(kept.changeStartAccount(NAME, CHATGPT)).toBe('not-waiting');
    expect(kept.retryStart(NAME)).toBe(true);
    expect(getConversationByName(NAME)).toMatchObject({ status: 'active', archivedAt: null, awaitingStart: value });
  });

  it('is answered once, with another program or with the one of the row', () => {
    ask();
    expect(kept.answerAccountQuestion(NAME, CHATGPT)).toBe(true);
    expect(getConversationByName(NAME)).toMatchObject({ ...CHATGPT, awaitingStart: 'waiting' });
    expect(kept.answerAccountQuestion(NAME, null)).toBe(false);

    ask('keeps');
    expect(kept.answerAccountQuestion('keeps', null)).toBe(true);
    expect(getConversationByName('keeps')).toMatchObject({ harness: 'claude-code', awaitingStart: 'waiting' });
  });

  it('leaves the question of a person to a person', () => {
    ask();
    kept.changeStartAccount(NAME, null);
    expect(kept.answerAccountQuestion(NAME, CHATGPT)).toBe(false);
    expect(state()).toBe('change-account');
  });

  const CHANGEABLE: [string, () => void][] = [
    ['ask-account', () => { ask(); }],
    ['change-account', () => { ask(); kept.changeStartAccount(NAME, null); }],
    ['waiting', () => { create(); }],
    ['failed', () => { create(); kept.failStart(NAME, kept.beginStartAttempt(NAME)!, 'no such program'); }],
  ];
  it.each(CHANGEABLE)('can change while the row is %s', (value, seed) => {
    seed();
    expect(state()).toBe(value);
    expect(kept.canChangeStartAccount(NAME)).toBe(true);
    expect(kept.changeStartAccount(NAME, CHATGPT)).toBe('changed');
    expect(getConversationByName(NAME)).toMatchObject({ ...CHATGPT, awaitingStart: 'waiting', spawnError: null });
    expect(kept.changeStartAccount(NAME, null)).toBe('changed');
    expect(getConversationByName(NAME)).toMatchObject({ ...CHATGPT, awaitingStart: 'change-account' });
  });

  const MAY_HAVE_ARRIVED: [string, () => void][] = [
    ['an attempt runs', () => { create(); kept.beginStartAttempt(NAME); }],
    ['a message is being sent', () => { create(); kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!); markConversationEnded(NAME); kept.retryStart(NAME); }],
    ['the delivery could not be checked', () => { create(); kept.failStart(NAME, kept.beginStartAttempt(NAME)!, kept.UNCHECKED_DELIVERY); }],
  ];
  it.each(MAY_HAVE_ARRIVED)('cannot change when %s', (_case, seed) => {
    seed();
    const before = everything();
    expect(kept.canChangeStartAccount(NAME)).toBe(false);
    for (const program of [CHATGPT, null]) expect(kept.changeStartAccount(NAME, program)).toBe('being-sent');
    expect(everything()).toEqual(before);
  });

  it('cannot change for a conversation that does not wait', () => {
    expect(kept.changeStartAccount('nobody', CHATGPT)).toBe('not-waiting');
    create();
    kept.finishStart(NAME, kept.beginStartAttempt(NAME)!);
    expect(kept.changeStartAccount(NAME, CHATGPT)).toBe('not-waiting');
  });

  it('gives no start to a check of the old program', () => {
    const checked = create();
    kept.changeStartAccount(NAME, CHATGPT);
    expect(kept.beginStartAttempt(NAME, checked)).toBeNull();
    expect(kept.beginStartAttempt(NAME, CHATGPT)).not.toBeNull();
  });
});

describe('keepMessageForStart', () => {
  it('stores a message that is sent again under its id only once (PAN-8248)', () => {
    create();
    const woken: string[] = [];
    const stop = kept.onKeptStartWake((name) => woken.push(name));
    const stored = kept.keepMessageForStart(NAME, 'second', 'id-1');
    expect(kept.keepMessageForStart(NAME, 'second', 'id-1')).toEqual(stored);
    stop();
    expect(woken).toEqual([NAME]);
    expect(rows().map(([text]) => text)).toEqual(['first', 'second']);
  });

  it('answers with the stored message also after the conversation started (PAN-8248)', () => {
    create('');
    kept.keepMessageForStart(NAME, 'only', 'id-1');
    const token = kept.beginStartAttempt(NAME)!;
    kept.claimKeptMessages(NAME, token);
    kept.finishStart(NAME, token);
    expect(kept.keepMessageForStart(NAME, 'only', 'id-1')).toMatchObject({ status: 'kept', message: { text: 'only', status: 'delivered' } });
    expect(kept.keepMessageForStart(NAME, 'only', 'id-2')).toEqual({ status: 'not-waiting' });
    expect(rows()).toEqual([['only', 'delivered', 'start']]);
  });

  it('starts no new try of a failed conversation for a message that it has (PAN-8248)', () => {
    create();
    kept.keepMessageForStart(NAME, 'second', 'id-1');
    kept.failStart(NAME, kept.beginStartAttempt(NAME)!, 'x');
    expect(kept.keepMessageForStart(NAME, 'second', 'id-1')).toMatchObject({ status: 'kept' });
    expect(state()).toBe('failed');
  });

  it('keeps the same text twice when it was sent twice, with other ids or without one (PAN-8248)', () => {
    create();
    for (const id of ['id-1', 'id-2', undefined, undefined]) kept.keepMessageForStart(NAME, 'go on', id);
    expect(rows().map(([text]) => text)).toEqual(['first', 'go on', 'go on', 'go on', 'go on']);
    create('other', 'plain');
    expect(kept.keepMessageForStart('plain', 'go on', 'id-1')).toMatchObject({ status: 'kept', message: { conversationName: 'plain' } });
  });

  it('refuses bad text, a full queue and a conversation that does not wait', () => {
    create('');
    expect(kept.keepMessageForStart(NAME, ' ')).toMatchObject({ status: 'invalid', code: 'empty' });
    for (let i = 0; i < store.MAX_SCHEDULED_PER_CONVERSATION; i++) expect(kept.keepMessageForStart(NAME, `m${i}`).status).toBe('kept');
    expect(kept.keepMessageForStart(NAME, 'one more')).toEqual({ status: 'queue-full' });
    markConversationEnded(NAME);
    expect(kept.keepMessageForStart(NAME, 'x')).toEqual({ status: 'not-waiting' });
    createConversation({ name: 'plain', tmuxSession: 'conv-plain', cwd: testHome });
    expect(kept.keepMessageForStart('plain', 'x')).toEqual({ status: 'not-waiting' });
  });

  it('starts a new try on a failed conversation and wakes the driver', () => {
    create();
    kept.failStart(NAME, kept.beginStartAttempt(NAME)!, 'x');
    const woken: string[] = [];
    const stop = kept.onKeptStartWake((name) => woken.push(name));
    kept.keepMessageForStart(NAME, 'again');
    stop();
    kept.wakeKeptStart(NAME);
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: 'waiting', spawnError: null });
    expect(woken).toEqual([NAME]);
  });
});

describe('a conversation that has waited for an hour', () => {
  beforeEach(() => {
    create();
    getOverdeckDatabase().prepare('UPDATE conversations SET created_at = created_at - 3600000').run();
    getOverdeckDatabase().prepare('UPDATE conversation_scheduled_messages SET not_before = not_before - 3600000').run();
  });

  it('gets nothing from the queue tick, the send-now door or the crash recovery', async () => {
    const deps = { deliver: vi.fn(), resume: vi.fn(), readUsageLimit: async () => null, emit: vi.fn() };
    expect(await tickScheduledMessages(deps)).toEqual([]);
    expect(await deliverScheduledHeadNow(NAME, deps)).toBe('not-claimed');
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!);
    expect(store.recoverInterruptedScheduledMessages(Date.now())).toBe(0);
    expect(await tickScheduledMessages(deps)).toEqual([]);
    expect(rows()).toEqual([['first', 'sending', 'start']]);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('is not ended when the harness of an attempt exits', async () => {
    const { applyAgentLifecycleEventWithDeps } = await import('../../../dashboard/server/services/agent-projection.js');
    kept.beginStartAttempt(NAME);
    const eventStore = { appendAsync: async () => 1, append: () => 1, emitOnly: () => undefined } as never;
    const result = await applyAgentLifecycleEventWithDeps(eventStore, `conv-${NAME}`, { event: 'exited', at: new Date().toISOString() } as never, {
      readAgentState: () => null, respawnStartedAt: () => null,
    });
    expect(result).toEqual({ applied: false, reason: 'awaiting-start' });
    expect(getConversationByName(NAME)).toMatchObject({ status: 'active' });
  });

  it('is not ended by the batched repair write', () => {
    expect(listConversationLifecycleRows({ scope: 'all' })).toMatchObject([{ name: NAME, awaitingStart: 'waiting' }]);
    expect(markConversationRowsEnded([{ name: NAME, endedAtMs: Date.now() }])).toBe(0);
    expect(listConversations()[0]).toMatchObject({ status: 'active' });
  });
});

describe('the doors of a waiting conversation', () => {
  const send = async (message: string, origin?: 'typed') => decodeDoorResponse(await handleConversationMessage(NAME, { message }, {
    resolveSessionFile: async () => null, generateAiTitle: async () => {}, ...(origin ? { origin } : { sender: { id: 'agent-pan-1', role: 'work', issue: 'PAN-1' } }),
  }));

  it("keeps the operator's message behind the first and refuses an agent's", async () => {
    create();
    expect(await send('second', 'typed')).toMatchObject({ status: 202, body: { ok: true, kept: true } });
    expect(await send('from an agent')).toMatchObject({ status: 409, body: { retryable: true, deliveryUnknown: false } });
    expect(rows().map(([text]) => text)).toEqual(['first', 'second']);
    expect(getConversationByName(NAME)!.title).toBe('second');
  });

  it('resumes through the driver, and only a person ends a final failure', async () => {
    create();
    const woken: string[] = [];
    const stop = kept.onKeptStartWake((name) => woken.push(name));
    const resume = (resumeCause?: 'system') => handleConversationResume(NAME, {}, { resolveSessionFile: async () => null, ...(resumeCause ? { resumeCause } : {}) });
    kept.failStart(NAME, kept.beginStartAttempt(NAME)!, 'x');
    expect((await resume('system')).status).toBe(200);
    expect(state()).toBe('failed');
    const answer = decodeDoorResponse(await resume());
    stop();
    expect(answer).toMatchObject({ status: 200, body: { awaitingStart: 'waiting', reattached: false, sessionAlive: false } });
    expect(woken).toEqual([NAME, NAME]);
  });

  it('refuses a model change', async () => {
    create();
    expect(decodeDoorResponse(await handleConversationSwitchModel(NAME, { model: 'claude-sonnet-4-6' }))).toMatchObject({ status: 409, body: { code: 'awaiting-start' } });
  });
});
