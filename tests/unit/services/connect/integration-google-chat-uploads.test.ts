/** PAN-8250 WI-1: a file from a machine to a Google Chat space, through the connection's object. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationChatCall } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { FILE_TEXT_MAX_BYTES, googleChatFileText } from '../../../../src/dashboard/server/services/google-chat-file-text.js';
import { ACCOUNT_A, ADA, chatServiceAccount, CY, ENV_1, googleChatApi, googleChatWorld, messageEvent, SPACE } from './google-chat-harness.ts';

type Json = Record<string, unknown>;
type Result = { status: number; body: Json };
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const OTHER = 'OTHER';
const PIECE = INTEGRATION_CHAT_LIMITS.uploadPieceBytes;
const NAME = 'payroll-fix.patch';
/** Made at run time, so that no key-shaped text is in the repository. */
const KEYS = `k1:${Buffer.alloc(32, 7).toString('base64')}`;

let serviceAccount = '';
beforeAll(async () => { serviceAccount = await chatServiceAccount(); });

let logs: string[] = [];
let google: ReturnType<typeof googleChatApi>;
beforeEach(() => {
  logs = [];
  google = googleChatApi();
  vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(google.unexpected).toEqual([]);
});

const fileOf = (size: number): Buffer => Buffer.from(Array.from({ length: size }, (_, i) => (i * 7 + (i >> 8)) % 256));

/** Ada and Cy are connected; Ada in two spaces, Cy in one of them. */
async function connected(env: Json = {}) {
  const t = googleChatWorld({ fetch: google.fetch, env: { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount, INTEGRATION_TOKEN_KEYS: KEYS, ...env } });
  await t.connect(ADA, 'Ada Lovelace');
  await t.connect(CY, 'Cy');
  for (const [person, space] of [[ADA, SPACE], [ADA, OTHER], [CY, SPACE]] as const) {
    await t.post(`google-chat:${person}`, INSTALL_PATHS.event, { body: googleChatForwardBody(messageEvent(person, { space })) });
  }
  const chat = (call: IntegrationChatCall, { from = ADA, environmentId = ENV_1 } = {}): Promise<Result> =>
    t.post(`google-chat:${from}`, INSTALL_PATHS.chat, { environmentId, call }, ACCOUNT_A);
  const piece = (file: Buffer, offset: number, ticket: string | null, over: Partial<Extract<IntegrationChatCall, { op: 'upload' }>> = {}, options = {}) =>
    chat({ op: 'upload', space: SPACE, name: NAME, size: file.length, offset, ticket, data: file.subarray(offset, offset + PIECE).toString('base64'), ...over }, options);
  const postFile = (ticket: string, { space = SPACE, postId = 'f1', thread = null as string | null } = {}, options = {}) =>
    chat({ op: 'post', postId, space, thread, viewer: null, message: { kind: 'file', ticket } }, options);
  return { ...t, chat, piece, postFile };
}
const answerOf = ({ status, body }: Result): Json => {
  expect([status, body['ok']]).toEqual([200, true]);
  return body['answer'] as Json;
};
const no = (error: string, retryAfterSeconds: number | null = null) => ({ status: 200, body: { ok: false, error, retryAfterSeconds } });

// The other end of `google-chat-file-text.ts`: what it lets through, the Worker must neither change nor refuse.
describe('a text file as a message', () => {
  const around = Buffer.byteLength(JSON.stringify((googleChatFileText('a.patch', Buffer.from('\n')) as { text: string }).text));
  it.each([
    ['blank context lines, tabs, backticks and spaces at the end', '--- a/x\n+++ b/x\n@@ -1,4 +1,4 @@\n \n-old  \t\n+\t`new`   \n ```sh\n ```\n\n'],
    ['as long as allowed', `${'x'.repeat(FILE_TEXT_MAX_BYTES - around)}\n`],
    ['as long as allowed, of quotes and tabs', `${'"\t'.repeat((FILE_TEXT_MAX_BYTES - around) / 4 - 1)}\n`],
  ])('reaches Google unchanged: %s', async (_what, content) => {
    const t = await connected();
    const message = googleChatFileText('a.patch', Buffer.from(content)) as { text: string };
    answerOf(await t.chat({ op: 'post', postId: 'f1', space: SPACE, thread: 't_1', viewer: null, message: { kind: 'text', text: message.text } }));
    const [posted] = google.messages();
    expect(posted!.body).toEqual({ text: message.text, markupSyntax: 'MARKUP_SYNTAX_MARKDOWN', thread: { name: `spaces/${SPACE}/threads/t_1` } });
    expect(String(posted!.body['text'])).toContain(content);
    expect(logs.join()).not.toContain('a.patch');
  });
});

describe('the call `upload`', () => {
  it('sends 700 KiB in three pieces and posts one message with the file and no text (AC-1)', async () => {
    const t = await connected();
    const file = fileOf(700 * 1_024);
    let ticket: string | null = null;
    const done: unknown[] = [];
    for (let offset = 0; offset < file.length; offset += PIECE) {
      const answer = answerOf(await t.piece(file, offset, ticket));
      ticket = answer['ticket'] as string;
      done.push(answer['done']);
    }
    expect(done).toEqual([false, false, true]);
    expect(google.uploads).toHaveLength(1);
    expect(google.uploads[0]).toMatchObject({ space: SPACE, name: NAME, size: file.length });
    expect(google.uploads[0]!.bytes.equals(file)).toBe(true);
    expect(google.messages()).toEqual([]);

    expect(answerOf(await t.postFile(ticket!, { thread: 't_1' }))).toEqual({ op: 'post', thread: 't_1' });
    // The same post again shows nothing twice.
    await t.postFile(ticket!, { thread: 't_1' });
    expect(google.messages()).toEqual([{
      id: expect.stringMatching(/^client-[0-9a-f]{32}$/), space: SPACE,
      body: { attachment: [{ attachmentDataRef: { attachmentUploadToken: google.uploads[0]!.token } }], thread: { name: `spaces/${SPACE}/threads/t_1` } },
    }]);
  });

  it('refuses a ticket of another connection, space or purpose, without a request to Google (AC-2)', async () => {
    const t = await connected();
    const large = fileOf(PIECE + 5);
    const small = fileOf(5);
    const session = answerOf(await t.piece(large, 0, null))['ticket'] as string;
    const attachment = answerOf(await t.piece(small, 0, null))['ticket'] as string;
    const file = answerOf(await t.piece(large, PIECE, session))['ticket'] as string;
    google.requests.length = 0;

    expect(await t.piece(large, PIECE, session, { space: OTHER })).toEqual(no('unknown_message'));
    expect(await t.piece(large, PIECE, session, {}, { from: CY })).toEqual(no('unknown_message'));
    for (const wrong of [attachment, file, `${session.slice(0, -6)}AAAA==`, 'x']) expect(await t.piece(large, PIECE, wrong), wrong).toEqual(no('unknown_message'));
    // The size belongs to the upload.
    expect(await t.piece(fileOf(PIECE + 6), PIECE, session)).toEqual(no('refused'));

    expect(await t.postFile(attachment, { space: OTHER })).toEqual(no('unknown_message'));
    expect(await t.postFile(attachment, {}, { from: CY })).toEqual(no('unknown_message'));
    expect(await t.postFile(session)).toEqual(no('unknown_message'));
    expect(await t.chat({ op: 'file', space: SPACE, ticket: attachment, offset: 0 })).toEqual(no('unknown_message'));
    expect(google.requests).toEqual([]);
  });

  it('refuses another machine and an unknown space, without a request to Google', async () => {
    const t = await connected();
    expect(await t.piece(fileOf(5), 0, null, {}, { environmentId: ENV_2 })).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await t.piece(fileOf(5), 0, null, { space: 'UNKNOWN' })).toEqual(no('unknown_space'));
    expect(google.requests).toEqual([]);
  });

  it.each([400, 403, 404, 413])('answers files_refused for a %i of an upload and of a post, and keeps the space (AC-3)', async (status) => {
    const t = await connected();
    const refusal = () => Response.json({ error: { code: status, status: 'PERMISSION_DENIED' } }, { status });
    const large = fileOf(PIECE + 5);
    const session = answerOf(await t.piece(large, 0, null))['ticket'] as string;
    const attachment = answerOf(await t.piece(fileOf(5), 0, null))['ticket'] as string;
    google.intercept.answer = refusal;
    expect(await t.piece(large, 0, null)).toEqual(no('files_refused'));
    expect(await t.piece(large, PIECE, session)).toEqual(no('files_refused'));
    expect(await t.postFile(attachment)).toEqual(no('files_refused'));
    google.intercept.answer = () => new Response('no', { status });
    expect(await t.postFile(attachment)).toEqual(no('files_refused'));
    google.intercept.answer = null;
    expect(answerOf(await t.chat({ op: 'spaces' }))['spaces']).toHaveLength(2);
    expect(answerOf(await t.chat({ op: 'post', postId: 'p1', space: SPACE, thread: null, viewer: null, message: { kind: 'text', text: 'Done.' } }))['op']).toBe('post');
  });

  it('answers a fault in our own Google project like trouble at Google, for an upload and for a post', async () => {
    const t = await connected();
    const attachment = answerOf(await t.piece(fileOf(5), 0, null))['ticket'] as string;
    google.intercept.answer = () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }] } }, { status: 403 });
    for (const result of [await t.piece(fileOf(5), 0, null), await t.postFile(attachment)]) expect(result).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
  });

  it.each<[number, Result]>([
    [401, { status: 502, body: { error: 'upstream_unavailable' } }], [429, no('try_later', 2)], [500, { status: 502, body: { error: 'upstream_unavailable' } }],
  ])('answers a %i like the other calls', async (status, expected) => {
    const t = await connected();
    const attachment = answerOf(await t.piece(fileOf(5), 0, null))['ticket'] as string;
    google.intercept.answer = () => Response.json({ error: { code: status } }, { status });
    expect(await t.piece(fileOf(5), 0, null)).toEqual(expected);
    expect(await t.postFile(attachment)).toEqual(expected);
  });

  it('logs which step of a file Google refused, and how, and nothing else of its answer', async () => {
    const t = await connected();
    const large = fileOf(PIECE + 5);
    const session = answerOf(await t.piece(large, 0, null))['ticket'] as string;
    const attachment = answerOf(await t.piece(fileOf(5), 0, null))['ticket'] as string;
    const steps = async (answer: () => Response): Promise<string[]> => {
      logs = [];
      google.intercept.answer = answer;
      await t.piece(large, 0, null);
      await t.piece(large, PIECE, session);
      await t.postFile(attachment);
      return logs.map((line) => JSON.parse(line) as Json).filter(({ frame }) => String(frame).startsWith('google-chat-file-')).map(({ frame, env, outcome }) => {
        expect(env).toBeNull();
        return `${String(frame).slice('google-chat-file-'.length)} ${String(outcome)}`;
      });
    };
    const all = (outcome: string) => ['open', 'piece', 'post'].map((step) => `${step} ${outcome}`);
    const error = (status: number, more: Json) => () => Response.json({ error: { code: status, message: NAME, ...more } }, { status });
    expect(await steps(error(403, { status: 'PERMISSION_DENIED' }))).toEqual(all('403 PERMISSION_DENIED'));
    expect(await steps(error(403, { status: 'PERMISSION_DENIED', details: [{ domain: 'googleapis.com' }] }))).toEqual(all('403 PERMISSION_DENIED our-project'));
    expect(await steps(error(400, { status: NAME }))).toEqual(all('400 other'));
    expect(await steps(() => new Response(NAME, { status: 404 }))).toEqual(all('404 no-json'));
    // Opened, but without an address or a token that can be used.
    expect(await steps(() => new Response(null, { status: 200 }))).toEqual(all('200 no-json'));
    expect(await steps(() => { throw new Error(NAME); })).toEqual(all('0 no-json'));

    google.intercept.answer = null;
    logs = [];
    await t.postFile(answerOf(await t.piece(large, PIECE, answerOf(await t.piece(large, 0, null))['ticket'] as string))['ticket'] as string);
    expect(logs.join()).not.toContain('google-chat-file-');
  });

  it('counts pieces by themselves, so a message still goes out', async () => {
    const keys: string[] = [];
    const limit = async ({ key }: { key: string }) => ({ success: (keys.push(key), !key.startsWith('google-chat-upload:')) });
    const t = await connected({ INTEGRATION_LIMIT: { limit } });
    expect(await t.piece(fileOf(5), 0, null)).toEqual(no('try_later', 60));
    expect(keys).toEqual([`google-chat-upload:${ADA}`]);
    expect(google.requests).toEqual([]);
    expect(answerOf(await t.chat({ op: 'post', postId: 'p1', space: SPACE, thread: null, viewer: null, message: { kind: 'text', text: 'Done.' } }))['op']).toBe('post');
  });

  it('gives no ticket without a key', async () => {
    const t = await connected({ INTEGRATION_TOKEN_KEYS: undefined });
    expect(await t.piece(fileOf(5), 0, null)).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
  });

  it('leaves no name, ticket or byte in a log line or a table (AC-5)', async () => {
    const t = await connected();
    const file = Buffer.concat([Buffer.from('salary list '.repeat(4)), fileOf(PIECE)]);
    const session = answerOf(await t.piece(file, 0, null))['ticket'] as string;
    const attachment = answerOf(await t.piece(file, PIECE, session))['ticket'] as string;
    await t.postFile(attachment);
    google.intercept.answer = () => Response.json({ error: { code: 403, message: NAME } }, { status: 403 });
    expect(await t.piece(file, 0, null)).toEqual(no('files_refused'));

    expect(logs.filter((line) => line.includes('google-chat-upload')).map((line) => (JSON.parse(line) as Json)['outcome'])).toEqual(['ok', 'ok', 'files_refused']);
    for (const [where, kept] of [['the log', logs.join('\n')], ['the tables', t.stored()]] as const) {
      for (const part of [NAME, 'payroll', session, attachment, 'upload_id', 'upload-token', 'salary list', file.subarray(0, 30).toString('base64')]) expect(kept, where).not.toContain(part);
    }
  });
});
