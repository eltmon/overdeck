/**
 * PAN-7721 WI-1: the local check tool. Keys and token-shaped strings are made at run time: a literal
 * one would block the push (GitHub push protection).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readGoogleChatEvent } from '../../../packages/contracts/src/google-chat.ts';
import type { Step } from '../../../scripts/anywhere/google-chat-live-check-lib.ts';
import { checkHealth, checkUpload, createMasker, createRecorder, probeOff, stepLine } from '../../../scripts/anywhere/google-chat-live-check-lib.ts';
import type { Deps } from '../../../services/connect/src/env.ts';
import { parseGoogleChatConfig } from '../../../services/connect/src/env.ts';
import { GOOGLE_CERTS_URL } from '../../../services/connect/src/integrations/google-id-token.ts';
import { base64UrlBytes, signingInput } from '../../../services/connect/src/push/jwt.ts';
import { chatServiceAccount, GOOGLE_CHAT_VALUES, googleChatApi, SENDER_EMAIL } from '../services/connect/google-chat-harness.ts';

type Json = Record<string, unknown>;

const NOW = Date.UTC(2026, 11, 28, 20);
const PUBLIC = 'https://probe.trycloudflare.test';
const EVENTS = `${PUBLIC}/i/google-chat/events`;
const SPACE = 'AAQAtB-7_xk';
const THREAD = 'qWe4rTy-9u';
const PERSON = '104729384756102938475';
const NAME = 'Ada Lovelace';
const EMAIL = 'ada.lovelace@customer.example';
const SECRET_TOKENS = ['system', 'user', 'oauth'].map((kind) => [kind, 'token', 'value'].join('.'));

/** Random enough for stand-ins, and the same in every run. */
function seeded(): (n: number) => Uint8Array {
  let state = 7;
  return (n) => Uint8Array.from({ length: n }, () => (state = (state * 48_271) % 2_147_483_647) % 256);
}

const USER = { name: `users/${PERSON}`, displayName: NAME, email: EMAIL, avatarUrl: 'https://lh3.example/a/secret', type: 'HUMAN', domainId: 'dom4in' };

function messageEvent(written: string, options: { dm?: boolean; eventTime?: string; id?: string; message?: Json } = {}): Json {
  return {
    commonEventObject: { hostApp: 'CHAT', platform: 'WEB', userLocale: 'en', timeZone: { id: 'America/New_York', offset: -18_000_000 } },
    authorizationEventObject: { systemIdToken: SECRET_TOKENS[0], userIdToken: SECRET_TOKENS[1], userOAuthToken: SECRET_TOKENS[2] },
    chat: {
      user: USER,
      eventTime: options.eventTime ?? '2026-12-28T19:59:58.123456Z',
      messagePayload: {
        space: {
          name: `spaces/${SPACE}`, displayName: 'Rocket launch', spaceType: options.dm ? 'DIRECT_MESSAGE' : 'SPACE', type: 'ROOM',
          spaceThreadingState: 'THREADED_MESSAGES', messageHistoryState: 'HISTORY_ON', spaceUri: 'https://chat.example/room/x1',
        },
        message: {
          name: `spaces/${SPACE}/messages/${options.id ?? `${THREAD}.m0Zz81`}`,
          sender: USER,
          createTime: '2026-12-28T19:59:58.123456Z',
          text: `@Probe ${written}`,
          argumentText: ` ${written}`,
          thread: { name: `spaces/${SPACE}/threads/${THREAD}`, retentionSettings: { state: 'PERMANENT' } },
          ...options.message,
        },
      },
    },
  };
}

function clickEvent(parameters: Json, typed: string): Json {
  const { chat, commonEventObject } = messageEvent('unused') as { chat: Json; commonEventObject: Json };
  const { messagePayload, ...others } = chat as { messagePayload: Json } & Json;
  return {
    commonEventObject: { ...commonEventObject, parameters, formInputs: { overdeckInput: { stringInputs: { value: [typed] } } } },
    chat: { ...others, buttonClickedPayload: messagePayload },
  };
}

/** Every string value in a JSON value, not the keys. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : [];
}

describe('health', () => {
  type World = 'dark' | 'live' | 'old';
  function deployed(connect: World, account: 'new' | 'old') {
    const sent: string[] = [];
    const page = (parameter: string) => `<p>The sign-in request has an invalid or missing ${parameter} parameter. Start again from Overdeck.</p>`;
    const fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      sent.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
      if (url.host === 'account.test') return new Response(page(account === 'new' ? 'state' : 'redirect_uri'), { status: 400 });
      if (url.pathname === '/healthz') return Response.json({ ok: true, ...(connect === 'old' ? {} : { googleChat: connect === 'live' }) });
      if (connect === 'old') return Response.json({ error: 'not_found' }, { status: 404 });
      if (connect === 'dark') return Response.json({ error: 'google_chat_not_configured' }, { status: 503 });
      return url.pathname === '/i/google-chat/install' ? new Response('expired', { status: 400 }) : Response.json({ error: 'bad_token' }, { status: 401 });
    }) as unknown as typeof globalThis.fetch;
    const check = (expect: 'dark' | 'live') => checkHealth({ expect, connect: 'https://connect.test', account: 'https://account.test', fetch });
    return { sent, check };
  }
  const passed = (steps: Step[]): boolean[] => steps.map((step) => step.ok);

  it('tells dark, live and an old account Worker apart', async () => {
    const dark = deployed('dark', 'new');
    expect(passed(await dark.check('dark'))).toEqual([true, true, true, true]);
    expect(dark.sent).toEqual(['GET connect.test/healthz', 'GET connect.test/i/google-chat/install', 'POST connect.test/i/google-chat/events', 'GET account.test/auth/connect-install']);
    expect(passed(await dark.check('live'))).toEqual([false, false, false, true]);

    const live = deployed('live', 'new');
    expect(passed(await live.check('live'))).toEqual([true, true, true, true]);
    expect(passed(await live.check('dark'))).toEqual([false, false, false, true]);
    expect(live.sent).toHaveLength(8);

    const oldAccount = await deployed('dark', 'old').check('dark');
    expect(passed(oldAccount)).toEqual([true, true, true, false]);
    expect(stepLine(oldAccount[3]!)).toBe('FAILED account-owner-check: HTTP 400 names redirect_uri: this account Worker does not know Google Chat');
    const oldConnect = await deployed('old', 'new').check('dark');
    expect(passed(oldConnect)).toEqual([false, false, false, true]);
    expect(oldConnect[0]!.detail).toBe('HTTP 200, googleChat missing');
  });

  it('reports an unreachable Worker once per step', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    const steps = await checkHealth({ expect: 'dark', connect: 'https://connect.test', account: 'https://account.test', fetch });
    expect(steps.map((step) => step.detail)).toEqual(Array.from({ length: 4 }, () => 'unreachable'));
    expect(calls).toBe(4);
  });
});

describe('masking', () => {
  const body = messageEvent('fix the login 42', {
    message: {
      quotedMessageMetadata: { name: `spaces/${SPACE}/messages/${THREAD}.older`, lastUpdateTime: '2026-12-28T19:00:00Z', quotedMessageSnapshot: { text: 'Launch at noon 🚀 für alle' } },
      attachment: [{ name: `spaces/${SPACE}/messages/m1/attachments/a1`, contentName: 'payroll.pdf', downloadUri: 'https://files.example/payroll' }],
      somethingNew: { type: 'a person wrote this', deep: ['privat', { eventTime: 'soon at the office' }], flag: true, amount: 12 },
    },
  });
  const KEPT = new Set(['CHAT', 'WEB', 'HUMAN', 'ROOM', 'SPACE', 'THREADED_MESSAGES', 'HISTORY_ON', '2026-12-28T19:59:58.123456Z', '2026-12-28T19:00:00Z']);

  it('keeps lengths and matches and leaks no input string', () => {
    const mask = createMasker(seeded());
    const masked = mask(body) as Json;
    // The values only: a short input such as "en" is also a part of a key's name.
    const output = strings(masked).join('\n');
    for (const input of strings(body)) {
      if (KEPT.has(input)) expect(output).toContain(input);
      else expect(output, input).not.toContain(input);
    }
    for (const part of [SPACE, THREAD, PERSON, NAME, 'Lovelace', 'login', 'payroll', '🚀', 'für', ...SECRET_TOKENS]) expect(output).not.toContain(part);
    expect(masked['authorizationEventObject']).toEqual({});

    const chat = masked['chat'] as { user: { name: string; avatarUrl: string }; messagePayload: { space: { name: string }; message: { name: string; sender: { name: string }; thread: { name: string } } } };
    const { space, message } = chat.messagePayload;
    expect(chat.user.name).toMatch(/^users\/\d{21}$/);
    expect(message.sender.name).toBe(chat.user.name);
    expect(space.name).toHaveLength(`spaces/${SPACE}`.length);
    expect(message.thread.name.startsWith(`${space.name}/threads/`)).toBe(true);
    // A message id holds its thread's id.
    expect(message.name.startsWith(`${space.name}/messages/${message.thread.name.split('/')[3]}.`)).toBe(true);
    expect(chat.user.avatarUrl).toBe('https://example.com/x');
    // The same input in a later body, too.
    expect(mask({ overdeckInstall: PERSON })).toEqual({ overdeckInstall: chat.user.name.slice('users/'.length) });
  });

  it('gives two ids two stand-ins, never the id itself', () => {
    const mask = createMasker(seeded());
    const ids = Array.from({ length: 9 }, (_, i) => String(i + 1));
    const masked = mask(ids) as string[];
    expect(new Set(masked).size).toBe(ids.length);
    masked.forEach((standIn, i) => expect(standIn).not.toBe(ids[i]));
  });

  it('gives a body that the reader accepts', () => {
    const mask = createMasker(seeded());
    expect(readGoogleChatEvent(mask(body))).toMatchObject({ source: 'mention', direct: false, threadReply: false });
    expect(readGoogleChatEvent(mask(messageEvent('hello', { dm: true, message: { threadReply: true } })))).toMatchObject({ source: 'dm', direct: true, threadReply: true });
    const click = readGoogleChatEvent(mask(clickEvent({ overdeckValue: 'ask:1:send', overdeckInstall: PERSON }, 'MySQL, version 8')));
    expect(click).toMatchObject({ source: 'action' });
    expect(click?.install).toBe(click?.actorId);
  });

  it('masks an unknown field', () => {
    const masked = createMasker(seeded())(body) as { chat: { messagePayload: { message: { somethingNew: { type: string; deep: [string, { eventTime: string }]; flag: boolean; amount: number } } } } };
    const { type, deep, flag, amount } = masked.chat.messagePayload.message.somethingNew;
    expect(type).toMatch(/^[a-z] [a-z]{6} [a-z]{5} [a-z]{4}$/);
    expect(type).not.toBe('a person wrote this');
    expect(deep[0]).not.toBe('privat');
    expect(deep[1].eventTime).not.toBe('soon at the office');
    expect([flag, amount]).toEqual([true, 12]);
  });
});

describe('the recorder', () => {
  let pair: CryptoKeyPair;
  let otherPair: CryptoKeyPair;
  let jwk: JsonWebKey;
  let serviceAccount: string;
  beforeAll(async () => {
    const make = () =>
      crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
    [pair, otherPair, serviceAccount] = await Promise.all([make(), make(), chatServiceAccount()]);
    jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  });

  async function signed(input: string, key: CryptoKey): Promise<string> {
    return `${input}.${base64UrlBytes(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input))))}`;
  }
  const token = (claims: Json = {}, key = pair.privateKey): Promise<string> =>
    signed(signingInput({ alg: 'RS256', typ: 'JWT', kid: 'k1' }, { iss: 'https://accounts.google.com', aud: EVENTS, email: SENDER_EMAIL, email_verified: true, iat: NOW / 1000 - 5, exp: NOW / 1000 + 3600, ...claims }), key);

  function world(options: { person?: Json; idToken?: string; media?: (init: RequestInit) => Response } = {}) {
    const google = googleChatApi();
    const clock = { now: NOW };
    const deps: Deps = {
      now: () => clock.now,
      randomBytes: seeded(),
      fetch: (async (input: string, init: RequestInit = {}) => {
        if (input === GOOGLE_CERTS_URL) return Response.json({ keys: [{ ...jwk, kid: 'k1' }] }, { headers: { 'Cache-Control': 'max-age=3600' } });
        if (input.startsWith('https://people.googleapis.com/')) return Response.json(options.person ?? {});
        if (String(init.body).includes('authorization_code')) return Response.json({ access_token: 'person-access', id_token: options.idToken });
        if (options.media && input.startsWith('https://chat.googleapis.com/v1/media/')) return options.media(init);
        return google.fetch(input, init);
      }) as unknown as typeof fetch,
    };
    const config = parseGoogleChatConfig({ ...GOOGLE_CHAT_VALUES, GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount } as never)!;
    const steps: Step[] = [];
    const files = new Map<string, string>();
    const waits: number[] = [];
    const recorder = createRecorder({
      config, publicBaseUrl: PUBLIC, deps,
      wait: async (ms) => void waits.push(ms),
      print: (step) => void steps.push(step),
      write: async (name, content) => void files.set(name, content),
    });
    return {
      google, clock, config, deps, steps, files, waits, recorder,
      lines: () => steps.map(stepLine),
      step: (name: string) => steps.findLast((step) => step.name === name || step.name.startsWith(`${name} `)),
      async send(body: Json, bearer?: string): Promise<Response> {
        const res = await recorder.handle(new Request('http://127.0.0.1:3416/i/google-chat/events', {
          method: 'POST', headers: { Authorization: `Bearer ${bearer ?? (await token())}` }, body: JSON.stringify(body),
        }));
        await recorder.idle();
        return res;
      },
    };
  }
  const said = async (res: Response): Promise<Json> =>
    ((await res.json()) as { hostAppDataAction: { chatDataAction: { createMessageAction: { message: Json } } } }).hostAppDataAction.chatDataAction.createMessageAction.message;

  it('records a signed event masked and reports the open facts', async () => {
    const w = world();
    const res = await w.send(messageEvent('hello', { message: { threadReply: true, quotedMessageMetadata: { name: `spaces/${SPACE}/messages/m0`, quotedMessageSnapshot: { text: 'older words' } } } }));
    expect(await said(res)).toEqual({ text: 'Recorded.' });
    expect([...w.files.keys()]).toEqual(['01-mention.json']);
    expect(readGoogleChatEvent(JSON.parse(w.files.get('01-mention.json')!))).not.toBeNull();
    expect(w.step('token')).toMatchObject({ ok: true, detail: expect.stringContaining('signed by Google yes, key found yes, iss https://accounts.google.com, aud equal, email equal') });
    const { ok, detail } = w.step('event')!;
    expect(ok).toBe(true);
    for (const fact of ['key 25 of 64', 'direct no', 'threadReply true', 'eventTime given', 'quote yes, quoted text yes', 'reads the same yes']) expect(detail).toContain(fact);
  });

  it('says what Google sends for files and whether the app may read them', async () => {
    const asked: Array<string | null> = [];
    const w = world({
      media: (init) => {
        asked.push(new Headers(init.headers).get('range'));
        return asked.length === 1 ? new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-1023/48211' } }) : new Response('no', { status: 403 });
      },
    });
    const upload = (id: string) => ({ contentName: 'payroll.png', contentType: 'image/png', source: 'UPLOADED_CONTENT', attachmentDataRef: { resourceName: `private/${id}` } });
    const drive = { contentName: 'plan', contentType: 'A person wrote this', source: 'DRIVE_FILE', driveDataRef: { driveFileId: 'dr1ve' } };
    const res = await w.send(messageEvent('look', { message: { attachment: [upload('a1'), upload('a2'), drive] } }));
    expect(await said(res)).toEqual({ text: 'Recorded.' });
    expect(w.step('files')).toMatchObject({ detail: '3 in the message' });
    expect(w.step('file-1')).toEqual({ name: 'file-1', ok: true, detail: 'source UPLOADED_CONTENT, type image/png, media name yes, Drive file no, download as the app HTTP 206, size 48211' });
    expect(w.step('file-2')).toMatchObject({ ok: false, detail: expect.stringContaining('HTTP 403, size unknown') });
    expect(w.step('file-3')).toEqual({ name: 'file-3', ok: false, detail: 'source DRIVE_FILE, type missing, media name no, Drive file yes' });
    expect(asked).toEqual(['bytes=0-1023', 'bytes=0-1023']);
    const stored = w.files.get('01-mention.json')!;
    expect(stored).toContain('UPLOADED_CONTENT');
    for (const part of ['payroll', 'dr1ve', 'A person wrote']) expect(`${stored}${w.lines().join()}`).not.toContain(part);
  });

  it('stores no body with a bad token, and names the claim that differs', async () => {
    const w = world();
    const forged = await token({}, otherPair.privateKey);
    const refused = await w.send(messageEvent('hello'), forged);
    expect(refused.status).toBe(401);
    expect(w.files.size).toBe(0);
    expect(w.step('token')).toMatchObject({ ok: false, detail: expect.stringContaining('signed by Google no') });
    for (const bearer of ['', 'a.b.c', 'not a token']) expect((await w.send(messageEvent('hello'), bearer)).status).toBe(401);
    expect(w.files.size).toBe(0);

    const cases: Array<[Json, string]> = [
      [{ iss: 'chat@system.gserviceaccount.com' }, 'iss chat@system.gserviceaccount.com'],
      [{ aud: '123456' }, 'aud not equal, digits'],
      [{ email: EMAIL }, 'email not equal, a text'],
      [{ email_verified: undefined }, 'email_verified missing'],
      [{ exp: NOW / 1000 - 600 }, 'expired yes'],
    ];
    for (const [claims, difference] of cases) {
      const before = w.files.size;
      const bearer = await token(claims);
      expect((await w.send(messageEvent('probe'), bearer)).status).toBe(200);
      expect(w.step('token'), difference).toMatchObject({ ok: false, detail: expect.stringContaining(difference) });
      expect(w.files.size).toBe(before + 1);
      expect(w.lines().join('\n')).not.toContain(bearer);
    }
    // Recorded, but never acted on.
    expect(w.google.requests).toEqual([]);
  });

  it('retry fails once and then answers', async () => {
    const w = world();
    const event = messageEvent('Retry please');
    expect((await w.send(event)).status).toBe(500);
    w.clock.now += 9_000;
    expect((await w.send(event)).status).toBe(200);
    expect(w.step('retry-second')).toEqual({ name: 'retry-second', ok: true, detail: 'eventTime same, event id same, after 9 s' });

    expect((await w.send(event)).status).toBe(500);
    expect((await w.send(messageEvent('retry please', { eventTime: '2026-12-28T20:00:07Z' }))).status).toBe(200);
    expect(w.step('retry-second')).toMatchObject({ ok: false, detail: expect.stringContaining('eventTime different, event id same') });
  });

  it('answers private to the writer only', async () => {
    const w = world();
    expect(await said(await w.send(messageEvent('private')))).toMatchObject({ privateMessageViewer: { name: `users/${PERSON}` } });
  });

  it('probe posts every size and card, and reads a refusal as a difference', async () => {
    const w = world();
    const answers = (json: Json, status: number) => Response.json(json, { status });
    let refuse = false;
    const names = new Set<string>();
    w.google.intercept.answer = (method, path, url) => {
      if (method !== 'POST') return null;
      const name = url.searchParams.get('messageId')!;
      if (names.has(name) && url.searchParams.get('requestId')!.startsWith('again-')) return answers({ error: { status: 'ALREADY_EXISTS', message: NAME } }, 409);
      names.add(name);
      return refuse ? answers({ error: { status: 'INVALID_ARGUMENT', message: NAME } }, 400) : null;
    };
    await w.send(messageEvent('probe'));
    const posted = w.google.messages();
    expect(posted.map((message) => (typeof message.body['text'] === 'string' ? message.body['text'].length : 'card'))).toEqual([4_000, 4_097, 8_000, 16_000, 31_000, 22, 22, 'card', 'card', 17]);
    expect(posted.map((message) => message.body['privateMessageViewer'] !== undefined).slice(-3)).toEqual([false, true, true]);
    expect(w.step('message-id-again')).toMatchObject({ ok: true, detail: expect.stringContaining('HTTP 409 ALREADY_EXISTS') });
    expect(w.step('same-request-again')).toMatchObject({ ok: true, detail: expect.stringContaining('same message yes') });
    expect(w.step('reply-in-thread')).toMatchObject({ ok: true });
    for (const name of ['card', 'private-card', 'change-card', 'change-card-to-text', 'people', 'find-direct']) expect(w.step(name), name).toMatchObject({ ok: true });
    expect(w.waits.length).toBe(w.google.requests.filter((request) => /^(POST|PATCH) spaces/.test(request)).length);

    const value = JSON.stringify(posted[8]!.body).match(/"overdeckValue","value":"([^"]+)"/)![1]!;
    await w.send(clickEvent({ overdeckValue: value, overdeckInstall: PERSON }, 'typed words'));
    expect(w.step('event')).toMatchObject({ ok: true, detail: expect.stringContaining('typed text yes, same space as the card yes') });

    refuse = true;
    w.clock.now += 1_000;
    await w.send(messageEvent('probe', { dm: true }));
    expect(w.step('size-31000')).toMatchObject({ ok: false, detail: expect.stringContaining('HTTP 400 INVALID_ARGUMENT') });
    expect(w.steps.filter((step) => step.name === 'private-card')).toHaveLength(1);
    expect(w.google.unexpected).toEqual([]);
  });

  it('reads a 403 of the API and a 403 of the space apart', async () => {
    const w = world();
    const refusal = (domain?: string) => Response.json({ error: { status: 'PERMISSION_DENIED', ...(domain === undefined ? {} : { details: [{ domain }] }) } }, { status: 403 });
    w.google.intercept.answer = () => refusal();
    await w.send({ chat: { user: USER, removedFromSpacePayload: { space: { name: `spaces/${SPACE}` } } } });
    expect([...w.files.keys()]).toEqual(['01-removed.json']);
    expect(w.step('post-after-removal')).toEqual({ name: 'post-after-removal', ok: true, detail: 'HTTP 403 PERMISSION_DENIED, domain none; the Worker says gone' });

    const off = () => probeOff({ config: w.config, publicBaseUrl: PUBLIC, space: SPACE, deps: w.deps });
    expect(await off()).toMatchObject({ ok: false });
    w.google.intercept.answer = () => refusal('googleapis.com');
    expect(await off()).toMatchObject({ ok: true, detail: 'HTTP 403 PERMISSION_DENIED, domain googleapis.com; the Worker says unavailable' });
  });

  it('uploads a made-up patch both ways, and prints only the statuses (PAN-8250)', async () => {
    const w = world();
    const check = (size = 300 * 1_024) => checkUpload({ config: w.config, space: SPACE, size, deps: w.deps, wait: async (ms) => void w.waits.push(ms) });
    expect((await check()).map(stepLine)).toEqual(['ok   upload-resumable', 'ok   upload-multipart']);
    const [first, second] = w.google.uploads;
    expect(first).toMatchObject({ space: SPACE, name: 'overdeck-probe.patch', size: 300 * 1_024 });
    expect(first!.bytes.toString()).toMatch(/^--- a\/overdeck-probe\.txt\n/);
    expect(second!.bytes.equals(first!.bytes)).toBe(true);
    expect(w.google.messages().map((message) => message.body)).toEqual([first, second].map((upload) => ({ attachment: [{ attachmentDataRef: { attachmentUploadToken: upload!.token } }] })));
    expect(w.waits).toHaveLength(2);
    // A second run posts again.
    await check(1);
    expect(w.google.messages()).toHaveLength(4);

    const refuse = (status: number, code: string) => Response.json({ error: { code: status, status: code, message: NAME } }, { status });
    w.google.intercept.answer = (_method, path, url) => (url.searchParams.get('uploadType') === 'resumable' ? refuse(403, 'PERMISSION_DENIED') : path.startsWith('spaces/') ? refuse(400, 'INVALID_ARGUMENT') : null);
    expect((await check()).map(stepLine)).toEqual([
      'FAILED upload-resumable: the upload: HTTP 403 PERMISSION_DENIED',
      'FAILED upload-multipart: the post: HTTP 400 INVALID_ARGUMENT',
    ]);
    expect(w.google.unexpected).toEqual([]);
  });

  it('the sign-in says which id is the Chat id', async () => {
    const other = '555000111';
    const idToken = signingInput({ alg: 'none' }, { sub: PERSON });
    const w = world({ person: { resourceName: `people/${other}`, names: [{ displayName: NAME, metadata: { source: { type: 'PROFILE', id: PERSON } } }] }, idToken });
    const state = new URL(w.recorder.startUrl).searchParams.get('state');
    expect(new URL(w.recorder.startUrl).searchParams.get('redirect_uri')).toBe(`${PUBLIC}/callback`);
    const callback = (query: string) => w.recorder.handle(new Request(`${PUBLIC}/callback?${query}`));
    expect((await callback('code=c&state=wrong')).status).toBe(400);
    expect(w.steps).toEqual([]);

    await w.send(messageEvent('hello'));
    const page = await callback(`code=one-time&state=${state}`);
    expect(await page.text()).not.toContain(NAME);
    expect(w.step('sign-in')).toMatchObject({ ok: true });
    expect(w.step('person-id')).toEqual({ name: 'person-id', ok: false, detail: 'resourceName does not match, PROFILE source matches, sub matches; people seen in Chat 1' });

    await callback(`error=access_denied&state=${state}`);
    expect(w.step('sign-in')).toMatchObject({ ok: false, detail: 'Google answered access_denied' });
  });

  it('no line holds a token, a name or a text', async () => {
    const w = world({ person: { resourceName: `people/${PERSON}`, names: [{ displayName: NAME }] } });
    const bearer = await token();
    for (const body of [messageEvent('probe the login'), messageEvent('retry the login'), clickEvent({ overdeckValue: 'x:y', overdeckInstall: PERSON }, 'the login')]) await w.send(body, bearer);
    await w.send({ chat: { user: USER, somethingPayload: { space: { name: `spaces/${SPACE}` } } } }, bearer);
    await w.recorder.handle(new Request(`${PUBLIC}/callback?code=one-time&state=${new URL(w.recorder.startUrl).searchParams.get('state')}`));
    const lines = w.lines().join('\n');
    expect(w.steps.length).toBeGreaterThan(20);
    expect(lines).toContain('FAILED event 04-unread');
    for (const secret of [bearer, bearer.split('.')[2]!, NAME, 'Ada', EMAIL, 'login', PERSON, SPACE, THREAD, 'Rocket', 'one-time', 'person-access', SENDER_EMAIL, ...SECRET_TOKENS]) expect(lines, secret).not.toContain(secret);
  });
});
