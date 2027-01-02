/**
 * PAN-8249: one status line for a question. The store is a real file, and a restart is a new store over it. The two
 * providers' own posts run over fakes of their API clients.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatStatusLines, showGateStatus, STATUS_LINE_KEEP_MS, type ChatQuestion, type ChatStatus, type ChatStatusPost } from '../chat-status-line.js';
import { GoogleChatPostError } from '../google-chat-api.js';
import { googleChatStatusPost } from '../google-chat-relay.js';
import { slackStatusPost } from '../slack-thread-relay.js';
import { SlackApiError } from '../slack-web-api.js';

const QUESTION: ChatQuestion = { provider: 'slack', installationId: 'T1', eventId: 'e1' };
const LATER = new Error('later');
const REFUSED = new Error('refused');

let dir: string;
let path: string;
let clock: number;
let lines: ChatStatusLines;
/** What the provider got. */
let calls: string[];
/** The failures of the next calls; a call succeeds when there is none. */
let failures: Array<Error | null>;
let ref: string | null;

const answered = (call: string): void => {
  calls.push(call);
  const failure = failures.shift();
  if (failure) throw failure;
};
const how: ChatStatusPost = {
  async post(text, nth) {
    answered(`post ${nth} ${text}`);
    return ref;
  },
  remove: async (at) => answered(`remove ${at}`),
  mayRetry: (error) => error === LATER,
};
const open = (): ChatStatusLines => (lines = new ChatStatusLines({ path: () => path, now: () => clock }));
const show = (status: ChatStatus, question = QUESTION): Promise<void> => lines.show(question, status, `the ${status}`, how);
const clear = (status: ChatStatus, question = QUESTION): Promise<void> => lines.clear(question, status, how);
/** A file as an earlier run, or an older version, left it. */
async function keep(records: Record<string, unknown>): Promise<void> {
  await mkdir(join(dir, 'integrations'), { recursive: true });
  await writeFile(path, JSON.stringify({ v: 1, lines: records }));
  open();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chat-status-line-'));
  path = join(dir, 'integrations', 'chat-status-lines.json');
  clock = Date.UTC(2026, 11, 30);
  calls = [];
  failures = [];
  ref = '1.5';
  open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('the status line', () => {
  it('is posted once and deleted once (PAN-8484)', async () => {
    expect(await lines.shown(QUESTION)).toBeNull();
    await show('waits');
    await show('waits');
    expect(await lines.shown(QUESTION)).toBe('waits');
    await clear('waits');
    await clear('waits');
    expect(await lines.shown(QUESTION)).toBeNull();
    await show('waits');
    expect(calls).toEqual(['post 0 the waits', 'remove 1.5']);
  });

  it('goes on after a restart', async () => {
    await show('waits');
    open();
    await show('waits');
    await clear('waits');
    open();
    await clear('waits');
    await show('waits');
    expect(calls).toEqual(['post 0 the waits', 'remove 1.5']);
  });

  it('calls at the same time run one after the other', async () => {
    await Promise.all([show('waits'), show('waits'), clear('waits'), show('waits', { ...QUESTION, eventId: 'e2' })]);
    expect([...calls].sort()).toEqual(['post 0 the waits', 'post 0 the waits', 'remove 1.5']);
  });

  it('says that the operator is needed each time it is, as the next line of the question', async () => {
    await show('waits');
    await clear('waits');
    ref = '2.5';
    await show('needsOperator');
    await show('needsOperator');
    await clear('waits');
    await show('waits');
    expect(await lines.shown(QUESTION)).toBe('needsOperator');
    await clear('needsOperator');
    ref = '3.5';
    await show('needsOperator');
    await clear('needsOperator');
    expect(calls).toEqual(['post 0 the waits', 'remove 1.5', 'post 1 the needsOperator', 'remove 2.5', 'post 2 the needsOperator', 'remove 3.5']);
  });

  it('nothing is deleted or posted for a question without a line', async () => {
    await clear('waits');
    await clear('needsOperator');
    expect(calls).toEqual([]);
  });

  it('a restart after the claim posts nothing', async () => {
    let posted = (): void => undefined;
    const claimed = new Promise<void>((resolve) => { posted = resolve; });
    // The process ends before the provider answers.
    void lines.show(QUESTION, 'waits', 'the waits', { ...how, post: () => { posted(); return new Promise(() => undefined); } });
    await claimed;
    open();
    await show('waits');
    await clear('waits');
    expect(calls).toEqual([]);
  });

  it('a line that nobody can delete stays as it is', async () => {
    ref = null;
    await show('waits');
    await clear('waits');
    const { remove: _remove, ...without } = how;
    ref = '1.5';
    const other = { ...QUESTION, eventId: 'e2' };
    await lines.show(other, 'waits', 'the waits', without);
    await lines.clear(other, 'waits', without);
    await lines.show(other, 'waits', 'the waits', without);
    expect(calls).toEqual(['post 0 the waits', 'post 0 the waits']);
  });

  it.each([['refused', REFUSED], ['failed for now', LATER]])('a delete that %s is not made again, posts nothing and throws nothing', async (_why, failure) => {
    const said = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await show('waits');
    failures = [failure];
    await clear('waits');
    open();
    await clear('waits');
    await show('waits');
    expect(calls).toEqual(['post 0 the waits', 'remove 1.5']);
    expect(said.mock.calls).toEqual([['[chat-status] line_not_removed']]);
  });

  it('a restart in the middle of a delete does not try it again', async () => {
    await show('waits');
    let asked = (): void => undefined;
    const removing = new Promise<void>((resolve) => { asked = resolve; });
    void lines.clear(QUESTION, 'waits', { ...how, remove: () => { asked(); return new Promise(() => undefined); } });
    await removing;
    open();
    await clear('waits');
    expect(calls).toEqual(['post 0 the waits']);
  });

  it('a failed post is tried again as the same line, and a refused one is not', async () => {
    failures = [LATER];
    await expect(show('waits')).rejects.toBe(LATER);
    await show('waits');
    await clear('waits');
    failures = [LATER];
    await expect(show('needsOperator')).rejects.toBe(LATER);
    await show('waits');
    await show('needsOperator');
    expect(calls).toEqual(['post 0 the waits', 'post 0 the waits', 'remove 1.5', 'post 1 the needsOperator', 'post 1 the needsOperator']);

    calls = [];
    const other = { ...QUESTION, eventId: 'e2' };
    failures = [REFUSED];
    await expect(show('waits', other)).rejects.toBe(REFUSED);
    await show('waits', other);
    await clear('waits', other);
    expect(calls).toEqual(['post 0 the waits']);
  });

  it('a countdown changes nothing at the gate, and what goes on deletes the line', async () => {
    for (const status of ['countsDown', 'approved', 'waits', 'countsDown', 'waits', 'approved', 'countsDown'] as const) {
      await showGateStatus(lines, QUESTION, status, `the ${status}`, how);
    }
    expect(calls).toEqual(['post 0 the waits', 'remove 1.5']);
  });
});

describe('the line of an answer that waits (PAN-8484)', () => {
  it('follows the line of its question, and goes with the answer', async () => {
    await showGateStatus(lines, QUESTION, 'waits', 'waits', how);
    await showGateStatus(lines, QUESTION, 'approved', '', how);
    await showGateStatus(lines, QUESTION, 'answerWaits', 'the answer waits', how);
    await showGateStatus(lines, QUESTION, 'answerWaits', 'the answer waits', how);
    expect(await lines.shown(QUESTION)).toBe('answerWaits');
    open();
    await showGateStatus(lines, QUESTION, 'approved', '', how);
    await showGateStatus(lines, QUESTION, 'answerOver', '', how);
    await showGateStatus(lines, QUESTION, 'answerOver', '', how);
    expect(await lines.shown(QUESTION)).toBeNull();
    expect(calls).toEqual(['post 0 waits', 'remove 1.5', 'post 1 the answer waits', 'remove 1.5']);
  });

  it('the end of an answer leaves the line of another status', async () => {
    await show('needsOperator');
    await showGateStatus(lines, QUESTION, 'answerOver', '', how);
    expect(calls).toEqual(['post 0 the needsOperator']);
  });
});

describe('a line of an older version (PAN-8484)', () => {
  it.each(['countsDown', 'approved', 'stillWorking'])('"%s" is read, and the same question gets no second line', async (status) => {
    await keep({ 'slack|T1|e1': { status, ref: '1.5', at: clock } });
    for (const now of ['waits', 'countsDown'] as const) await showGateStatus(lines, QUESTION, now, `the ${now}`, how);
    expect(calls).toEqual([]);
  });

  it.each(['countsDown', 'approved'])('"%s" is deleted when the message goes on', async (status) => {
    await keep({ 'slack|T1|e1': { status, ref: '1.5', at: clock } });
    await showGateStatus(lines, QUESTION, 'approved', 'the approved', how);
    expect(calls).toEqual(['remove 1.5']);
  });

  it('"stillWorking" stays, and a person who has to act is still told', async () => {
    await keep({ 'slack|T1|e1': { status: 'stillWorking', ref: '1.5', at: clock } });
    await clear('waits');
    await clear('needsOperator');
    await show('needsOperator');
    expect(calls).toEqual(['post 1 the needsOperator']);
  });
});

describe('the file', () => {
  const kept = async (): Promise<Record<string, unknown>> => (JSON.parse(await readFile(path, 'utf8')) as { lines: Record<string, unknown> }).lines;

  it('is readable by its owner only, and holds no text', async () => {
    await show('waits');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'integrations'))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(dir, 'integrations'))).toEqual(['chat-status-lines.json']);
    expect(await kept()).toEqual({ 'slack|T1|e1': { status: 'waits', ref: '1.5', at: clock } });
    await clear('waits');
    expect(await kept()).toEqual({ 'slack|T1|e1': { status: 'waits', ref: '1.5', at: clock, over: true } });
    await show('needsOperator');
    expect(await kept()).toEqual({ 'slack|T1|e1': { status: 'needsOperator', ref: '1.5', at: clock, nth: 1 } });
  });

  it('drops old records', async () => {
    await show('waits');
    clock += STATUS_LINE_KEEP_MS;
    await show('waits', { ...QUESTION, eventId: 'e2' });
    expect(Object.keys(await kept())).toEqual(['slack|T1|e1', 'slack|T1|e2']);
    clock += 1;
    await show('waits', { ...QUESTION, eventId: 'e3' });
    expect(Object.keys(await kept())).toEqual(['slack|T1|e2', 'slack|T1|e3']);
  });

  it('drops entries that are wrong, and moves a file aside that it cannot parse', async () => {
    await show('waits');
    const file = { v: 1, lines: { ...(await kept()), 'slack|T1|e2': { status: 'toString', ref: null, at: 1 }, 'slack|T1|e3': { status: 'waits', at: 1 }, 'slack|T1|e4': { status: 'waits', ref: null, at: 1, over: 'yes' } } };
    await writeFile(path, JSON.stringify(file));
    open();
    expect(await Promise.all(['e1', 'e2', 'e3', 'e4'].map((eventId) => lines.shown({ ...QUESTION, eventId })))).toEqual(['waits', null, null, null]);

    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await writeFile(path, '{ not json');
    expect(await open().shown(QUESTION)).toBeNull();
    expect(warned).toHaveBeenCalledOnce();
    expect((await readdir(join(dir, 'integrations'))).some((name) => name.startsWith('chat-status-lines.json.corrupt-'))).toBe(true);
  });
});

describe('the post of each provider', () => {
  it('Slack: the line of the thread, by its time', async () => {
    const api = { postLine: vi.fn(async () => '1.5'), deleteLine: vi.fn(async () => undefined) };
    const slack = slackStatusPost(api, { installationId: 'T1', channel: 'C1', threadTs: '1.1' });
    await lines.show(QUESTION, 'waits', 'a', slack);
    await lines.clear(QUESTION, 'waits', slack);
    expect(api.postLine.mock.calls).toEqual([['T1', { channel: 'C1', threadTs: '1.1', text: 'a' }]]);
    expect(api.deleteLine.mock.calls).toEqual([['T1', { channel: 'C1', ts: '1.5' }]]);
    expect([new SlackApiError('rate_limited', ''), new SlackApiError('unavailable', ''), new SlackApiError('not_found', ''), new SlackApiError('refused', '')].map(slack.mayRetry)).toEqual([true, true, false, false]);
  });

  it('Google Chat: the text with the same key, and another key for the next line', async () => {
    const api = { post: vi.fn(async () => undefined), deleteText: vi.fn(async () => undefined) };
    const google = googleChatStatusPost(api, { installationId: '42', space: 'AAAA', thread: 't1', eventId: 'e1' }, { patienceMs: 5 });
    const question: ChatQuestion = { provider: 'google-chat', installationId: '42', eventId: 'e1' };
    for (const status of ['waits', 'needsOperator'] as const) {
      await lines.show(question, status, status, google);
      await lines.clear(question, status, google);
    }
    const posted = (key: string, markdown: string) => ['42', { space: 'AAAA', thread: 't1', viewer: null }, { key, what: 'status', markdown }, { patienceMs: 5 }];
    expect(api.post.mock.calls).toEqual([posted('status|e1', 'waits'), posted('status|e1|1', 'needsOperator')]);
    expect(api.deleteText.mock.calls).toEqual([['42', 'AAAA', { key: 'status|e1', what: 'status' }], ['42', 'AAAA', { key: 'status|e1|1', what: 'status' }]]);
    expect((['try_later', 'offline', 'unknown_message'] as const).map((reason) => google.mayRetry(new GoogleChatPostError(reason)))).toEqual([true, true, false]);
  });

  it('Google Chat: the line of an older version, whose record does not have its key', async () => {
    const api = { post: vi.fn(async () => undefined), deleteText: vi.fn(async () => undefined) };
    await keep({ 'google-chat|42|e1': { status: 'countsDown', ref: 'status', at: clock } });
    await lines.clear({ provider: 'google-chat', installationId: '42', eventId: 'e1' }, 'waits', googleChatStatusPost(api, { installationId: '42', space: 'AAAA', thread: 't1', eventId: 'e1' }));
    expect(api.deleteText.mock.calls).toEqual([['42', 'AAAA', { key: 'status|e1', what: 'status' }]]);
  });
});
