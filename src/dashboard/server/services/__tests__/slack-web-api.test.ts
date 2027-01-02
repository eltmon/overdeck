/**
 * PAN-6601 WI-3: the machine's Slack client against a fake fetch. The token client is a real
 * `IntegrationTokens` with a stubbed `get`, so its one retry with a forced refresh is covered too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { setDataModeState } from '../../../../lib/network/data-mode.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { IntegrationRequestError } from '../integration-requests.js';
import { ChatFileTryLater } from '../chat-files.js';
import { IntegrationTokens, ProviderUnauthorizedError } from '../integration-tokens.js';
import { gaveNoAnswer } from '../linear-command-run.js';
import { createSlackWebApi, isOutsideSlackWorkspace, isSlackTransient, SLACK_ANSWER_MAX_CHARS, listSlackChannelMemberIds, listSlackChannelMembers, listSlackChannels, listSlackMembers, loadSlackFile, SLACK_CALL_TIMEOUT_MS, SLACK_FILE_TIMEOUT_MS, SlackApiError } from '../slack-web-api.js';
import { LINE_BREAK_ANSWERS } from './fixtures/line-break-answers.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';

// Built at run time: push protection reads a literal token as a leak.
const TOKEN_VALUE = ['xoxb', 'test', 'first'].join('-');
const RENEWED = ['xoxb', 'test', 'renewed'].join('-');
const BOT = 'U0BOT';
const THREAD = { channel: 'C1', threadTs: '1700000000.000100' };
const SLACK_TEXT = 'words of Slack that no error may repeat';

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: string;
  /** The body of an upload. */
  readonly bytes: unknown;
  readonly redirect: string | undefined;
}

let sent: Sent[];
let answers: Array<() => Promise<Response>>;
let get: ReturnType<typeof vi.fn>;

function deps() {
  const tokens = new IntegrationTokens({ directory: {} as never, keyPair: async () => ({}) as never, now: Date.now });
  vi.spyOn(tokens, 'get').mockImplementation(get as never);
  const fetchFn = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), body: String(init?.body), bytes: init?.body, redirect: init?.redirect });
    return answers.shift()!();
  };
  return { tokens, fetch: fetchFn as typeof fetch };
}
const client = () => createSlackWebApi(deps());
const form = (index = 0): Record<string, string> => Object.fromEntries(new URLSearchParams(sent[index]!.body));
const answer = (body: unknown, status = 200): void => {
  answers.push(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
};
const json = (index = 0): Record<string, unknown> => JSON.parse(sent[index]!.body) as Record<string, unknown>;

async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(() => null, (reason: unknown) => reason as Error);
  if (error === null) throw new Error('expected a rejection');
  for (const secret of [TOKEN_VALUE, RENEWED, SLACK_TEXT]) expect(error.message).not.toContain(secret);
  return error;
}

beforeEach(() => {
  sent = [];
  answers = [];
  get = vi.fn(async (_provider: string, _team: string, options?: { forceRefresh?: boolean }) => ({
    accessToken: options?.forceRefresh ? RENEWED : TOKEN_VALUE,
    expiresAt: Number.MAX_SAFE_INTEGER,
    appUserId: BOT,
  }));
});
afterEach(() => {
  vi.useRealTimers();
  setDataModeState({ setting: 'normal', low: false, reason: null });
  resetNetworkCallsForTests();
  resetBreakersForTests();
});

describe('posts', () => {
  it('posts escaped text in the thread with unfurls off', async () => {
    answer({ ok: true });
    await client().post('T1', { ...THREAD, text: 'a <!channel> & <@U1>' });
    expect(sent[0]).toMatchObject({ url: 'https://slack.com/api/chat.postMessage', authorization: `Bearer ${TOKEN_VALUE}` });
    expect(json()).toEqual({
      channel: 'C1',
      thread_ts: THREAD.threadTs,
      text: 'a &lt;!channel&gt; &amp; &lt;@U1&gt;',
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(get).toHaveBeenCalledWith('slack', 'T1');
  });

  it.each(LINE_BREAK_ANSWERS)('keeps the line breaks of $name in markdown_text (PAN-8221)', async ({ answer: markdown, posted }) => {
    answer({ ok: true });
    await client().post('T1', { ...THREAD, markdown });
    expect(json()['markdown_text']).toBe(posted);
  });

  it('adds no line break beyond what Slack takes (PAN-8221)', async () => {
    answer({ ok: true });
    await client().post('T1', { ...THREAD, markdown: 'ab\n'.repeat(SLACK_ANSWER_MAX_CHARS / 3) });
    expect(json()['markdown_text']).toHaveLength(SLACK_ANSWER_MAX_CHARS);
  });

  it('posts an answer as markdown_text, unchanged', async () => {
    answer({ ok: true });
    await client().post('T1', { ...THREAD, markdown: '**a** & b' });
    expect(json()).toEqual({ channel: 'C1', thread_ts: THREAD.threadTs, markdown_text: '**a** & b', unfurl_links: false, unfurl_media: false });
  });

  it('sends buttons as a section and one actions block, with labels of at most 75 characters', async () => {
    answer({ ok: true });
    await client().post('T1', { ...THREAD, text: 'Which project?', buttons: [{ label: 'x'.repeat(90), value: 'v1' }, { label: 'Krux', value: 'v2' }] });
    const body = json() as { text: string; unfurl_links: boolean; blocks: Array<{ type: string; elements?: Array<{ action_id: string; text: { text: string }; value: string }> }> };
    expect(body.text).toBe('Which project?');
    expect(body.unfurl_links).toBe(false);
    expect(body.blocks.map((block) => block.type)).toEqual(['section', 'actions']);
    const elements = body.blocks[1]!.elements!;
    expect(elements.map((element) => element.text.text)).toEqual(['x'.repeat(75), 'Krux']);
    expect(elements.map((element) => element.value)).toEqual(['v1', 'v2']);
    expect(new Set(elements.map((element) => element.action_id)).size).toBe(2);
  });

  it('posts an ephemeral message to one person in the thread', async () => {
    answer({ ok: true });
    await client().postEphemeral('T1', { ...THREAD, user: 'U2', text: 'only you' });
    expect(sent[0]!.url).toBe('https://slack.com/api/chat.postEphemeral');
    expect(json()).toEqual({ channel: 'C1', thread_ts: THREAD.threadTs, user: 'U2', text: 'only you' });
  });

  it('stands in the channel without a thread (PAN-7895)', async () => {
    answer({ ok: true });
    await client().postEphemeral('T1', { channel: 'C1', threadTs: null, user: 'U2', text: 'only you' });
    expect(json()).toEqual({ channel: 'C1', user: 'U2', text: 'only you' });
  });
});

describe('a line that is changed later (PAN-8249)', () => {
  it('is posted as escaped text in the thread, and returns its time', async () => {
    answer({ ok: true, ts: '1.5' });
    expect(await client().postLine('T1', { ...THREAD, text: 'a <!channel> & b' })).toBe('1.5');
    expect(sent[0]!.url).toBe('https://slack.com/api/chat.postMessage');
    expect(json()).toEqual({ channel: 'C1', thread_ts: THREAD.threadTs, text: 'a &lt;!channel&gt; &amp; b', unfurl_links: false, unfurl_media: false });
  });

  it('is posted all the same when Slack names no time', async () => {
    answer({ ok: true });
    expect(await client().postLine('T1', { ...THREAD, text: 'a' })).toBeNull();
  });

  it('is changed as a whole, with empty blocks', async () => {
    answer({ ok: true, ts: '1.5' });
    await client().updateLine('T1', { channel: 'C1', ts: '1.5' }, 'b & <c>');
    expect(sent[0]!.url).toBe('https://slack.com/api/chat.update');
    expect(json()).toEqual({ channel: 'C1', ts: '1.5', text: 'b &amp; &lt;c&gt;', blocks: [] });
  });

  it('that a person deleted is a refusal, which no later try changes', async () => {
    answer({ ok: false, error: 'message_not_found' });
    const error = await failure(client().updateLine('T1', { channel: 'C1', ts: '1.5' }, 'b'));
    expect([(error as SlackApiError).code, isSlackTransient(error)]).toEqual(['not_found', false]);
  });
});

describe('a reaction', () => {
  const react = (): Promise<void> => client().react('T1', { channel: 'C1', ts: '1.2', name: 'eyes' });

  it('is reactions.add on the message, and one that stands already is a success', async () => {
    answer({ ok: true });
    await react();
    expect(sent[0]!.url).toBe('https://slack.com/api/reactions.add');
    expect(json()).toEqual({ channel: 'C1', timestamp: '1.2', name: 'eyes' });
    answer({ ok: false, error: 'already_reacted' });
    await expect(react()).resolves.toBeUndefined();
  });

  it('says that a right is missing', async () => {
    answer({ ok: false, error: 'missing_scope', needed: 'reactions:write' });
    expect(await failure(react())).toMatchObject({ code: 'missing_scope' });
  });
});

describe('direct messages', () => {
  const HEADLINE = 'PAN-1 asks for permission: Bash <now>.';
  const COMMAND = 'rm *.log && echo "_a_" <in';
  const BUTTONS = [
    { label: 'Allow', value: 'perm:a:allow', style: 'primary' as const },
    { label: 'Deny', value: 'perm:a:deny', style: 'danger' as const },
    { label: 'Later', value: 'x' },
  ];
  interface Block { type: string; elements: Array<Record<string, unknown>> }

  it('opens a direct message and returns its channel', async () => {
    answer({ ok: true, channel: { id: 'D7' } });
    expect(await client().openDirect('T1', 'U2')).toBe('D7');
    expect(sent[0]!.url).toBe('https://slack.com/api/conversations.open');
    expect(json()).toEqual({ users: 'U2' });
  });

  it('sends no details block for a request that shows no text', async () => {
    answer({ ok: true, ts: '1.5' });
    await client().postDirect('T1', 'D7', { headline: HEADLINE, details: '', buttons: [] });
    expect(sent[0]!.body).not.toContain('rich_text_preformatted');
  });

  it('puts the details in a preformatted block and only the headline in text', async () => {
    answer({ ok: true, ts: '1.5' });
    expect(await client().postDirect('T1', 'D7', { headline: HEADLINE, details: COMMAND, buttons: BUTTONS })).toBe('1.5');
    expect(sent[0]!.url).toBe('https://slack.com/api/chat.postMessage');
    const body = json() as { text: string; blocks: Block[] };
    expect(body).toMatchObject({ channel: 'D7', text: 'PAN-1 asks for permission: Bash &lt;now&gt;.', unfurl_links: false, unfurl_media: false });
    expect(body).not.toHaveProperty('thread_ts');
    expect(body.blocks.map((block) => block.type)).toEqual(['rich_text', 'actions']);
    expect(body.blocks[0]!.elements).toEqual([
      { type: 'rich_text_section', elements: [{ type: 'text', text: HEADLINE }] },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: COMMAND }] },
    ]);
    expect(body.blocks[1]!.elements.map((button) => [button['value'], button['style']])).toEqual([
      ['perm:a:allow', 'primary'], ['perm:a:deny', 'danger'], ['x', undefined],
    ]);
  });

  it('an update without buttons sends no actions block', async () => {
    answer({ ok: true, ts: '1.5' });
    await client().updateDirect('T1', { channel: 'D7', ts: '1.5' }, { headline: 'PAN-1: allowed.', details: null, buttons: [] });
    expect(sent[0]!.url).toBe('https://slack.com/api/chat.update');
    expect(json()).toEqual({
      channel: 'D7',
      ts: '1.5',
      text: 'PAN-1: allowed.',
      blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'PAN-1: allowed.' }] }] }],
    });
  });

  it('takes an answer without the id or the time as unavailable', async () => {
    answer({ ok: true, channel: {} });
    expect((await failure(client().openDirect('T1', 'U2')) as SlackApiError).code).toBe('unavailable');
    answer({ ok: true });
    expect((await failure(client().postDirect('T1', 'D7', { headline: 'x', details: null, buttons: [] })) as SlackApiError).code).toBe('unavailable');
  });
});

describe('readThread', () => {
  it('asks once for 15 messages before the given time, and marks the posts of the bot', async () => {
    // Low-data mode refuses every lane but the foreground one.
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    answer({
      ok: true,
      has_more: true,
      messages: [
        { user: 'U1', text: 'root', ts: '1.1' },
        { user: BOT, text: 'by the app user', ts: '1.2' },
        { bot_id: 'B1', text: 'by a bot', ts: '1.3' },
        { user: 'U2', ts: '1.4' },
      ],
    });
    const thread = await client().readThread('T1', { ...THREAD, before: '1700000009.000200' });
    expect(sent[0]!.url).toBe('https://slack.com/api/conversations.replies');
    expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ channel: 'C1', ts: THREAD.threadTs, latest: '1700000009.000200', limit: '15' });
    expect(thread).toEqual({
      more: true,
      messages: [
        { user: 'U1', text: 'root', ts: '1.1', fromBot: false },
        { user: BOT, text: 'by the app user', ts: '1.2', fromBot: true },
        { user: null, text: 'by a bot', ts: '1.3', fromBot: true },
      ],
    });
  });

  it('reports no more messages when Slack says nothing about it', async () => {
    answer({ ok: true, messages: [] });
    expect(await client().readThread('T1', { ...THREAD, before: '2.0' })).toEqual({ messages: [], more: false });
  });
});

describe('failures', () => {
  const post = (): Promise<void> => client().post('T1', { ...THREAD, text: 'hello' });

  it('renews a revoked token once, then gives up as unauthorized', async () => {
    answer({ ok: false, error: 'token_revoked' });
    answer({ ok: true });
    await post();
    expect(sent.map((call) => call.authorization)).toEqual([`Bearer ${TOKEN_VALUE}`, `Bearer ${RENEWED}`]);

    answer({ ok: false, error: 'token_revoked' });
    answer('', 401);
    const error = await failure(post());
    expect(error).toBeInstanceOf(ProviderUnauthorizedError);
    expect(isSlackTransient(error)).toBe(false);
    expect(sent).toHaveLength(4);
  });

  it.each([
    ['HTTP 429', () => answer(SLACK_TEXT, 429), 'rate_limited', true],
    ['ratelimited', () => answer({ ok: false, error: 'ratelimited' }), 'rate_limited', true],
    ['HTTP 503', () => answer(SLACK_TEXT, 503), 'unavailable', true],
    ['a body that is not JSON', () => answer(SLACK_TEXT), 'unavailable', true],
    ['internal_error', () => answer({ ok: false, error: 'internal_error' }), 'unavailable', true],
    ['channel_not_found', () => answer({ ok: false, error: 'channel_not_found', detail: SLACK_TEXT }), 'refused', false],
    ['a failure it does not know', () => answer({ ok: false, error: SLACK_TEXT }), 'refused', false],
  ])('rejects %s as its kind', async (_label, queue, code, transient) => {
    queue();
    const error = await failure(post());
    expect(error).toBeInstanceOf(SlackApiError);
    expect((error as SlackApiError).code).toBe(code);
    expect(isSlackTransient(error)).toBe(transient);
  });

  it('gives up on Slack after 10 seconds', async () => {
    vi.useFakeTimers();
    answers.push(() => new Promise<Response>(() => undefined));
    const pending = failure(post());
    await vi.advanceTimersByTimeAsync(SLACK_CALL_TIMEOUT_MS);
    const error = await pending;
    expect((error as SlackApiError).code).toBe('unavailable');
    expect(isSlackTransient(error)).toBe(true);
  });

  it('knows a connection that failed as no answer, and an offline directory as transient', async () => {
    answers.push(async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    });
    const error = await failure(post());
    expect((error as SlackApiError).code).toBe('unavailable');
    expect(gaveNoAnswer(error)).toBe(true);
    expect(isSlackTransient(new IntegrationRequestError('offline', 'offline'))).toBe(true);
    expect(isSlackTransient(new Error('a bug'))).toBe(false);
  });
});

describe('file (PAN-7891)', () => {
  const ADDRESS = 'https://files.slack.com/files-pri/T1-F1/download/shot.png';
  const INFO = { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 7, url_private_download: ADDRESS };
  const REF = { name: 'shot.png', type: 'image/png', size: 7, ref: 'F1' };
  const LIMIT = 5_242_880;
  const load = () => loadSlackFile(client(), 'T1', REF);
  const info = (more: Record<string, unknown> = {}): void => answer({ ok: true, file: { ...INFO, ...more } });
  const body = (content: BodyInit | null, type: string, status = 200, headers: Record<string, string> = {}): void => {
    answers.push(async () => new Response(content, { status, headers: { 'content-type': type, ...headers } }));
  };

  it('asks for the file by its id, then loads the address that Slack answers', async () => {
    info();
    body('picture', 'image/png');
    expect(await load()).toEqual({ bytes: Buffer.from('picture'), name: 'shot.png', type: 'image/png' });
    expect(sent.map(({ url }) => url)).toEqual(['https://slack.com/api/files.info', ADDRESS]);
    expect(form()).toEqual({ file: 'F1' });
    expect(sent[1]).toMatchObject({ authorization: `Bearer ${TOKEN_VALUE}`, redirect: 'manual' });
  });

  it('a connection from before the right to read files gives the reason that names the way out', async () => {
    answer({ ok: false, error: 'missing_scope', needed: 'files:read' });
    expect(await load()).toEqual({ why: 'no_right' });
    expect(sent).toHaveLength(1);
  });

  it.each([
    'https://files.slack.com.example.org/shot.png', 'https://example.org/files.slack.com', 'http://files.slack.com/shot.png',
    'https://files.slack.com:8443/shot.png', 'https://slack.com/shot.png', 'https://files.slack.com@example.org/shot.png', 'shot.png', undefined,
  ])('never sends the token to %s', async (address) => {
    info({ url_private_download: address });
    expect(await load()).toEqual({ why: 'not_loaded' });
    expect(sent).toHaveLength(1);
  });

  it('follows no redirect', async () => {
    info();
    body(null, 'text/plain', 302, { location: 'https://example.org/shot.png' });
    expect(await load()).toEqual({ why: 'not_loaded' });
    expect(sent).toHaveLength(2);
  });

  it('refuses a page in place of the file, and takes a file that is a page', async () => {
    info();
    body('<html>Sign in</html>', 'text/html; charset=utf-8');
    expect(await load()).toEqual({ why: 'not_loaded' });
    info({ name: 'index.html', mimetype: 'text/html' });
    body('<p>mine</p>', 'text/html');
    expect(await load()).toMatchObject({ bytes: Buffer.from('<p>mine</p>'), name: 'index.html' });
  });

  it('stops above the limit, whatever size Slack named', async () => {
    info({ size: LIMIT + 1 });
    expect(await load()).toEqual({ why: 'too_big' });
    expect(sent).toHaveLength(1);

    info();
    let pulled = 0;
    let stopped = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1_048_576));
      },
      cancel() {
        stopped = true;
      },
    });
    body(endless, 'image/png');
    expect(await load()).toEqual({ why: 'too_big' });
    expect(stopped).toBe(true);
    expect(pulled).toBeLessThan(10);
  });

  it('a file that is only linked is not stored in Slack', async () => {
    info({ mode: 'external', url_private_download: 'https://docs.example.org/plan' });
    expect(await load()).toEqual({ why: 'external' });
    expect(sent).toHaveLength(1);
  });

  it('renews a token that the download refuses', async () => {
    info();
    body('', 'text/plain', 401);
    info();
    body('picture', 'image/png');
    expect(await load()).toMatchObject({ bytes: Buffer.from('picture') });
    expect(sent.at(-1)!.authorization).toBe(`Bearer ${RENEWED}`);
  });

  it('a wait of Slack or of overdeck.ai is a later try, and a deleted file is not', async () => {
    answer(SLACK_TEXT, 429);
    await expect(load()).rejects.toBeInstanceOf(ChatFileTryLater);
    info();
    body('', 'text/plain', 503);
    await expect(load()).rejects.toBeInstanceOf(ChatFileTryLater);
    get.mockRejectedValueOnce(new IntegrationRequestError('offline', 'offline'));
    await expect(load()).rejects.toMatchObject({ retryAfterSeconds: 30 });
    answer({ ok: false, error: 'file_deleted' });
    expect(await load()).toEqual({ why: 'not_loaded' });
  });

  it('gives up on a download after 20 seconds', async () => {
    vi.useFakeTimers();
    info();
    answers.push(() => new Promise<Response>(() => undefined));
    const pending = load().then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SLACK_FILE_TIMEOUT_MS);
    expect(await pending).toBeInstanceOf(ChatFileTryLater);
  });
});

describe('postFiles (PAN-8250)', () => {
  const uploadTo = (id: string): string => `https://files.slack.com/upload/v1/${id}`;
  const FILES = [{ name: 'fix.patch', bytes: Buffer.from('the patch') }, { name: 'shot.png', bytes: Buffer.from([0x89, 0x50, 0xff, 0x00]) }];
  const place = (id: string, address: unknown = uploadTo(id)): void => answer({ ok: true, upload_url: address, file_id: id });
  const taken = (status = 200): void => answer('OK - 9', status);
  const uploadBoth = (): void => {
    place('F1');
    taken();
    place('F2');
    taken();
  };
  const postFiles = (signal = new AbortController().signal) => client().postFiles('T1', THREAD, FILES, signal);
  const COMPLETE = 'https://slack.com/api/files.completeUploadExternal';

  it('uploads each file to its own address without the token, and shares all with one call in the thread', async () => {
    uploadBoth();
    answer({ ok: true });
    await postFiles();
    const ASK = 'https://slack.com/api/files.getUploadURLExternal';
    expect(sent.map(({ url }) => url)).toEqual([ASK, uploadTo('F1'), ASK, uploadTo('F2'), COMPLETE]);
    expect([form(0), form(2)]).toEqual([{ filename: 'fix.patch', length: '9' }, { filename: 'shot.png', length: '4' }]);
    for (const index of [1, 3]) expect(sent[index]).toMatchObject({ authorization: null, redirect: 'manual' });
    expect([sent[1]!.bytes, sent[3]!.bytes]).toEqual(FILES.map(({ bytes }) => new Uint8Array(bytes)));
    expect(json(4)).toEqual({ files: [{ id: 'F1', title: 'fix.patch' }, { id: 'F2', title: 'shot.png' }], channel_id: 'C1', thread_ts: THREAD.threadTs });
    expect(sent[4]!.authorization).toBe(`Bearer ${TOKEN_VALUE}`);
  });

  it('a post and files without a thread have no thread_ts (PAN-8348)', async () => {
    const channel = { channel: 'C1', threadTs: null };
    answer({ ok: true });
    await client().post('T1', { ...channel, markdown: 'The budget.' });
    expect(json()).toEqual({ channel: 'C1', markdown_text: 'The budget.', unfurl_links: false, unfurl_media: false });
    uploadBoth();
    answer({ ok: true });
    await client().postFiles('T1', channel, FILES, new AbortController().signal);
    expect(json(5)).toEqual({ files: [{ id: 'F1', title: 'fix.patch' }, { id: 'F2', title: 'shot.png' }], channel_id: 'C1' });
  });

  it.each([
    'https://files.slack.com.example.org/up', 'https://example.org/files.slack.com', 'http://files.slack.com/up',
    'https://files.slack.com:8443/up', 'https://slack.com/up', 'https://files.slack.com@example.org/up', 'up', null,
  ])('sends no byte to %s', async (address) => {
    place('F1', address);
    expect(await failure(postFiles())).toMatchObject({ code: 'refused' });
    expect(sent).toHaveLength(1);
  });

  it.each([[302, 'refused'], [403, 'refused'], [429, 'rate_limited'], [500, 'unavailable']])('shares nothing when an upload ends with HTTP %i', async (status, code) => {
    place('F1');
    taken(status);
    expect(await failure(postFiles())).toMatchObject({ code });
    expect(sent).toHaveLength(2);
  });

  it('says that a right is missing, at the first call and at the last', async () => {
    answer({ ok: false, error: 'missing_scope', needed: 'files:write' });
    expect(await failure(postFiles())).toMatchObject({ code: 'missing_scope' });
    uploadBoth();
    answer({ ok: false, error: 'missing_scope' });
    expect(await failure(postFiles())).toMatchObject({ code: 'missing_scope' });
  });

  it.each<[string, () => void]>([
    ['the connection breaks', () => answers.push(() => Promise.reject(new Error('reset')))],
    ['Slack fails', () => answer(SLACK_TEXT, 502)],
    ['Slack reports a failure of its own', () => answer({ ok: false, error: 'fatal_error' })],
  ])('does not repeat the last call when %s, and says that nobody knows', async (_when, last) => {
    uploadBoth();
    last();
    expect(await failure(postFiles())).toMatchObject({ code: 'unconfirmed' });
    expect(sent.filter(({ url }) => url === COMPLETE)).toHaveLength(1);
  });

  it('a refusal of the last call is a refusal, because then nothing was shared', async () => {
    uploadBoth();
    answer({ ok: false, error: 'channel_not_found' });
    expect(await failure(postFiles())).toMatchObject({ code: 'refused' });
  });

  it('stops at the signal while a file goes up, and shares nothing after it', async () => {
    place('F1');
    answers.push(() => new Promise<Response>(() => undefined));
    const stop = new AbortController();
    const outcome = failure(postFiles(stop.signal));
    await eventually(() => expect(sent).toHaveLength(2));
    stop.abort(new Error('too long'));
    expect(await outcome).toMatchObject({ message: 'too long' });
    expect(sent).toHaveLength(2);
  });

  it('waits for the answer to the last call also after the signal', async () => {
    uploadBoth();
    const stop = new AbortController();
    answers.push(async () => {
      stop.abort(new Error('too long'));
      return new Response(JSON.stringify({ ok: true }));
    });
    await postFiles(stop.signal);
    expect(sent).toHaveLength(5);
  });
});

describe('listSlackMembers (PAN-6603 WI-2)', () => {
  const person = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toLowerCase(), real_name: `Real ${id}`, profile: { display_name: `Shown ${id}` }, deleted: false, is_bot: false, ...extra });
  const members = (list: unknown[], next = '') => ({ ok: true, members: list, response_metadata: { next_cursor: next } });

  it('returns only people, by name, with clean names', async () => {
    answer(members([
      person('U9', { is_app_user: true, profile: { display_name: ` Zo\u0000e ${'z'.repeat(200)}` } }),
      person('U1', { real_name: 'Ann Lee', profile: { display_name: ' ' } }),
      person('U2', { deleted: true }),
      person('U3', { is_bot: true }),
      person('USLACKBOT'),
      person('U 4'),
      person('U5', { name: '', real_name: '', profile: {} }),
      'not a member',
    ]));
    expect(await listSlackMembers(deps(), 'T1')).toEqual({
      members: [
        { id: 'U1', name: 'Ann Lee', displayName: 'Ann Lee' },
        { id: 'U9', name: `Zoe ${'z'.repeat(124)}`, displayName: 'Real U9' },
      ],
      truncated: false,
    });
  });

  it('sends a form with the page size and the cursor of the page before', async () => {
    answer(members([person('U1')], 'next=='));
    answer(members([person('U2')]));
    expect((await listSlackMembers(deps(), 'T1')).members.map((member) => member.id)).toEqual(['U1', 'U2']);
    expect(sent.map((request) => request.url)).toEqual(Array(2).fill('https://slack.com/api/users.list'));
    expect([form(0), form(1)]).toEqual([{ limit: '200' }, { limit: '200', cursor: 'next==' }]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a cursor is left', 'more', true],
    ['the tenth page is the last', '', false],
  ])('stops after 10 pages: %s', async (_name, last, truncated) => {
    for (let page = 1; page <= 10; page += 1) answer(members([person(`U${page}`)], page === 10 ? last : `c${page}`));
    const listed = await listSlackMembers(deps(), 'T1');
    expect(listed.truncated).toBe(truncated);
    expect(listed.members).toHaveLength(10);
    expect(sent).toHaveLength(10);
  });

  it('reports a list without members as an outage', async () => {
    answer({ ok: true });
    expect(await failure(listSlackMembers(deps(), 'T1'))).toMatchObject({ code: 'unavailable' });
  });

  describe('of one channel (PAN-7895)', () => {
    const inChannel = (ids: unknown[], next = '') => ({ ok: true, members: ids, response_metadata: { next_cursor: next } });

    it('returns the people of users.list that conversations.members names, without bots and deactivated accounts', async () => {
      answer(inChannel(['U1', 'U3'], 'next=='));
      answer(inChannel(['U4', 'U9', 'UGUEST']));
      answer(members([person('U9'), person('U1'), person('U2'), person('U3', { is_bot: true }), person('U4', { deleted: true })]));
      const listed = await listSlackChannelMembers(deps(), 'T1', 'C0WEB');
      expect(listed.members.map((member) => member.id)).toEqual(['U1', 'U9']);
      expect(listed.truncated).toBe(false);
      expect(sent.map((request) => request.url.split('/').at(-1))).toEqual(['conversations.members', 'conversations.members', 'users.list']);
      expect(form(1)).toEqual({ channel: 'C0WEB', limit: '200', cursor: 'next==' });
    });

    it.each(['the channel', 'the workspace'])('is truncated when the list of %s was cut off', async (which) => {
      const cut = which === 'the channel';
      for (let page = 1; page <= (cut ? 10 : 1); page += 1) answer(inChannel(['U1'], cut ? `c${page}` : ''));
      for (let page = 1; page <= (cut ? 1 : 10); page += 1) answer(members([person('U1')], cut ? '' : `c${page}`));
      expect((await listSlackChannelMembers(deps(), 'T1', 'C0WEB')).truncated).toBe(true);
    });

    it('fails when Slack refuses the channel, without asking for the workspace', async () => {
      answer({ ok: false, error: 'channel_not_found' });
      expect(await failure(listSlackChannelMembers(deps(), 'T1', 'C0WEB'))).toMatchObject({ code: 'refused' });
      expect(sent).toHaveLength(1);
    });

    it('names everybody by id, also who is not in users.list, and says when the list was cut off (PAN-8410)', async () => {
      answer(inChannel(['U1', 'UGUEST'], 'next=='));
      answer(inChannel(['USTRANGER']));
      expect(await listSlackChannelMemberIds(deps(), 'T1', 'C0WEB')).toEqual({ ids: ['U1', 'UGUEST', 'USTRANGER'], truncated: false });
      expect(sent.map((request) => request.url.split('/').at(-1))).toEqual(['conversations.members', 'conversations.members']);
      for (let page = 1; page <= 10; page += 1) answer(inChannel([`U${page}`], `c${page}`));
      expect((await listSlackChannelMemberIds(deps(), 'T1', 'C0WEB')).truncated).toBe(true);
    });

    it.each([['is empty', []], ['has something else in it', ['U1', 7]]])('takes no list that %s', async (_what, ids) => {
      answer(inChannel(ids));
      expect(await failure(listSlackChannelMemberIds(deps(), 'T1', 'C0WEB'))).toMatchObject({ code: 'unavailable' });
    });
  });
});

describe('isOutsideSlackWorkspace (PAN-8410)', () => {
  const ask = (user: object | undefined) => {
    answer({ ok: true, user });
    return isOutsideSlackWorkspace(deps(), 'T1', 'U7');
  };

  it('a stranger, a guest and a person of another workspace are from outside', async () => {
    expect(await ask({ id: 'U7', team_id: 'T1', is_restricted: false })).toBe(false);
    expect([sent[0]!.url, form(0)]).toEqual(['https://slack.com/api/users.info', { user: 'U7' }]);
    for (const user of [{ team_id: 'T1', is_stranger: true }, { team_id: 'T1', is_restricted: true }, { team_id: 'T1', is_ultra_restricted: true }, { team_id: 'T2' }, {}]) {
      expect(await ask(user), JSON.stringify(user)).toBe(true);
    }
  });

  it('fails without a user in the answer', async () => {
    expect(await failure(ask(undefined))).toMatchObject({ code: 'unavailable' });
  });
});

describe('hasPosted (PAN-8192)', () => {
  const look = () => createSlackWebApi(deps()).hasPosted('T1', { ...THREAD, words: 'run 0123456789ab', sinceMs: 1_700_000_000_000 });
  const page = (messages: object[], next = '') => ({ ok: true, messages, response_metadata: { next_cursor: next } });

  it('finds only what the app posted itself, on every page of the thread', async () => {
    answer(page([{ ts: '1700000001.000100', user: 'U1', text: 'is run 0123456789ab done?' }], 'more'));
    answer(page([{ ts: '1700000002.000100', user: BOT, text: '*Report* (Ops, run 0123456789ab)' }]));
    expect(await look()).toBe(true);
    expect(form(1)).toMatchObject({ channel: THREAD.channel, ts: THREAD.threadTs, oldest: '1700000000', cursor: 'more' });
    answer(page([{ ts: '1700000001.000100', user: 'U1', text: 'run 0123456789ab' }]));
    expect(await look()).toBe(false);
  });

  it('says that it cannot tell when the thread does not end', async () => {
    for (let index = 0; index < 10; index += 1) answer(page([], `c${index}`));
    expect(await failure(look())).toMatchObject({ code: 'unavailable' });
  });
});

describe('listSlackChannels (PAN-6603 WI-3)', () => {
  it('asks for the public and private channels that are not archived, and returns them by name', async () => {
    answer({
      ok: true,
      channels: [
        { id: 'G0OPS', name: 'ops', is_private: true },
        { id: 'C0APP', name: 'a\u0007pp', is_private: false },
        { id: 'bad id', name: 'dropped' },
        { id: 'C0NONAME' },
      ],
      response_metadata: { next_cursor: 'more' },
    });
    answer({ ok: true, channels: [{ id: 'C0WEB', name: 'web' }] });
    expect(await listSlackChannels(deps(), 'T1')).toEqual({
      channels: [
        { id: 'C0APP', name: 'app', isPrivate: false },
        { id: 'G0OPS', name: 'ops', isPrivate: true },
        { id: 'C0WEB', name: 'web', isPrivate: false },
      ],
      truncated: false,
    });
    expect(sent[0]!.url).toBe('https://slack.com/api/users.conversations');
    const first = { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200' };
    expect([form(0), form(1)]).toEqual([first, { ...first, cursor: 'more' }]);
  });
});
