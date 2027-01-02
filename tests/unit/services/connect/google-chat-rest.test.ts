/** PAN-7717 WI-3: the requests to the Google Chat API and what each answer means. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import type { IntegrationChatCall, IntegrationChatCard } from '../../../../packages/contracts/src/connect.ts';
import { readGoogleChatEvent } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps } from '../../../../services/connect/src/env.ts';
import type { ChatRest } from '../../../../services/connect/src/integrations/google-chat-rest.ts';
import { chatCallOf } from '../../../../services/connect/src/integrations/google-chat-call.ts';
import { addReaction, deleteMessage, downloadPiece, findDirect, listPeople, postMessage, updateMessage } from '../../../../services/connect/src/integrations/google-chat-rest.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import type { ServiceAccount } from '../../../../services/connect/src/push/service-account.ts';
import { ADA, BO, chatServiceAccount, clickEvent, NOW } from './google-chat-harness.ts';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
type Json = Record<string, unknown>;

let account: ServiceAccount;
beforeAll(async () => {
  const { client_email: clientEmail, private_key: privateKey } = JSON.parse(await chatServiceAccount()) as { client_email: string; private_key: string };
  account = { clientEmail, privateKey };
});
/** The module turns a failed request into an outcome, so an address nobody expected fails the test here. */
const unexpected: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  expect(unexpected.splice(0)).toEqual([]);
});

interface Sent { method: string; path: string; query: Record<string, string>; headers: Headers; body: Json | null }

/** Google: a token endpoint, the documented addresses and the media address. Any other address throws. */
function google(answer: (sent: Sent) => Response | Promise<Response> = () => Response.json({})) {
  const sent: Sent[] = [];
  let tokenRequests = 0;
  const deps: Deps = {
    now: () => NOW,
    randomBytes: (n) => new Uint8Array(n),
    fetch: (async (input: string, init: RequestInit = {}) => {
      if (input === TOKEN_URL) return Response.json({ access_token: `chat-token-${++tokenRequests}`, expires_in: 3600 });
      const url = new URL(input);
      const known = url.origin === 'https://chat.googleapis.com' && /^\/v1\/(spaces\/\w+\/(messages(\/client-[0-9a-f]{32}|\/[\w.]+\/reactions)?|members)|spaces:findDirectMessage|media\/.+)$/.test(url.pathname);
      if (!known) {
        unexpected.push(input);
        throw new Error(`unexpected request to ${input}`);
      }
      const request = {
        method: init.method ?? 'GET', path: url.pathname.slice('/v1/'.length), query: Object.fromEntries(url.searchParams),
        headers: new Headers(init.headers), body: init.body === undefined ? null : JSON.parse(String(init.body)) as Json,
      };
      sent.push(request);
      return answer(request);
    }) as unknown as typeof fetch,
  };
  const rest = (workspaceId = ADA): ChatRest => ({ deps, account, publicBaseUrl: 'https://connect.test', workspaceId });
  return { sent, rest, deps, tokenRequests: () => tokenRequests };
}

type Post = Extract<IntegrationChatCall, { op: 'post' }>;
const post = (over: Partial<Post> = {}): Post => ({ op: 'post', postId: 'p1', space: 'AAAA', thread: null, viewer: null, message: { kind: 'text', text: '**Done**' }, ...over });
const update = (message: Post['message']) => ({ op: 'update', postId: 'p1', space: 'AAAA', message }) as const;
const DELETE = { op: 'delete', postId: 'p1', space: 'AAAA' } as const;
const digestOf = async (workspaceId: string, space: string, postId: string) => (await sha256Hex(`${workspaceId}\n${space}\n${postId}`)).slice(0, 32);
const failure = (status: number, error: Json = {}, headers: Record<string, string> = {}) => Response.json({ error: { code: status, ...error } }, { status, headers });
const CARD: IntegrationChatCard = { title: 'Deploy?', text: 'a < b & c > d\nnext', buttons: [{ label: 'Yes', value: 'q1:yes' }, { label: 'No', value: 'q1:"no" & <b>' }], input: { label: 'Why?' } };

describe('the requests (PAN-7717 WI-3)', () => {
  it('posts a text to a thread for one reader, named by the digest', async () => {
    const g = google(() => Response.json({ name: 'spaces/AAAA/messages/x.y', thread: { name: 'spaces/AAAA/threads/t_9' } }));
    expect(await postMessage(g.rest(), post({ thread: 't_1', viewer: BO }))).toEqual({ ok: true, thread: 't_9' });
    const digest = await digestOf(ADA, 'AAAA', 'p1');
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]).toMatchObject({
      method: 'POST', path: 'spaces/AAAA/messages',
      query: { requestId: digest, messageId: `client-${digest}`, messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' },
    });
    expect(g.sent[0].body).toEqual({
      text: '**Done**', markupSyntax: 'MARKUP_SYNTAX_MARKDOWN', thread: { name: 'spaces/AAAA/threads/t_1' }, privateMessageViewer: { name: `users/${BO}` },
    });
    expect(g.sent[0].headers.get('authorization')).toBe('Bearer chat-token-1');
  });

  it('leaves the thread, its option and the reader out when there are none', async () => {
    const g = google(() => Response.json({ thread: { name: 'spaces/BBBB/threads/t_9' } }));
    // A thread of another space is not one the machine may answer in.
    expect(await postMessage(g.rest(), post())).toEqual({ ok: true, thread: null });
    const digest = await digestOf(ADA, 'AAAA', 'p1');
    expect(g.sent[0].query).toEqual({ requestId: digest, messageId: `client-${digest}` });
    expect(g.sent[0].body).toEqual({ text: '**Done**', markupSyntax: 'MARKUP_SYNTAX_MARKDOWN' });
  });

  it('sends another digest for another connection and for another space, with the same postId', async () => {
    const g = google();
    await postMessage(g.rest(ADA), post());
    await postMessage(g.rest(BO), post());
    await postMessage(g.rest(ADA), post({ space: 'BBBB' }));
    await postMessage(g.rest(ADA), post());
    const ids = g.sent.map((sent) => sent.query['requestId']);
    expect(new Set(ids.slice(0, 3)).size).toBe(3);
    expect(ids[3]).toBe(ids[0]);
    expect(g.tokenRequests()).toBe(1);
  });

  it('builds a card with escaped text, whose clicks readGoogleChatEvent reads', async () => {
    const g = google();
    await postMessage(g.rest(), post({ message: { kind: 'card', card: CARD } }));
    const button = (label: string, value: string) => ({
      text: label,
      onClick: { action: { function: 'https://connect.test/i/google-chat/events', parameters: [{ key: 'overdeckInstall', value: ADA }, { key: 'overdeckValue', value }] } },
    });
    expect(g.sent[0].body).toEqual({
      fallbackText: 'Deploy?',
      cardsV2: [{
        cardId: 'overdeck',
        card: {
          header: { title: 'Deploy?' },
          sections: [{ widgets: [
            { textParagraph: { text: 'a &lt; b &amp; c &gt; d<br>next' } },
            { textInput: { name: 'overdeckInput', label: 'Why?', type: 'MULTIPLE_LINE' } },
            { buttonList: { buttons: CARD.buttons.map(({ label, value }) => button(label, value)) } },
          ] }],
        },
      }],
    });

    type Built = { cardsV2: [{ card: { sections: [{ widgets: Array<{ buttonList?: { buttons: ReturnType<typeof button>[] } }> }] } }] };
    const built = (g.sent[0].body as unknown as Built).cardsV2[0].card.sections[0].widgets[2].buttonList!.buttons;
    const clicks = built.map(({ onClick }) => readGoogleChatEvent({
      ...clickEvent(BO, ADA),
      commonEventObject: { parameters: Object.fromEntries(onClick.action.parameters.map((p) => [p.key, p.value])) },
    }));
    expect(clicks.map((click) => [click?.text, click?.install])).toEqual(CARD.buttons.map(({ value }) => [value, ADA]));
  });

  it('the link card: name, size, how long, who, and one button that opens the link (PAN-8329)', async () => {
    const g = google();
    const url = 'https://files.test/f/a/b';
    await postMessage(g.rest(), { ...post({ thread: 't_1' }), message: { kind: 'link', name: 'plan_v2 <a>.zip', size: 2_516_582, url } });
    expect(g.sent[0]!.body).toEqual({
      cardsV2: [{ cardId: 'overdeck', card: { header: { title: 'plan_v2 <a>.zip' }, sections: [{ widgets: [
        { textParagraph: { text: '2.4 MB. Everybody who has this link can download the file for 7 days.' } },
        { buttonList: { buttons: [{ text: 'Download', onClick: { openLink: { url } } }] } },
      ] }] } }],
      // A notification can read formatting, a link or a mention.
      fallbackText: 'planv2 a.zip',
      thread: { name: 'spaces/AAAA/threads/t_1' },
    });
  });

  it('leaves out the widgets a card does not have', async () => {
    const g = google();
    await updateMessage(g.rest(), update({ kind: 'card', card: { ...CARD, buttons: [], input: null } }));
    expect(JSON.stringify(g.sent[0].body)).not.toMatch(/textInput|buttonList|fallbackText/);
  });

  it('deletes the message of the same digest (PAN-8484)', async () => {
    const g = google();
    expect(await deleteMessage(g.rest(), DELETE)).toEqual({ ok: true });
    expect(g.sent).toMatchObject([{ method: 'DELETE', path: `spaces/AAAA/messages/client-${await digestOf(ADA, 'AAAA', 'p1')}`, query: {}, body: null }]);
  });

  it('updates the message of the same digest, and removes the card with a text', async () => {
    const g = google();
    const path = `spaces/AAAA/messages/client-${await digestOf(ADA, 'AAAA', 'p1')}`;
    expect(await updateMessage(g.rest(), update({ kind: 'text', text: 'Answered.' }))).toEqual({ ok: true });
    expect(await updateMessage(g.rest(), update({ kind: 'card', card: CARD }))).toEqual({ ok: true });
    expect(g.sent.map((sent) => [sent.method, sent.path, sent.query])).toEqual([['PATCH', path, { updateMask: 'text,cardsV2' }], ['PATCH', path, { updateMask: 'cardsV2' }]]);
    expect(g.sent[0].body).toEqual({ text: 'Answered.', markupSyntax: 'MARKUP_SYNTAX_MARKDOWN', cardsV2: [] });
    expect(Object.keys(g.sent[1].body ?? {})).toEqual(['cardsV2']);
  });

  it('reacts on a message of a person, and one that stands already is done (PAN-8485)', async () => {
    const g = google();
    const react = (mark: 'seen' | 'started') => addReaction(g.rest(), { op: 'react', space: 'AAAA', message: 'x.y', mark });
    expect([await react('seen'), await react('started')]).toEqual([{ ok: true }, { ok: true }]);
    expect(g.sent.map(({ method, path, body }) => [method, path, body])).toEqual([
      ['POST', 'spaces/AAAA/messages/x.y/reactions', { emoji: { unicode: '👀' } }],
      ['POST', 'spaces/AAAA/messages/x.y/reactions', { emoji: { unicode: '👍' } }],
    ]);
    const there = google(() => failure(409, { status: 'ALREADY_EXISTS' }));
    expect(await addReaction(there.rest(), { op: 'react', space: 'AAAA', message: 'x.y', mark: 'seen' })).toEqual({ ok: true });
  });

  it('lists one page of the people who joined', async () => {
    const member = (name: string, over: Json = {}, state = 'JOINED') => ({ state, member: { name, type: 'HUMAN', displayName: 'Bo\u0007 B', ...over } });
    const g = google(() => Response.json({
      nextPageToken: 'next==',
      memberships: [member('users/1002'), member('users/1003', { displayName: undefined }), member('users/app', {}), member('users/1004', { type: 'BOT' }), member('users/1005', {}, 'INVITED'), { groupMember: {}, state: 'JOINED' }, null],
    }));
    expect(await listPeople(g.rest(), 'AAAA', null)).toEqual({ ok: true, people: [{ id: '1002', name: 'Bo B' }, { id: '1003', name: 'Google user' }], nextPage: 'next==' });
    await listPeople(g.rest(), 'AAAA', 'next==');
    const query = { pageSize: '1000', filter: 'member.type = "HUMAN"' };
    expect(g.sent).toMatchObject([{ method: 'GET', path: 'spaces/AAAA/members', body: null }, {}]);
    expect(g.sent.map((sent) => sent.query)).toEqual([query, { ...query, pageToken: 'next==' }]);
    expect(await listPeople(google().rest(), 'AAAA', null)).toEqual({ ok: true, people: [], nextPage: null });
  });

  it('finds the direct messages with a person', async () => {
    const g = google(() => Response.json({ name: 'spaces/DM1', spaceType: 'DIRECT_MESSAGE' }));
    expect(await findDirect(g.rest(), BO)).toEqual({ ok: true, space: 'DM1' });
    expect(g.sent[0]).toMatchObject({ method: 'GET', path: 'spaces:findDirectMessage', query: { name: `users/${BO}` } });
    expect(await findDirect(google(() => Response.json({ name: 'spaces/a/b' })).rest(), BO)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('refuses a body above 32,000 bytes without any request', async () => {
    const g = google();
    expect(await postMessage(g.rest(), post({ message: { kind: 'text', text: 'é'.repeat(16_000) } }))).toEqual({ ok: false, reason: 'refused' });
    expect([g.sent.length, g.tokenRequests()]).toEqual([0, 0]);
    expect((await postMessage(g.rest(), post({ message: { kind: 'text', text: 'e'.repeat(31_900) } }))).ok).toBe(true);
  });
});

describe('the cards of questions and permissions (PAN-7719 WI-2)', () => {
  /** What the machine sends, after the Worker has read the frame. */
  const cardPost = (card: IntegrationChatCard): Post => {
    const call = chatCallOf(post({ postId: 'a'.repeat(32), space: 'A'.repeat(32), viewer: BO, message: { kind: 'card', card } }));
    if (call?.op !== 'post') throw new Error('the Worker refused the frame');
    return call;
  };

  it('takes the largest question card', async () => {
    const g = google();
    const askId = '00000000-0000-4000-8000-000000000001';
    const label = '\u3042'.repeat(100);
    const card: IntegrationChatCard = {
      title: '\u3042'.repeat(200),
      text: '&'.repeat(2_900),
      buttons: Array.from({ length: 26 }, (_, i) => ({ label, value: `ask:${askId}:999:${i}` })),
      input: { label },
    };
    expect(await postMessage(g.rest('9'.repeat(21)), cardPost(card))).toEqual({ ok: true, thread: null });
    expect(JSON.stringify(g.sent[0].body)).toContain('&amp;'.repeat(2_900));
  });

  it("keeps U+00A0 in a card's text", async () => {
    const g = google();
    const text = 'Bash command.\n\nif true; then\n\u00a0\u00a0echo "a\u00a0\u00a0b"\nfi';
    await postMessage(g.rest(), cardPost({ title: 'PAN-1 asks for permission', text, buttons: [{ label: 'Deny', value: 'perm:a:deny' }], input: null }));
    type Built = { cardsV2: [{ card: { sections: [{ widgets: [{ textParagraph: { text: string } }] }] } }] };
    expect((g.sent[0].body as unknown as Built).cardsV2[0].card.sections[0].widgets[0].textParagraph.text).toBe(text.replaceAll('\n', '<br>'));
  });
});

describe('the answers (PAN-7717 WI-3)', () => {
  const PROJECT = { status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }] };
  const CHAT = { status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'X', domain: 'chat.googleapis.com' }] };

  it.each<[string, () => Response, Json]>([
    ['429 with Retry-After', () => failure(429, {}, { 'Retry-After': '17' }), { reason: 'try_later', retryAfterSeconds: 17 }],
    ['429 without Retry-After', () => failure(429), { reason: 'try_later', retryAfterSeconds: 2 }],
    ['429 with a date', () => failure(429, {}, { 'Retry-After': 'Sun, 27 Dec 2026 12:00:00 GMT' }), { reason: 'try_later', retryAfterSeconds: 2 }],
    ['429 with 0', () => failure(429, {}, { 'Retry-After': '0' }), { reason: 'try_later', retryAfterSeconds: 2 }],
    ['429 with more than an hour', () => failure(429, {}, { 'Retry-After': '7200' }), { reason: 'try_later', retryAfterSeconds: 3600 }],
    ['429 without JSON', () => new Response('slow down', { status: 429 }), { reason: 'try_later', retryAfterSeconds: 2 }],
    ['403', () => failure(403), { reason: 'gone' }],
    ['403 of Chat itself', () => failure(403, CHAT), { reason: 'gone' }],
    ['403 about our project', () => failure(403, PROJECT), { reason: 'unavailable' }],
    ['404', () => failure(404), { reason: 'missing' }],
    ['400', () => failure(400), { reason: 'refused' }],
    ['409 of another kind', () => failure(409, { status: 'ABORTED' }), { reason: 'refused' }],
    ['500', () => failure(500), { reason: 'unavailable' }],
    ['503 without JSON', () => new Response('<html>', { status: 503 }), { reason: 'unavailable' }],
    ['200 without JSON', () => new Response('<html>'), { reason: 'unavailable' }],
    ['no answer', () => { throw new TypeError('down'); }, { reason: 'unavailable' }],
  ])('maps %s for every call', async (_name, answer, expected) => {
    const g = google(answer);
    const results = [await postMessage(g.rest(), post()), await updateMessage(g.rest(), update({ kind: 'text', text: 'x' })), await listPeople(g.rest(), 'AAAA', null), await findDirect(g.rest(), BO), await deleteMessage(g.rest(), DELETE)];
    for (const result of results) expect(result).toEqual({ ok: false, ...expected });
    expect(g.sent).toHaveLength(5);
  });

  it('reads 409 ALREADY_EXISTS as posted, in the thread that was asked for', async () => {
    const g = google(() => failure(409, { status: 'ALREADY_EXISTS' }));
    expect(await postMessage(g.rest(), post({ thread: 't_1' }))).toEqual({ ok: true, thread: 't_1' });
    expect(await updateMessage(g.rest(), update({ kind: 'text', text: 'x' }))).toEqual({ ok: false, reason: 'refused' });
  });

  it.each([['with JSON', () => failure(401)], ['without JSON', () => new Response(null, { status: 401 })]])('asks for a new token after a 401 %s', async (_name, unauthorized) => {
    const g = google((sent) => (sent.headers.get('authorization') === 'Bearer chat-token-1' ? unauthorized() : Response.json({})));
    expect(await postMessage(g.rest(), post())).toEqual({ ok: false, reason: 'unavailable' });
    expect(await postMessage(g.rest(), post())).toEqual({ ok: true, thread: null });
    expect(g.tokenRequests()).toBe(2);
  });

  it('is unavailable without a token, and sends Google Chat nothing', async () => {
    const g = google();
    expect(await postMessage({ ...g.rest(), account: { ...account, privateKey: 'AAAA' } }, post())).toEqual({ ok: false, reason: 'unavailable' });
    expect(g.sent).toEqual([]);
  });

  it('gives up after 5 seconds without an answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let arrived = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const g = google(() => new Promise<Response>(() => arrived()));
    let result: unknown = null;
    void postMessage(g.rest(), post()).then((value) => { result = value; });
    await waiting;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('a piece of a file (PAN-7891 WI-1)', () => {
  const { pieceBytes, fileBytes } = CHAT_FILE_LIMITS;
  const piece = (length: number, size: number | string, from = 0) =>
    new Response(new Uint8Array(length).fill(7), { status: 206, headers: { 'Content-Range': `bytes ${from}-${from + length - 1}/${size}` } });
  const unavailable = { ok: false, reason: 'unavailable' };
  const refused = { ok: false, reason: 'refused' };

  it('asks for one piece under the encoded name', async () => {
    const g = google(() => piece(10, pieceBytes + 10, pieceBytes));
    expect(await downloadPiece(g.rest(), 'spaces/a b/x?y=1', pieceBytes)).toEqual({ ok: true, size: pieceBytes + 10, bytes: new Uint8Array(10).fill(7) });
    expect(g.sent).toMatchObject([{ method: 'GET', path: 'media/spaces/a%20b/x%3Fy%3D1', query: { alt: 'media' } }]);
    expect(g.sent[0].headers.get('range')).toBe(`bytes=${pieceBytes}-${2 * pieceBytes - 1}`);
    expect(g.sent[0].headers.get('authorization')).toBe('Bearer chat-token-1');
  });

  it('never leaves the media address', async () => {
    const g = google();
    for (const name of ['../spaces/AAAA/messages', 'a/../../b', './a']) expect(await downloadPiece(g.rest(), name, 0)).toEqual(refused);
    expect(g.sent).toEqual([]);
  });

  it('takes an answer without a range only for a file of one piece', async () => {
    const whole = (length: number) => google(() => new Response(new Uint8Array(length))).rest();
    expect(await downloadPiece(whole(pieceBytes), 'f', 0)).toMatchObject({ ok: true, size: pieceBytes });
    expect(await downloadPiece(whole(pieceBytes + 1), 'f', 0)).toEqual(refused);
    expect(await downloadPiece(whole(5), 'f', pieceBytes)).toEqual(refused);
  });

  it.each<[string, () => Response, Json]>([
    ['another start', () => piece(5, 10, 5), refused],
    ['an unknown size', () => piece(5, '*'), refused],
    ['no range', () => new Response('x', { status: 206 }), refused],
    ['more than one piece', () => piece(pieceBytes + 1, pieceBytes + 1), refused],
    ['fewer bytes than announced', () => piece(5, 10), unavailable],
    ['401', () => failure(401), unavailable],
    ['403', () => failure(403), { ok: false, reason: 'gone' }],
    ['404', () => failure(404), { ok: false, reason: 'missing' }],
    ['416', () => failure(416), refused],
    ['429', () => failure(429, {}, { 'Retry-After': '17' }), { ok: false, reason: 'try_later', retryAfterSeconds: 17 }],
    ['503 without JSON', () => new Response('<html>', { status: 503 }), unavailable],
    ['no answer', () => { throw new TypeError('down'); }, unavailable],
  ])('brings no bytes with %s', async (_name, answer, expected) => {
    expect(await downloadPiece(google(answer).rest(), 'f', 0)).toEqual(expected);
  });

  it('answers the size of a file that is too large, and does not read it', async () => {
    let read = 0;
    let cancelled = false;
    const body = new ReadableStream({ pull: () => { read++; }, cancel: () => { cancelled = true; } }, { highWaterMark: 0 });
    const g = google(() => new Response(body, { status: 206, headers: { 'Content-Range': `bytes 0-${pieceBytes - 1}/${fileBytes + 1}` } }));
    expect(await downloadPiece(g.rest(), 'f', 0)).toEqual({ ok: true, size: fileBytes + 1, bytes: new Uint8Array(0) });
    expect([read, cancelled]).toEqual([0, true]);
  });

  it('gives up after 20 seconds, also while the bytes arrive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let arrived = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const g = google(() => {
      arrived();
      return new Response(new ReadableStream({}), { status: 206, headers: { 'Content-Range': 'bytes 0-9/10' } });
    });
    let result: unknown = null;
    void downloadPiece(g.rest(), 'f', 0).then((value) => { result = value; });
    await waiting;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual(unavailable);
  });
});
