/** PAN-8250, PAN-8329 WI-2: a file from a machine to a Google Chat space, through the connection's object, as a link. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationChatCall } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { SHARED_FILE_KEPT_MS } from '../../../../services/connect/src/integrations/google-chat-shared-file.ts';
import { handle } from '../../../../services/connect/src/routes.ts';
import { FILE_TEXT_MAX_BYTES, googleChatFileText } from '../../../../src/dashboard/server/services/google-chat-file-text.js';
import { ACCOUNT_A, ADA, chatServiceAccount, CY, ENV_1, googleChatApi, googleChatWorld, messageEvent, NOW, SPACE } from './google-chat-harness.ts';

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
  const t = googleChatWorld({ fetch: google.fetch, env: { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount, INTEGRATION_TOKEN_KEYS: KEYS, FILES_BASE_URL: 'https://files.test', ...env } });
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
  /** Sends a whole file; the ticket of the last piece. */
  const upload = async (t: Awaited<ReturnType<typeof connected>>, file: Buffer): Promise<string> => {
    let ticket: string | null = null;
    for (let offset = 0; offset < file.length; offset += PIECE) {
      const answer = answerOf(await t.piece(file, offset, ticket));
      expect(answer['done']).toBe(offset + PIECE >= file.length);
      ticket = answer['ticket'] as string;
    }
    return ticket!;
  };
  /** The link of the only button on every card in the space. */
  const links = (): string[] => google.messages().map(({ body }) => /"openLink":\{"url":"([^"]+)"/.exec(JSON.stringify(body))![1]!);
  const open = (t: Awaited<ReturnType<typeof connected>>, url: string) => handle(new Request(url), t.env, t.deps);

  it('three pieces become one card with a link that gives the same bytes (AC-1)', async () => {
    const t = await connected();
    const file = fileOf(700 * 1_024);
    google.requests.length = 0;
    const ticket = await upload(t, file);
    // Nothing goes to Google before the post.
    expect(google.requests).toEqual([]);

    expect(answerOf(await t.postFile(ticket, { thread: 't_1' }))).toEqual({ op: 'post', thread: 't_1' });
    // The same post again shows nothing twice.
    await t.postFile(ticket, { thread: 't_1' });
    expect(google.messages()).toHaveLength(1);
    const [{ space, body }] = google.messages() as [{ space: string; body: Json }];
    expect([space, body['thread']]).toEqual([SPACE, { name: `spaces/${SPACE}/threads/t_1` }]);
    for (const part of [`"title":"${NAME}"`, '700 KB. Everybody who has this link can download the file for 7 days.', '"text":"Download"']) expect(JSON.stringify(body)).toContain(part);
    const [link] = links() as [string];
    expect(link).toMatch(/^https:\/\/files\.test\/f\/[0-9a-f]{64}\/[\w-]{43}$/);
    expect(await (await open(t, link)).text()).toContain(NAME);
    expect(Buffer.from(await (await open(t, `${link}/file`)).arrayBuffer()).equals(file)).toBe(true);
  });

  it('refuses a ticket of another connection, space or purpose, and makes no message (AC-2)', async () => {
    const t = await connected();
    const large = fileOf(PIECE + 5);
    const running = answerOf(await t.piece(large, 0, null))['ticket'] as string;
    const finished = await upload(t, fileOf(5));
    google.requests.length = 0;

    expect(await t.piece(large, PIECE, running, { space: OTHER })).toEqual(no('unknown_message'));
    expect(await t.piece(large, PIECE, running, {}, { from: CY })).toEqual(no('unknown_message'));
    for (const wrong of [finished, `${running.slice(0, -6)}AAAA==`, 'x']) expect(await t.piece(large, PIECE, wrong), wrong).toEqual(no('unknown_message'));
    // The size and the name belong to the upload.
    expect(await t.piece(fileOf(PIECE + 6), PIECE, running)).toEqual(no('refused'));
    expect(await t.piece(large, PIECE, running, { name: 'other.patch' })).toEqual(no('refused'));

    expect(await t.postFile(finished, { space: OTHER })).toEqual(no('unknown_message'));
    expect(await t.postFile(finished, {}, { from: CY })).toEqual(no('unknown_message'));
    expect(await t.postFile(running)).toEqual(no('unknown_message'));
    expect(await t.chat({ op: 'file', space: SPACE, ticket: finished, offset: 0 })).toEqual(no('unknown_message'));
    expect(google.requests).toEqual([]);
    // None of these tries changed the upload; the same piece twice does not go in.
    expect(answerOf(await t.piece(large, PIECE, running))['done']).toBe(true);
    expect(await t.piece(large, PIECE, running)).toEqual(no('unknown_message'));
  });

  it('the hundred and first file waits until one has ended (AC-3)', async () => {
    const t = await connected();
    for (let i = 0; i < 99; i++) await upload(t, fileOf(1));
    t.clock.now += 1;
    const last = await upload(t, fileOf(1));
    expect(await t.piece(fileOf(1), 0, null)).toEqual(no('too_many_files'));
    expect(t.files()).toHaveLength(100);
    // Another connection has its own hundred.
    expect(answerOf(await t.piece(fileOf(1), 0, null, {}, { from: CY }))['done']).toBe(true);

    t.clock.now = NOW + SHARED_FILE_KEPT_MS;
    expect(answerOf(await t.piece(fileOf(1), 0, null))['done']).toBe(true);
    expect(t.rows(`google-chat:${ADA}`, 'chat_links')).toHaveLength(2);
    expect(answerOf(await t.postFile(last))['op']).toBe('post');
    t.clock.now += 1;
    expect(await t.postFile(last, { postId: 'f2' })).toEqual(no('unknown_message'));
  });

  it('a file whose object does not answer leaves nothing that cannot be found', async () => {
    const t = await connected();
    const unavailable = { status: 502, body: { error: 'upstream_unavailable' } };
    const links = () => t.rows(`google-chat:${ADA}`, 'chat_links').length;
    const fails = (...paths: string[]) => { t.intercept.object = (call) => (paths.includes(call.path) ? Response.json({}, { status: 500 }) : null); };
    fails('/open');
    expect(await t.piece(fileOf(5), 0, null)).toEqual(unavailable);
    expect(links()).toBe(0);
    // It may have stored the file, so the row stays for the end of the connection.
    fails('/open', '/delete');
    expect(await t.piece(fileOf(5), 0, null)).toEqual(unavailable);
    expect(links()).toBe(1);
    fails('/piece');
    expect(await t.piece(fileOf(5), 0, null)).toEqual(unavailable);
    expect(links()).toBe(2);
  });

  it('refuses another machine and an unknown space, without a request to Google', async () => {
    const t = await connected();
    expect(await t.piece(fileOf(5), 0, null, {}, { environmentId: ENV_2 })).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await t.piece(fileOf(5), 0, null, { space: 'UNKNOWN' })).toEqual(no('unknown_space'));
    expect(google.requests).toEqual([]);
  });

  it.each<[number, Result]>([
    [401, { status: 502, body: { error: 'upstream_unavailable' } }], [403, no('unknown_space')], [429, no('try_later', 2)], [500, { status: 502, body: { error: 'upstream_unavailable' } }],
  ])('answers a %i of Google to the card like to any other post', async (status, expected) => {
    const t = await connected();
    const ticket = await upload(t, fileOf(5));
    google.intercept.answer = () => Response.json({ error: { code: status } }, { status });
    expect(await t.postFile(ticket)).toEqual(expected);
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

  it.each([{ INTEGRATION_TOKEN_KEYS: undefined }, { FILES_BASE_URL: undefined }])('has no answer and stores nothing without %j', async (env) => {
    const t = await connected(env);
    expect(await t.piece(fileOf(5), 0, null)).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
    expect([t.files(), t.rows(`google-chat:${ADA}`, 'chat_links')]).toEqual([[], []]);
  });

  it('no name, key, link or byte in a log line, an answer or a row (AC-5)', async () => {
    const t = await connected();
    const file = Buffer.concat([Buffer.from('salary list '.repeat(4)), fileOf(PIECE)]);
    const answers = [await t.piece(file, 0, null)];
    const running = answerOf(answers[0]!)['ticket'] as string;
    answers.push(await t.piece(file, PIECE, running));
    const finished = answerOf(answers[1]!)['ticket'] as string;
    answers.push(await t.postFile(finished));
    t.intercept.object = (call) => (call.path === '/open' ? Response.json({}, { status: 500 }) : null);
    answers.push(await t.piece(file, 0, null), await t.piece(file, PIECE, running), await t.postFile('x'));

    expect(logs.filter((line) => line.includes('google-chat-upload')).map((line) => (JSON.parse(line) as Json)['outcome'])).toEqual(['ok', 'ok', 'upstream_unavailable', 'unknown_message']);
    const [link] = links() as [string];
    const [id, key] = link.split('/').slice(-2) as [string, string];
    for (const [where, kept] of [['the log', logs.join('\n')], ['the answers', JSON.stringify(answers)], ['the tables', t.stored()]] as const) {
      for (const part of [NAME, 'payroll', key, Buffer.from(key, 'base64url').toString('latin1'), link, 'salary list', file.subarray(0, 30).toString('base64')]) expect(kept, where).not.toContain(part);
      if (where !== 'the answers') for (const ticket of [running, finished]) expect(kept, where).not.toContain(ticket);
      if (where !== 'the tables') expect(kept, where).not.toContain(id);
    }
  });
});
