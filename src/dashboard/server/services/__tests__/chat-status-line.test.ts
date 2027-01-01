/**
 * PAN-8249: one status line for a question. The store is a real file, and a restart is a new store over it. The two
 * providers' own posts run over fakes of their API clients.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatStatusLines, STATUS_LINE_KEEP_MS, type ChatQuestion, type ChatStatus, type ChatStatusPost } from '../chat-status-line.js';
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
  async post(text) {
    answered(`post ${text}`);
    return ref;
  },
  change: async (at, text) => answered(`change ${at} ${text}`),
  mayRetry: (error) => error === LATER,
};
const open = (): ChatStatusLines => (lines = new ChatStatusLines({ path: () => path, now: () => clock }));
const show = (status: ChatStatus, question = QUESTION): Promise<void> => lines.show(question, status, `the ${status}`, how);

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
  it('is one post, then changes', async () => {
    expect(await lines.shown(QUESTION)).toBeNull();
    for (const status of ['waits', 'waits', 'approved', 'stillWorking', 'needsOperator', 'stillWorking'] as const) {
      await show(status);
      expect(await lines.shown(QUESTION)).toBe(status);
    }
    expect(calls).toEqual(['post the waits', 'change 1.5 the approved', 'change 1.5 the stillWorking', 'change 1.5 the needsOperator', 'change 1.5 the stillWorking']);
  });

  it('goes on after a restart', async () => {
    await show('waits');
    open();
    await show('waits');
    await show('approved');
    expect(calls).toEqual(['post the waits', 'change 1.5 the approved']);
  });

  it('calls at the same time run one after the other', async () => {
    await Promise.all([show('waits'), show('waits'), show('approved'), show('waits', { ...QUESTION, eventId: 'e2' })]);
    expect([...calls].sort()).toEqual(['change 1.5 the approved', 'post the waits', 'post the waits']);
  });

  it('a late approved does not replace still working', async () => {
    await show('stillWorking');
    await show('approved');
    await show('waits');
    expect(calls).toEqual(['post the stillWorking']);
    expect(await lines.shown(QUESTION)).toBe('stillWorking');
  });

  it('a countdown starts, starts again with another time, and is stopped, all in one line (PAN-8246)', async () => {
    const say = (status: ChatStatus, text: string): Promise<void> => lines.show(QUESTION, status, text, how);
    await say('waits', 'waits');
    await say('countsDown', 'in 30 seconds');
    await say('countsDown', 'in 60 seconds');
    await say('waits', 'waits now');
    await say('waits', 'waits');
    await say('countsDown', 'in 30 seconds');
    await say('approved', 'went on');
    await say('countsDown', 'in 30 seconds');
    expect(calls).toEqual(['post waits', 'change 1.5 in 30 seconds', 'change 1.5 in 60 seconds', 'change 1.5 waits now', 'change 1.5 in 30 seconds', 'change 1.5 went on']);
  });

  it('a restart after the claim posts nothing', async () => {
    let posted = (): void => undefined;
    const claimed = new Promise<void>((resolve) => { posted = resolve; });
    // The process ends before the provider answers.
    void lines.show(QUESTION, 'waits', 'the waits', { ...how, post: () => { posted(); return new Promise(() => undefined); } });
    await claimed;
    open();
    await show('waits');
    await show('approved');
    expect(calls).toEqual([]);
  });

  it('a line without a way to change it stays as it is', async () => {
    ref = null;
    await show('waits');
    await show('approved');
    expect(calls).toEqual(['post the waits']);
  });

  it('a refused change posts nothing new, and the question gets no further status', async () => {
    await show('waits');
    failures = [REFUSED];
    await show('approved');
    await show('stillWorking');
    open();
    await show('needsOperator');
    expect(calls).toEqual(['post the waits', 'change 1.5 the approved']);
  });

  it('a change that failed for now is tried again', async () => {
    await show('waits');
    failures = [LATER];
    await expect(show('approved')).rejects.toBe(LATER);
    expect(await lines.shown(QUESTION)).toBe('waits');
    await show('approved');
    expect(calls).toEqual(['post the waits', 'change 1.5 the approved', 'change 1.5 the approved']);
  });

  it('a failed first post is tried again, and a refused one is not', async () => {
    failures = [LATER];
    await expect(show('waits')).rejects.toBe(LATER);
    await show('waits');
    expect(calls).toEqual(['post the waits', 'post the waits']);

    const other = { ...QUESTION, eventId: 'e2' };
    failures = [REFUSED];
    await expect(show('waits', other)).rejects.toBe(REFUSED);
    await show('waits', other);
    await show('approved', other);
    expect(calls).toHaveLength(3);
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
    const file = { v: 1, lines: { ...(await kept()), 'slack|T1|e2': { status: 'toString', ref: null, at: 1 }, 'slack|T1|e3': { status: 'waits', at: 1 } } };
    await writeFile(path, JSON.stringify(file));
    open();
    expect(await Promise.all(['e1', 'e2', 'e3'].map((eventId) => lines.shown({ ...QUESTION, eventId })))).toEqual(['waits', null, null]);

    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await writeFile(path, '{ not json');
    expect(await open().shown(QUESTION)).toBeNull();
    expect(warned).toHaveBeenCalledOnce();
    expect((await readdir(join(dir, 'integrations'))).some((name) => name.startsWith('chat-status-lines.json.corrupt-'))).toBe(true);
  });
});

describe('the post of each provider', () => {
  it('Slack: the line of the thread, by its time', async () => {
    const api = { postLine: vi.fn(async () => '1.5'), updateLine: vi.fn(async () => undefined) };
    const slack = slackStatusPost(api, { installationId: 'T1', channel: 'C1', threadTs: '1.1' });
    await lines.show(QUESTION, 'waits', 'a', slack);
    await lines.show(QUESTION, 'approved', 'b', slack);
    expect(api.postLine.mock.calls).toEqual([['T1', { channel: 'C1', threadTs: '1.1', text: 'a' }]]);
    expect(api.updateLine.mock.calls).toEqual([['T1', { channel: 'C1', ts: '1.5' }, 'b']]);
    expect([new SlackApiError('rate_limited', ''), new SlackApiError('unavailable', ''), new SlackApiError('not_found', ''), new SlackApiError('refused', '')].map(slack.mayRetry)).toEqual([true, true, false, false]);
  });

  it('Google Chat: the text with the same key', async () => {
    const api = { post: vi.fn(async () => undefined), updateText: vi.fn(async () => undefined) };
    const google = googleChatStatusPost(api, { installationId: '42', space: 'AAAA', thread: 't1', eventId: 'e1' }, { patienceMs: 5 });
    const question: ChatQuestion = { provider: 'google-chat', installationId: '42', eventId: 'e1' };
    await lines.show(question, 'waits', 'a', google);
    await lines.show(question, 'approved', 'b', google);
    const named = { key: 'status|e1', what: 'status' };
    expect(api.post.mock.calls).toEqual([['42', { space: 'AAAA', thread: 't1', viewer: null }, { ...named, markdown: 'a' }, { patienceMs: 5 }]]);
    expect(api.updateText.mock.calls).toEqual([['42', 'AAAA', { ...named, markdown: 'b' }, { patienceMs: 5 }]]);
    expect((['try_later', 'offline', 'unknown_message'] as const).map((reason) => google.mayRetry(new GoogleChatPostError(reason)))).toEqual([true, true, false]);
  });
});
