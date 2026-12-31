/**
 * Shared by the Google Chat unit tests (PAN-7672): the INSTALLS namespace with the real connection and
 * route hosts, and the files sent to a space (PAN-8329), on node:sqlite, a DIRECTORY namespace that records its calls, and event bodies.
 *
 * The bodies follow Google's documentation of the Workspace add-on event object. Real,
 * recorded requests are in tests/fixtures/google-chat (PAN-7721).
 */
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { GOOGLE_CHAT_ROUTE, GoogleChatInstallHost, GoogleChatRouteHost } from '../../../../services/connect/src/integrations/google-chat-install.ts';
import { endSharedFile, GoogleChatSharedFileHost } from '../../../../services/connect/src/integrations/google-chat-shared-file.ts';

export const NOW = Date.UTC(2026, 11, 27, 12);
export const ACCOUNT_A = 'a'.repeat(64);
export const ACCOUNT_B = 'b'.repeat(64);
export const ENV_1 = '00000000-0000-4000-8000-000000000001';
export const SENDER_EMAIL = 'service-123@gcp-sa-gsuiteaddons.iam.gserviceaccount.com';
export const GOOGLE_CHAT_VALUES = {
  PUBLIC_BASE_URL: 'https://connect.test',
  GOOGLE_CHAT_PROJECT_NUMBER: '123',
  GOOGLE_CHAT_CLIENT_ID: 'google-client-id',
  GOOGLE_CHAT_CLIENT_SECRET: 'google-client-secret-value',
  GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'chat@test.iam.gserviceaccount.com', private_key: 'google-chat-key' }),
};

/** A service-account JSON whose key is made at run time, for a test that posts. No PEM block: GitHub's push protection blocks one. */
export async function chatServiceAccount(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer;
  return JSON.stringify({ client_email: 'chat@test.iam.gserviceaccount.com', private_key: Buffer.from(der).toString('base64') });
}

/** Built at run time, so that no token-shaped text is in the repository. */
export const CHAT_TOKEN = ['chat', 'token', 'stub'].join('-');

/** People, by the digits of their Google id. */
export const ADA = '1001';
export const BO = '1002';
export const CY = '1003';
export const SPACE = 'AAAA-s_1';

type Json = Record<string, unknown>;

export function sqlShim(db: DatabaseSync): SqlStorage {
  return {
    exec(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

/** An object's storage: its tables, its one alarm, and `deleteAll`, which drops both. */
export function storageShim(db: DatabaseSync) {
  const alarm: { at: number | null } = { at: null };
  const ctx = {
    storage: {
      sql: sqlShim(db),
      setAlarm: async (at: number) => { alarm.at = at; },
      deleteAll: async () => {
        for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) db.exec(`DROP TABLE ${name}`);
        alarm.at = null;
      },
    },
  } as unknown as DurableObjectState;
  return { ctx, alarm };
}

export function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export interface ChatMessage {
  /** The connection's name for it: `client-<digest>`. */
  id: string;
  space: string;
  body: Json;
}

/**
 * Google as it documents its token endpoint, the four Chat calls, the download of a file, which
 * obeys `Range`, and the two uploads (PAN-8250): a repeated `requestId` returns the message that is there. Any other address throws and is kept in `unexpected`, which a test expects empty.
 */
export function googleChatApi() {
  const messages = new Map<string, ChatMessage>();
  const requests: string[] = [];
  const unexpected: string[] = [];
  /** Answers instead of Google when it returns a response. */
  const intercept: { answer: ((method: string, path: string, url: URL) => Response | null | Promise<Response | null>) | null } = { answer: null };
  /** What every media name holds; without it there is no such file. */
  const media: { file: Uint8Array | null } = { file: null };
  /** Every upload, by its order; `token` is null until it is complete. */
  const uploads: ChatUpload[] = [];
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const path = url.host === 'chat.googleapis.com' ? url.pathname.replace(/^\/(?:v1\/)?/, '') : url.host;
    requests.push(`${method} ${path}`);
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: CHAT_TOKEN, expires_in: 3600 });
    const chat = /^(?:spaces\/([\w-]+)\/(messages|members)(?:\/(client-[0-9a-f]{32}))?|spaces:findDirectMessage|media\/.+|upload\/v1\/spaces\/[\w-]+\/attachments:upload)$/.exec(path);
    if (chat === null || new Headers(init.headers).get('authorization') !== `Bearer ${CHAT_TOKEN}`) {
      unexpected.push(`${method} ${input}`);
      throw new Error(`unexpected request to ${input}`);
    }
    const intercepted = await intercept.answer?.(method, path, url);
    if (intercepted) return intercepted;
    if (path.endsWith('/attachments:upload')) return uploadAnswer(uploads, method, url, init);
    if (path.startsWith('media/')) return mediaAnswer(media.file, new Headers(init.headers).get('range'));
    const [, space = '', kind, id] = chat;
    const body = init.body === undefined ? {} : (JSON.parse(String(init.body)) as Json);
    if (kind === undefined) return Response.json({ name: `spaces/DM-${url.searchParams.get('name')?.slice('users/'.length)}` });
    if (kind === 'members') return Response.json({ memberships: [{ state: 'JOINED', member: person(BO) }], nextPageToken: 'more' });
    if (method === 'PATCH') {
      const message = [...messages.values()].find((m) => m.id === id && m.space === space);
      if (message === undefined) return Response.json({ error: { code: 404, status: 'NOT_FOUND' } }, { status: 404 });
      Object.assign(message.body, body);
      return Response.json({ name: `spaces/${space}/messages/${id}` });
    }
    const requestId = url.searchParams.get('requestId') ?? '';
    const message = messages.get(requestId) ?? { id: url.searchParams.get('messageId') ?? '', space, body };
    messages.set(requestId, message);
    return Response.json({ name: `spaces/${space}/messages/x.y`, thread: message.body['thread'] ?? { name: `spaces/${space}/threads/new` } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, requests, unexpected, intercept, media, uploads, messages: (): ChatMessage[] => [...messages.values()] };
}

export interface ChatUpload {
  space: string;
  name: string;
  size: number;
  bytes: Buffer;
  token: string | null;
}

function uploadAnswer(uploads: ChatUpload[], method: string, url: URL, init: RequestInit): Response {
  const headers = new Headers(init.headers);
  const space = /spaces\/([\w-]+)\//.exec(url.pathname)![1]!;
  const add = (upload: Omit<ChatUpload, 'space' | 'token'>) => uploads.push({ ...upload, space, token: null });
  const finished = (upload: ChatUpload) => {
    upload.token = `upload-token-${uploads.indexOf(upload) + 1}`;
    return Response.json({ attachmentDataRef: { attachmentUploadToken: upload.token } });
  };
  if (url.searchParams.get('uploadType') === 'multipart') {
    const [, json, file] = Buffer.from(init.body as Uint8Array).toString('latin1').split(`--${headers.get('content-type')!.split('boundary=')[1]}`).map((part) => part.slice(part.indexOf('\r\n\r\n') + 4, -2));
    const bytes = Buffer.from(file!, 'latin1');
    add({ name: (JSON.parse(json!) as { filename: string }).filename, size: bytes.length, bytes });
    return finished(uploads.at(-1)!);
  }
  if (method === 'POST') {
    add({ name: (JSON.parse(String(init.body)) as { filename: string }).filename, size: Number(headers.get('x-upload-content-length')), bytes: Buffer.alloc(0) });
    return new Response(null, { status: 200, headers: { Location: `${url.href}&upload_id=${uploads.length}` } });
  }
  const upload = uploads[Number(url.searchParams.get('upload_id')) - 1];
  const bytes = Buffer.from(init.body as Uint8Array);
  if (upload === undefined || headers.get('content-range') !== `bytes ${upload.bytes.length}-${upload.bytes.length + bytes.length - 1}/${upload.size}`) return Response.json({ error: { code: 400 } }, { status: 400 });
  upload.bytes = Buffer.concat([upload.bytes, bytes]);
  return upload.bytes.length === upload.size ? finished(upload) : new Response(null, { status: 308, headers: { Range: `bytes=0-${upload.bytes.length - 1}` } });
}

function mediaAnswer(file: Uint8Array | null, range: string | null): Response {
  const asked = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
  if (file === null || asked === null) return Response.json({ error: { code: 404 } }, { status: 404 });
  const from = Number(asked[1]);
  const piece = file.slice(from, Number(asked[2]) + 1);
  return new Response(piece, { status: 206, headers: { 'Content-Range': `bytes ${from}-${from + piece.length - 1}/${file.length}` } });
}

export interface ObjectCall {
  /** The object's name, or the account DO's id. A shared file has its 64 hex characters. */
  name: string;
  path: string;
  /** Empty for a call without a JSON body. */
  body: Json;
}

function jsonOf(body: unknown): Json {
  try {
    return JSON.parse(String(body)) as Json;
  } catch {
    return {};
  }
}

interface InstallId {
  name: string;
  toString(): string;
}
const installId = (name: string): InstallId => ({ name, toString: () => name });

export function googleChatWorld(options: { account?: (call: ObjectCall, init: RequestInit) => Response | Promise<Response>; env?: Json; fetch?: typeof fetch } = {}) {
  const clock = { now: NOW };
  const deps: Deps = {
    now: () => clock.now,
    fetch: options.fetch ?? ((async (url: string) => { throw new Error(`unexpected request to ${url}`); }) as unknown as typeof fetch),
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  const accountCalls: ObjectCall[] = [];
  const objectCalls: ObjectCall[] = [];
  const databases = new Map<string, DatabaseSync>();
  const hosts = new Map<string, { fetch(req: Request): Promise<Response> }>();
  /** The objects of shared files: the ids Cloudflare gave out, and what each object keeps. */
  const fileIds = new Set<string>();
  const storages = new Map<string, ReturnType<typeof storageShim>>();
  /** Answers instead of an object when it returns a response; throws like an unreachable one. */
  const intercept: { object: ((call: ObjectCall) => Response | null | Promise<Response | null>) | null } = { object: null };
  const env = {
    ...GOOGLE_CHAT_VALUES,
    ACCOUNT_BASE_URL: 'https://account.test',
    DIRECTORY: {
      idFromString: (hex: string) => {
        if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError('Invalid Durable Object ID');
        return { hex };
      },
      idFromName: () => ({ toString: () => ACCOUNT_A }),
      get: (id: { hex: string }) => ({
        fetch: async (url: string, init: RequestInit) => {
          const call = { name: id.hex, path: new URL(url).pathname, body: JSON.parse(String(init.body)) as Json };
          accountCalls.push(call);
          return options.account ? options.account(call, init) : jsonAnswer(call.path === '/integration-event' ? { delivered: true, label: 'Studio' } : { ok: true });
        },
      }),
    },
    INSTALLS: {
      idFromName: installId,
      newUniqueId: () => {
        const id = randomBytes(32).toString('hex');
        fileIds.add(id);
        return installId(id);
      },
      // Cloudflare refuses every id that it did not give out.
      idFromString: (hex: string) => {
        if (!fileIds.has(hex)) throw new TypeError('Invalid Durable Object ID');
        return installId(hex);
      },
      get: ({ name }: InstallId) => ({
        fetch: async (url: string, init: RequestInit) => {
          const call = { name, path: new URL(url).pathname, body: jsonOf(init.body) };
          objectCalls.push(call);
          return (await intercept.object?.(call)) ?? hostOf(name).fetch(new Request(url, init));
        },
      }),
    },
    ...options.env,
  } as unknown as Env;

  function hostOf(name: string): { fetch(req: Request): Promise<Response> } {
    let host = hosts.get(name);
    if (host === undefined) {
      const db = new DatabaseSync(':memory:');
      databases.set(name, db);
      const storage = storageShim(db);
      const { ctx } = storage;
      storages.set(name, storage);
      host = fileIds.has(name) ? new GoogleChatSharedFileHost(ctx, deps)
        : name.startsWith(`${GOOGLE_CHAT_ROUTE}:`) ? new GoogleChatRouteHost(ctx) : new GoogleChatInstallHost(ctx, env, deps);
      hosts.set(name, host);
    }
    return host;
  }

  async function post(name: string, path: string, body: unknown, caller?: string): Promise<{ status: number; body: Json }> {
    const provider = name.slice(0, name.indexOf(':'));
    const res = await hostOf(name).fetch(new Request(`https://install${path}`, {
      method: 'POST',
      headers: { [HDR_PROVIDER]: provider, ...(caller === undefined ? {} : { [HDR_ACCOUNT_DO]: caller }) },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as Json };
  }

  return {
    clock, deps, env, accountCalls, objectCalls, intercept, post,
    /** The shared files that have an object. */
    files: (): string[] => [...fileIds].filter((id) => databases.has(id)),
    /** Runs `alarm()` of every object as index.ts does; without `all` only where its time has come. */
    async runAlarms({ all = false } = {}): Promise<void> {
      for (const { ctx, alarm } of storages.values()) if (all || (alarm.at !== null && alarm.at <= clock.now)) await endSharedFile(ctx);
    },
    rows: (name: string, table: string): Json[] => (databases.get(name)?.prepare(`SELECT * FROM ${table}`).all() ?? []) as Json[],
    /** Every value stored in every object, as one text. */
    stored: (): string => JSON.stringify([...databases.values()].flatMap((db) =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => db.prepare(`SELECT * FROM ${t.name}`).all())),
    // Bytes as latin1, so that a text in them would be seen.
    (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value)),
    /** Connects `person`, named `personName`, and allows `allow`. */
    async connect(person: string, personName: string, allow: readonly string[] = [], accountDoId = ACCOUNT_A): Promise<void> {
      const body = { accountDoId, environmentId: ENV_1, workspaceId: person, workspaceName: personName, installer: { id: person, name: personName } };
      const installed = await post(`google-chat:${person}`, INSTALL_PATHS.install, body);
      if (installed.status !== 200) throw new Error(`install answered ${installed.status}`);
      if (allow.length > 0) await post(`google-chat:${person}`, INSTALL_PATHS.allowlist, { add: allow.map((id) => ({ id, name: `Person ${id}` })), remove: [] }, accountDoId);
    },
    route: async (route: string): Promise<unknown> => (await post(`${GOOGLE_CHAT_ROUTE}:${route}`, '/route-get', {})).body['install'],
    /** The envelopes sent to an account DO, opened. */
    envelopes: (): Json[] => accountCalls.filter((c) => c.path === '/integration-event')
      .map((c) => JSON.parse(Buffer.from(String(c.body['plaintextB64']), 'base64').toString('utf8')) as Json),
  };
}

export type GoogleChatWorld = ReturnType<typeof googleChatWorld>;

export function person(id: string): Json {
  return { name: `users/${id}`, displayName: `Person ${id}`, type: 'HUMAN' };
}

let messages = 0;
/** A message to the app: a mention in a space, or with `dm` a direct message. Every call is a new message. */
export function messageEvent(from: string, options: { space?: string; dm?: boolean; text?: string; threadReply?: boolean; id?: string } = {}): Json {
  const space = options.space ?? (options.dm ? `DM-${from}` : SPACE);
  return {
    chat: {
      user: person(from),
      eventTime: '2026-12-27T12:00:00Z',
      messagePayload: {
        space: { name: `spaces/${space}`, spaceType: options.dm ? 'DIRECT_MESSAGE' : 'SPACE' },
        message: {
          name: `spaces/${space}/messages/${options.id ?? `m${++messages}`}`,
          sender: person(from),
          argumentText: options.text ?? 'fix the login',
          thread: { name: `spaces/${space}/threads/t_1` },
          threadReply: options.threadReply ?? false,
        },
      },
    },
  };
}

export function clickEvent(from: string, install: string, eventTime = '2026-12-27T12:00:05Z'): Json {
  return {
    commonEventObject: { parameters: { overdeckValue: 'tok_abc', overdeckInstall: install } },
    chat: {
      user: person(from),
      eventTime,
      buttonClickedPayload: { space: { name: `spaces/${SPACE}`, spaceType: 'SPACE' }, message: { name: `spaces/${SPACE}/messages/card`, thread: { name: `spaces/${SPACE}/threads/t_1` } } },
    },
  };
}
