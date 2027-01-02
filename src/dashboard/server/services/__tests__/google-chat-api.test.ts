/**
 * PAN-7718 WI-3: the frames a post becomes, their ids, the pauses between them and what each failure
 * means. The directory is a fake, and every delay runs on fake timers.
 */
import { createHash } from 'node:crypto';

import { CHAT_FILE_LIMITS, type DirectoryToMachineFrame, INTEGRATION_CHAT_LIMITS, type IntegrationChatResult, type MachineToDirectoryFrame } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatCallOf } from '../../../../../services/connect/src/integrations/google-chat-call.ts';
import { createGoogleChatApi, FILE_PIECE_TIMEOUT_MS, GoogleChatPostError, isGoogleChatOffline, isGoogleChatTransient, type GoogleChatApi } from '../google-chat-api.js';
import { PART_MAX_BYTES, safeGoogleChatText } from '../google-chat-text.js';
import { googleChatReactionPort, REACTIONS_REST_MS } from '../google-chat-relay.js';
import type { IntegrationDirectoryPort } from '../integration-requests.js';
import { LINE_BREAK_ANSWERS } from './fixtures/line-break-answers.js';

type ChatFrame = Extract<MachineToDirectoryFrame, { type: 'integration-chat' }>;
type PostCall = Extract<ChatFrame['call'], { op: 'post' }>;
type Answer = IntegrationChatResult | { readonly code: 'upstream_unavailable' | 'not_target_machine' } | 'silent';

const POSTED: Answer = { ok: true, answer: { op: 'post', thread: 't1' } };
const refused = (error: Extract<IntegrationChatResult, { ok: false }>['error'], retryAfterSeconds: number | null = null): Answer => ({ ok: false, error, retryAfterSeconds });
const TO = { space: 'AAAA', thread: 't1', viewer: null };
const KEY = '42|4-AAAA-t1';

let online: boolean;
let sent: Array<{ readonly at: number; readonly frame: ChatFrame }>;
/** What the Worker answers, one per frame; `POSTED` when the list is empty. */
let answers: Answer[];
let api: GoogleChatApi;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  online = true;
  sent = [];
  answers = [];
  const handlers = new Map<string, Set<(frame: never) => void>>();
  const emit = (frame: DirectoryToMachineFrame): void => {
    for (const handler of [...(handlers.get(frame.type) ?? [])]) handler(frame as never);
  };
  const directory: IntegrationDirectoryPort = {
    isOnline: () => online,
    send(frame) {
      sent.push({ at: Date.now(), frame: frame as ChatFrame });
      const { requestId } = frame as ChatFrame;
      const answer = answers.shift() ?? POSTED;
      if (answer === 'silent') return true;
      queueMicrotask(() =>
        emit('code' in answer ? { type: 'error', code: answer.code, message: 'no', requestId } : { type: 'integration-chat-result', requestId, ...answer }),
      );
      return true;
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set.add(handler as (frame: never) => void));
      return () => set.delete(handler as (frame: never) => void);
    },
  };
  api = createGoogleChatApi({ directory });
});
afterEach(() => {
  vi.useRealTimers();
});

const calls = (): PostCall[] => sent.map(({ frame }) => frame.call as PostCall);
const ids = (): string[] => calls().map((call) => call.postId);
const textOf = (call: PostCall): string => (call.message.kind === 'text' ? call.message.text : call.message.card.text);
const post = (what: string, markdown = 'hello', key = KEY, patienceMs = 0): Promise<void> => api.post('42', TO, { key, what, markdown }, { patienceMs });
/** Runs the timers until the post settles, and gives its error or null. */
async function settle(work: Promise<unknown>): Promise<unknown> {
  const outcome = work.then(() => null, (error: unknown) => error);
  await vi.runAllTimersAsync();
  return outcome;
}

describe('a post', () => {
  it('is one frame with the connection, the place and the message', async () => {
    const card = { title: 'Which project?', text: 'Click one.', buttons: [{ label: 'Web', value: 'project:c1:web' }], input: null };
    await settle(api.post('42', { space: 'AAAA', thread: null, viewer: '7' }, { key: KEY, what: 'w', card }));
    expect(sent[0]!.frame).toMatchObject({
      type: 'integration-chat', provider: 'google-chat', workspaceId: '42',
      call: { op: 'post', space: 'AAAA', thread: null, viewer: '7', message: { kind: 'card', card } },
    });
  });

  it('a repeated post carries the same postId, and two posts differ', async () => {
    await settle(post('turn:1'));
    await settle(post('turn:1', 'another text'));
    await settle(post('turn:2'));
    await settle(post('turn:1', 'hello', '42|4-AAAA-t2'));
    const [first, again, other, elsewhere] = ids();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(again).toBe(first);
    expect(new Set([first, other, elsewhere]).size).toBe(3);
  });

  it('sends three parts in order, 1,100 ms apart, and stops at the first failure', async () => {
    const answer = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(3_500)).join('\n\n');
    expect(await settle(post('turn:1', answer))).toBeNull();
    expect(sent.map(({ at }) => at)).toEqual([0, 1_100, 2_200]);
    expect(calls().map((call) => textOf(call)[0])).toEqual(['0', '1', '2']);
    const [first] = ids();
    expect(ids()).toEqual([first, `${first}-2`, `${first}-3`]);

    sent = [];
    answers = [POSTED, refused('refused')];
    expect(await settle(post('turn:1', answer))).toMatchObject({ reason: 'refused' });
    expect(ids()).toEqual([first, `${first}-2`]);
  });

  it('cuts an answer of 10,000 characters with a code block, and shows neither its secret nor a mention', async () => {
    const token = ['xoxb', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');
    const code = 'npm run test -- --watch=false\n'.repeat(320);
    const answer = `<users/all> [log](https://a.test/x) ${token}\n\n\`\`\`sh\n${code}\`\`\`\n\nDone.`.padEnd(10_000, '.');
    expect(await settle(post('turn:1', safeGoogleChatText(answer)))).toBeNull();
    const texts = calls().map(textOf);
    expect(texts).toHaveLength(3);
    for (const text of texts) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PART_MAX_BYTES);
      expect(text.match(/^```/gm)).toHaveLength(2);
      expect(text).not.toContain(token);
      expect(text).not.toContain('<users/');
    }
    expect(texts[0]).toContain('[log](https://a.test/x)');
    expect(texts[1]!.startsWith('```sh\n')).toBe(true);
  });
});

describe('the line breaks of an answer (PAN-8221)', () => {
  it.each(LINE_BREAK_ANSWERS)('reach the frame for $name', async ({ answer, posted }) => {
    expect(await settle(post('turn:1', answer))).toBeNull();
    expect(calls().map(textOf)).toEqual([posted]);
  });

  it('count in the bytes of a part', async () => {
    expect(await settle(post('turn:1', Array.from({ length: 1_500 }, () => 'ab').join('\n')))).toBeNull();
    const texts = calls().map(textOf);
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PART_MAX_BYTES);
    expect(texts[0]).toContain('ab  \nab');
  });
});

describe('a card', () => {
  const card = { title: 'PAN-1 has a question', text: 'Which one?', buttons: [{ label: 'A', value: 'ask:1:0:0' }], input: null };
  const named = { key: 'ask:1', what: 'card', card };
  const UPDATED: Answer = { ok: true, answer: { op: 'update' } };

  it('a card and its update carry the same postId', async () => {
    answers = [POSTED, UPDATED];
    await settle(api.postCard('42', { ...TO, viewer: '7' }, named));
    const closed = { ...card, buttons: [] };
    expect(await settle(api.updateCard('42', 'AAAA', { ...named, card: closed }))).toBeNull();
    const [first, second] = sent.map(({ frame }) => frame);
    expect(first).toMatchObject({ provider: 'google-chat', workspaceId: '42', call: { op: 'post', space: 'AAAA', thread: 't1', viewer: '7', message: { kind: 'card', card } } });
    const { postId } = first!.call as PostCall;
    expect(second!.call).toEqual({ op: 'update', postId, space: 'AAAA', message: { kind: 'card', card: closed } });
    // The id comes from the key and the name of the post alone, so a restart changes nothing.
    expect(postId).toBe(createHash('sha256').update('ask:1\ncard').digest('hex').slice(0, 32));
  });

  it('returns the thread of a card and the space of direct messages, or null', async () => {
    answers = [
      { ok: true, answer: { op: 'post', thread: 't9' } }, { ok: true, answer: { op: 'post', thread: null } },
      { ok: true, answer: { op: 'direct', space: 'DM7' } }, { ok: true, answer: { op: 'direct', space: null } },
    ];
    const results = Promise.all([api.postCard('42', TO, named), api.postCard('42', TO, named), api.direct('42', '7'), api.direct('42', '8')]);
    await settle(results);
    expect(await results).toEqual(['t9', null, 'DM7', null]);
    expect(sent[2]!.frame.call).toEqual({ op: 'direct', person: '7' });
  });

  it('waits for try_later with a card too', async () => {
    for (const call of [
      () => api.postCard('42', TO, named, { patienceMs: 30_000 }),
      () => api.updateCard('42', 'AAAA', named, { patienceMs: 30_000 }),
      () => api.direct('42', '7', { patienceMs: 30_000 }),
    ]) {
      sent = [];
      answers = [refused('try_later', 2), refused('refused')];
      const start = Date.now();
      expect(await settle(call())).toMatchObject({ reason: 'refused' });
      expect(sent.map(({ at }) => at - start)).toEqual([0, 2_000]);
    }
    answers = [refused('try_later', 2)];
    expect(await settle(api.postCard('42', TO, named))).toMatchObject({ reason: 'try_later' });
  });
});

describe('a text that is changed later (PAN-8249)', () => {
  it('carries the postId of its post, and is prepared as a post is', async () => {
    answers = [POSTED, { ok: true, answer: { op: 'update' } }];
    await settle(post('status', 'waits'));
    expect(await settle(api.updateText('42', 'AAAA', { key: KEY, what: 'status', markdown: 'first\nsecond' }))).toBeNull();
    await settle(post('other', 'first\nsecond'));
    const [first, second, third] = sent.map(({ frame }) => frame.call as PostCall);
    expect(second).toEqual({ op: 'update', postId: first!.postId, space: 'AAAA', message: { kind: 'text', text: textOf(third!) } });
  });

  it('is one message, so only the first part of a long text', async () => {
    answers = [{ ok: true, answer: { op: 'update' } }];
    await settle(api.updateText('42', 'AAAA', { key: KEY, what: 'status', markdown: 'word '.repeat(PART_MAX_BYTES / 3) }));
    expect(sent).toHaveLength(1);
  });

  it('waits for try_later within its patience', async () => {
    answers = [refused('try_later', 2), refused('unknown_message')];
    const work = api.updateText('42', 'AAAA', { key: KEY, what: 'status', markdown: 'b' }, { patienceMs: 30_000 });
    expect(await settle(work)).toMatchObject({ reason: 'unknown_message' });
    expect(sent.map(({ at }) => at)).toEqual([0, 2_000]);
  });
});

describe('a post that fails', () => {
  it('waits for try_later within its patience and gives up after it', async () => {
    answers = [refused('try_later', 2), refused('try_later', 5)];
    expect(await settle(post('w', 'hello', KEY, 30_000))).toBeNull();
    expect(sent.map(({ at }) => at)).toEqual([0, 2_000, 7_000]);
    expect(new Set(ids()).size).toBe(1);

    sent = [];
    const start = Date.now();
    answers = [refused('try_later', 20), refused('try_later', 20)];
    expect(await settle(post('w', 'hello', KEY, 30_000))).toMatchObject({ reason: 'try_later', retryAfterSeconds: 20 });
    expect(sent.map(({ at }) => at - start)).toEqual([0, 20_000]);
  });

  it('gives up at once without patience', async () => {
    answers = [refused('try_later', 2)];
    const error = await settle(post('w'));
    expect(error).toBeInstanceOf(GoogleChatPostError);
    expect(isGoogleChatTransient(error)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it.each<[string, Answer, 'transient' | 'final']>([
    ['try_later', refused('try_later', 1), 'transient'],
    ['timeout', 'silent', 'transient'],
    ['upstream_unavailable', { code: 'upstream_unavailable' }, 'transient'],
    ['not_target_machine', { code: 'not_target_machine' }, 'final'],
    ['unknown_space', refused('unknown_space'), 'final'],
    ['not_allowed', refused('not_allowed'), 'final'],
    ['refused', refused('refused'), 'final'],
  ])('maps each error to transient, offline or final: %s', async (reason, answer, kind) => {
    answers = [answer];
    const error = await settle(post('w', 'a private text'));
    expect(error).toMatchObject({ reason });
    expect(isGoogleChatTransient(error)).toBe(kind === 'transient');
    expect(isGoogleChatOffline(error)).toBe(false);
    expect(String(error)).not.toContain('private');
  });

  it('is offline, and sends nothing, without a directory connection', async () => {
    online = false;
    expect(api.isOnline()).toBe(false);
    const error = await settle(post('w', 'hello', KEY, 30_000));
    expect(isGoogleChatOffline(error)).toBe(true);
    expect(isGoogleChatTransient(error)).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('a file', () => {
  const PIECE = CHAT_FILE_LIMITS.pieceBytes;
  const piece = (bytes: Buffer, size: number): Answer => ({ ok: true, answer: { op: 'file', size, data: bytes.toString('base64') } });
  const file = Buffer.alloc(PIECE * 2 + 7, 'abc');
  const pieces = (): Answer[] => [0, PIECE, PIECE * 2].map((offset) => piece(file.subarray(offset, offset + PIECE), file.length));

  it('is asked for piece by piece and put together again', async () => {
    answers = pieces();
    const loading = api.file('42', 'AAAA', 'ticket');
    await vi.runAllTimersAsync();
    expect((await loading)!.equals(file)).toBe(true);
    expect(sent.map(({ frame }) => frame.call)).toEqual([0, PIECE, PIECE * 2].map((offset) => ({ op: 'file', space: 'AAAA', ticket: 'ticket', offset })));
  });

  it('that is too large is not loaded', async () => {
    answers = [piece(Buffer.alloc(0), CHAT_FILE_LIMITS.fileBytes + 1)];
    const loading = api.file('42', 'AAAA', 'ticket');
    await vi.runAllTimersAsync();
    expect([await loading, sent.length]).toEqual([null, 1]);
  });

  it('is refused when a piece says another size or has another length', async () => {
    const [first, , last] = pieces();
    answers = [first!, piece(file.subarray(PIECE, PIECE * 2), file.length + 1), last!];
    expect(await settle(api.file('42', 'AAAA', 'ticket'))).toMatchObject({ reason: 'unknown' });
    answers = [piece(file.subarray(0, 10), file.length)];
    expect(await settle(api.file('42', 'AAAA', 'ticket'))).toMatchObject({ reason: 'unknown' });
  });

  it('passes on when to try again, and gives one piece 30 seconds', async () => {
    answers = [refused('try_later', 4)];
    expect(await settle(api.file('42', 'AAAA', 'ticket'))).toMatchObject({ reason: 'try_later', retryAfterSeconds: 4 });
    answers = ['silent'];
    const before = Date.now();
    expect(await settle(api.file('42', 'AAAA', 'ticket'))).toMatchObject({ reason: 'timeout' });
    expect(Date.now()).toBe(before + FILE_PIECE_TIMEOUT_MS);
  });
});

describe('a file of an answer as a download link (PAN-8250, PAN-8329)', () => {
  const PIECE = INTEGRATION_CHAT_LIMITS.uploadPieceBytes;
  const bytes = Buffer.alloc(PIECE * 2 + 7, 'abc');
  const FILE = { key: KEY, what: 'm1:file:1', name: 'shot.png', bytes };
  const uploaded = (ticket: string, done = false): Answer => ({ ok: true, answer: { op: 'upload', ticket, done } });
  const taken = (): Answer[] => [uploaded('t.1'), uploaded('t.2'), uploaded('t.3', true)];
  const postFile = (signal = new AbortController().signal, file = FILE): Promise<void> => api.postFile('42', TO, file, { signal });
  const frames = () => sent.map(({ frame }) => frame.call);

  // The check of the interface "upload ticket": the Worker's own decoder reads the frames.
  it('goes in three pieces and one post, which the Worker accepts as they are', async () => {
    answers = taken();
    expect(await settle(postFile())).toBeNull();
    const calls = frames();
    expect(calls.map((call) => chatCallOf(JSON.parse(JSON.stringify(call))))).toEqual(calls);
    expect(calls.map((call) => (call.op === 'upload' ? [call.offset, call.size, call.ticket, call.name, call.space] : call.op))).toEqual([
      [0, bytes.length, null, 'shot.png', 'AAAA'], [PIECE, bytes.length, 't.1', 'shot.png', 'AAAA'], [PIECE * 2, bytes.length, 't.2', 'shot.png', 'AAAA'], 'post',
    ]);
    expect(Buffer.concat(calls.flatMap((call) => (call.op === 'upload' ? [Buffer.from(call.data, 'base64')] : []))).equals(bytes)).toBe(true);
    expect(calls[3]).toEqual({ op: 'post', postId: expect.stringMatching(/^[0-9a-f]{32}$/) as string, ...TO, message: { kind: 'file', ticket: 't.3' } });
    expect(chatCallOf({ ...calls[0], data: bytes.subarray(0, PIECE - 3).toString('base64') })).toBeNull();
  });

  it.each([1, PIECE, PIECE + 1])('of %i bytes has the right number of pieces', async (size) => {
    const count = Math.ceil(size / PIECE);
    answers = Array.from({ length: count }, (_, index) => uploaded(`t.${index}`, index === count - 1));
    expect(await settle(postFile(undefined, { ...FILE, bytes: bytes.subarray(0, size) }))).toBeNull();
    expect(frames().map((call) => (chatCallOf(call) === null ? 'refused' : call.op))).toEqual([...Array.from({ length: count }, () => 'upload'), 'post']);
  });

  it('is posted with the same id again when the answer to its post was lost', async () => {
    answers = [...taken(), 'silent'];
    expect(await settle(postFile())).toMatchObject({ reason: 'timeout' });
    answers = taken();
    expect(await settle(postFile())).toBeNull();
    const posts = frames().flatMap((call) => (call.op === 'post' ? [call.postId] : []));
    expect(posts).toHaveLength(2);
    expect(new Set(posts).size).toBe(1);
  });

  it('waits when it is told to, longer than a text may, and goes on with the same piece', async () => {
    answers = [refused('try_later', 25), refused('try_later', 25), ...taken().slice(0, 1), refused('try_later', 2), ...taken().slice(1), refused('try_later', 3)];
    expect(await settle(postFile())).toBeNull();
    expect(sent.map(({ at, frame: { call } }) => [at, call.op === 'upload' ? call.offset : call.op])).toEqual([
      [0, 0], [25_000, 0], [50_000, 0], [50_000, PIECE], [52_000, PIECE], [52_000, PIECE * 2], [52_000, 'post'], [55_000, 'post'],
    ]);
  });

  it.each<[string, Answer[]]>([['it waits', [refused('try_later', 600)]], ['a piece has no answer', [uploaded('t.1'), 'silent']]])('stops at the signal while %s, and sends nothing after it', async (_when, given) => {
    answers = given;
    const stop = new AbortController();
    const outcome = postFile(stop.signal).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    const before = sent.length;
    stop.abort(new Error('too long'));
    expect(await outcome).toMatchObject({ message: 'too long' });
    await vi.runAllTimersAsync();
    expect(sent).toHaveLength(before);
  });

  it('says when nobody answers its first piece, which an old Worker does, and gives it 30 seconds', async () => {
    answers = ['silent'];
    expect(await settle(postFile())).toMatchObject({ reason: 'upload_unanswered' });
    expect([Date.now(), sent.length]).toEqual([FILE_PIECE_TIMEOUT_MS, 1]);
    answers = [uploaded('t.1'), 'silent'];
    expect(await settle(postFile())).toMatchObject({ reason: 'timeout' });
  });

  it.each<[string, Answer[], string]>([
    ['the first piece is refused', [refused('files_refused')], 'files_refused'],
    ['100 files are online', [refused('too_many_files')], 'too_many_files'],
    ['its post is refused', [...taken(), refused('unknown_message')], 'unknown_message'],
    ['the Worker ends the upload too early', [uploaded('t.1', true)], 'unknown'],
    ['the Worker does not end the upload', [uploaded('t.1'), uploaded('t.2'), uploaded('t.3')], 'unknown'],
  ])('is not there when %s', async (_when, given, reason) => {
    answers = [...given];
    expect(await settle(postFile())).toMatchObject({ reason });
    expect(sent).toHaveLength(given.length);
  });
});

describe('a text file of an answer (PAN-8250)', () => {
  const PATCH = Buffer.from('--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n \n-old  \n+\tnew\n ```\n');
  const FILE = { key: KEY, what: 'm1:file:1', name: 'fix.patch', bytes: PATCH };
  const postFile = (signal = new AbortController().signal): Promise<void> => api.postFile('42', TO, FILE, { signal });

  it('is one message with the content as it is, and nothing is uploaded', async () => {
    expect(await settle(postFile())).toBeNull();
    expect(calls()).toEqual([{ op: 'post', postId: expect.stringMatching(/^[0-9a-f]{32}$/) as string, ...TO, message: { kind: 'text', text: `\`fix.patch\`\n\`\`\`\`\n${String(PATCH)}\`\`\`\`` } }]);
  });

  it('longer than a part of an answer is still one message', async () => {
    const bytes = Buffer.from('+const total = 1;\n'.repeat(1_200));
    expect(bytes.length).toBeGreaterThan(5 * PART_MAX_BYTES);
    expect(await settle(api.postFile('42', TO, { ...FILE, bytes }, { signal: new AbortController().signal }))).toBeNull();
    expect(calls().map(textOf)).toEqual([`\`fix.patch\`\n\`\`\`\n${String(bytes)}\`\`\``]);
  });

  it('is posted with the same id again when its answer was lost, and waits when it is told to', async () => {
    answers = ['silent'];
    expect(await settle(postFile())).toMatchObject({ reason: 'timeout' });
    answers = [refused('try_later', 40)];
    expect(await settle(postFile())).toBeNull();
    expect(ids()).toHaveLength(3);
    expect(new Set(ids()).size).toBe(1);
  });

  it('is not posted after the signal', async () => {
    answers = [refused('try_later', 60)];
    const stop = new AbortController();
    const outcome = postFile(stop.signal).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    stop.abort(new Error('too long'));
    expect(await outcome).toMatchObject({ message: 'too long' });
    await vi.runAllTimersAsync();
    expect(sent).toHaveLength(1);
  });
});

describe('a reaction (PAN-8485)', () => {
  const MESSAGE = { provider: 'google-chat', installationId: '42', eventId: 'msg:AAAA:x.y' };
  const DONE: Answer = { ok: true, answer: { op: 'react' } };

  it('is one frame that the Worker reads', async () => {
    answers = [DONE, DONE];
    const port = googleChatReactionPort(api);
    expect(await settle(port.react(MESSAGE, 'seen'))).toBeNull();
    expect(await settle(port.react(MESSAGE, 'started'))).toBeNull();
    const calls = sent.map(({ frame }) => frame.call);
    expect(calls).toEqual([{ op: 'react', space: 'AAAA', message: 'x.y', mark: 'seen' }, { op: 'react', space: 'AAAA', message: 'x.y', mark: 'started' }]);
    expect(calls.map(chatCallOf)).toEqual(calls);
  });

  it.each<[string, Answer]>([['an older Worker is silent', 'silent'], ['Google refuses it', refused('refused')]])('rests for 24 hours when %s, and posts still go out', async (_why, answer) => {
    answers = [answer, POSTED, DONE];
    const port = googleChatReactionPort(api);
    expect(await settle(port.react(MESSAGE, 'seen'))).toBeInstanceOf(GoogleChatPostError);
    expect(await settle(port.react(MESSAGE, 'started'))).toBeNull();
    expect(sent).toHaveLength(1);
    expect(await settle(post('w'))).toBeNull();
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(REACTIONS_REST_MS);
    expect(await settle(port.react(MESSAGE, 'started'))).toBeNull();
    expect(sent).toHaveLength(3);
  });

  it.each(['not_allowed', 'unknown_space', 'try_later'] as const)('does not rest after %s', async (error) => {
    answers = [refused(error), DONE];
    const port = googleChatReactionPort(api);
    expect(await settle(port.react(MESSAGE, 'seen'))).toBeInstanceOf(GoogleChatPostError);
    expect(await settle(port.react(MESSAGE, 'started'))).toBeNull();
    expect(sent).toHaveLength(2);
  });
});
