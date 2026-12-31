/**
 * Logic of the Google Chat live check (PAN-7721 WI-1). The CLI is google-chat-live-check.ts and the
 * runbook docs/GOOGLE-CHAT-LIVE-CHECK.md. `fetch`, the clock, the pause and the files are injected.
 *
 * The recorder runs the connect Worker's own functions (D-4), so a pass here is a pass of that code.
 *
 * Rules this module keeps (NFR-1):
 *   - A printed line holds statuses, counts, lengths, and yes or no. It never holds a token, an id, a
 *     name, an address, a message text or Google's error message.
 *   - A body is masked in memory before it is written, and never written when Google did not sign its token.
 */
import type { IntegrationChatCall, IntegrationChatMessage } from '../../packages/contracts/src/connect.ts';
import { INTEGRATION_BODY_MAX_BYTES, INTEGRATION_CHAT_LIMITS } from '../../packages/contracts/src/connect.ts';
import type { GoogleChatInbound } from '../../packages/contracts/src/google-chat.ts';
import { googleChatForwardBody, googleChatThreadKey, readGoogleChatEvent, readGoogleChatLifecycle } from '../../packages/contracts/src/google-chat.ts';
import type { Deps, GoogleChatConfig } from '../../services/connect/src/env.ts';
import { readCapped } from '../../services/connect/src/inbox-intake.ts';
import { GOOGLE_CHAT_PATHS, GOOGLE_PERSON_URL, GOOGLE_TOKEN_URL, googleAuthorizeUrl, readGooglePerson } from '../../services/connect/src/integrations/google-chat-api.ts';
import type { ChatRest } from '../../services/connect/src/integrations/google-chat-rest.ts';
import { accessOf, CHAT_API, CHAT_SCOPE, findDirect, listPeople, postMessage, updateMessage } from '../../services/connect/src/integrations/google-chat-rest.ts';
import { startUpload, uploadPiece } from '../../services/connect/src/integrations/google-chat-upload.ts';
import { GOOGLE_CERTS_URL, googleJson, verifyGoogleBearer } from '../../services/connect/src/integrations/google-id-token.ts';
import { base64UrlToBytes } from '../../services/connect/src/push/jwt.ts';
import { GoogleTokenCache } from '../../services/connect/src/push/service-account.ts';

type Json = Record<string, unknown>;

export interface Step {
  readonly ok: boolean;
  readonly name: string;
  readonly detail: string;
}

/** `ok   <step>` or `FAILED <step>: <detail>`, like linear-live-check.mjs, with the detail after an ok step too. */
export function stepLine(step: Step): string {
  if (!step.ok) return `FAILED ${step.name}: ${step.detail}`;
  return step.detail === '' ? `ok   ${step.name}` : `ok   ${step.name} (${step.detail})`;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function field(value: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), value);
}
const yesNo = (value: boolean): string => (value ? 'yes' : 'no');
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

// ── health ──────────────────────────────────────────────────────────────────────────────────────

export interface HealthOptions {
  readonly expect: 'dark' | 'live';
  /** Origins without a trailing slash. */
  readonly connect: string;
  readonly account: string;
  readonly fetch: typeof fetch;
}

/** Four requests without a secret, each sent once. */
export async function checkHealth({ expect, connect, account, fetch }: HealthOptions): Promise<Step[]> {
  const live = expect === 'live';
  const steps: Step[] = [];
  const step = async (name: string, url: string, init: RequestInit, judge: (status: number, text: string) => Omit<Step, 'name'>): Promise<void> => {
    try {
      const res = await fetch(url, { ...init, redirect: 'manual' });
      steps.push({ name, ...judge(res.status, await res.text()) });
    } catch {
      steps.push({ name, ok: false, detail: 'unreachable' });
    }
  };
  const status = (want: number, code: string | null) => (got: number, text: string): Omit<Step, 'name'> => {
    const ok = got === want && (code === null || text.includes(`"${code}"`));
    const reason = code === null ? '' : ` ${code}`;
    return { ok, detail: ok ? `HTTP ${got}${reason}` : `HTTP ${got}, expected ${want}${reason}` };
  };

  await step('healthz', `${connect}/healthz`, {}, (got, text) => {
    let value: unknown;
    try {
      value = field(JSON.parse(text), 'googleChat');
    } catch {
      // Reported as missing.
    }
    return { ok: got === 200 && value === live, detail: `HTTP ${got}, googleChat ${typeof value === 'boolean' ? value : 'missing'}` };
  });
  await step('install', `${connect}${GOOGLE_CHAT_PATHS.install}`, {}, live ? status(400, null) : status(503, 'google_chat_not_configured'));
  await step('events-without-token', `${connect}${GOOGLE_CHAT_PATHS.events}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    live ? status(401, 'bad_token') : status(503, 'google_chat_not_configured'));
  // The account Worker checks redirect_uri before state, so the parameter it names tells its age.
  await step('account-owner-check', `${account}/auth/connect-install?redirect_uri=${encodeURIComponent(`${connect}/i/google-chat/owner`)}`, {}, (got, text) => {
    const named = /missing (redirect_uri|state) parameter/.exec(text)?.[1] ?? 'no parameter';
    const old = named === 'redirect_uri' ? ': this account Worker does not know Google Chat' : '';
    return { ok: got === 400 && named === 'state', detail: `HTTP ${got} names ${named}${old}` };
  });
  return steps;
}

// ── Masking ─────────────────────────────────────────────────────────────────────────────────────

const ENUM_KEYS: ReadonlySet<string> = new Set(['type', 'spaceType', 'hostApp', 'platform', 'spaceThreadingState', 'messageHistoryState', 'source']);
const ENUM_VALUE = /^[A-Z][A-Z0-9_]*$/;
const TIME_VALUE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const RESOURCE_WORDS: ReadonlySet<string> = new Set(['users', 'spaces', 'threads', 'messages']);
const RESOURCE_NAME = /^(?:users|spaces)\/[^\s/]+(?:\/[^\s/]+)*$/;
const LINK = /^[a-z][a-z0-9+.-]*:\/\//i;
const MAX_TRIES = 50;
const MIME_TYPE = /^[a-z]+\/[a-z0-9.+-]{1,80}$/;
const MAX_FILES = 5;

/**
 * Masks bodies, by an allowlist: every string that is not named here becomes a stand-in. One masker
 * gives one input the same stand-in every time, so ids still match each other. The stand-ins are
 * random and not a digest, so nobody can test a guessed name against a recorded body.
 */
export function createMasker(randomBytes: (n: number) => Uint8Array): (body: unknown) => unknown {
  const standIns = new Map<string, string>();
  const used = new Set<string>();

  function drawn(piece: string): string {
    const bytes = randomBytes(piece.length);
    return Array.from({ length: piece.length }, (_, i) => {
      const char = piece[i]!;
      if (/[0-9]/.test(char)) return String(bytes[i]! % 10);
      // Punctuation and spaces stay. Other scripts and emoji become letters, because they can be a whole message.
      return /[A-Za-z]/.test(char) || char > '\u007e' ? String.fromCharCode(97 + (bytes[i]! % 26)) : char;
    }).join('');
  }

  function maskPiece(piece: string): string {
    const known = standIns.get(piece);
    if (known !== undefined) return known;
    let standIn = drawn(piece);
    // Two people must not become one. A very short piece can run out of free stand-ins.
    for (let i = 0; i < MAX_TRIES && (standIn === piece || used.has(standIn)); i++) standIn = drawn(piece);
    standIns.set(piece, standIn);
    used.add(standIn);
    return standIn;
  }

  function maskString(key: string, value: string): string {
    if (ENUM_KEYS.has(key) && ENUM_VALUE.test(value)) return value;
    if (key.endsWith('Time') && TIME_VALUE.test(value)) return value;
    if (LINK.test(value)) return 'https://example.com/x';
    const resource = RESOURCE_NAME.test(value);
    return value.split('/').map((part, i) => (resource && i % 2 === 0 && RESOURCE_WORDS.has(part) ? part : part.split('.').map(maskPiece).join('.'))).join('/');
  }

  function mask(key: string, value: unknown): unknown {
    if (key === 'authorizationEventObject') return {};
    if (typeof value === 'string') return maskString(key, value);
    if (Array.isArray(value)) return value.map((entry) => mask(key, entry));
    return isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, mask(name, entry)])) : value;
  }
  return (body) => mask('', body);
}

// ── Google's token (F1) ─────────────────────────────────────────────────────────────────────────

interface TokenReport {
  /** A key of the key set that the Worker uses signed it. */
  readonly signed: boolean;
  readonly detail: string;
}

/** Why the Worker's check refused a token: the claims that differ, and never a claim's value except `iss`. */
async function reportToken(req: Request, expected: { audience: string; email: string }, deps: Deps): Promise<TokenReport> {
  const [head = '', body = '', signature = ''] = (req.headers.get('Authorization') ?? '').replace(/^Bearer /i, '').split('.');
  let header: unknown;
  let claims: unknown;
  try {
    [header, claims] = [head, body].map((part) => JSON.parse(new TextDecoder().decode(base64UrlToBytes(part))) as unknown);
  } catch {
    // Reported below.
  }
  if (!isObject(header) || !isObject(claims)) return { signed: false, detail: 'no readable token' };

  const { keyFound, signed } = await signedByGoogle(header, `${head}.${body}`, signature, deps);
  const { iss, aud, email, email_verified: verified, exp, iat } = claims;
  const now = deps.now() / 1000;
  const facts = [
    `signed by Google ${yesNo(signed)}`,
    `key found ${yesNo(keyFound)}`,
    `iss ${typeof iss === 'string' && /^[\w.:/@-]{1,100}$/.test(iss) ? iss : 'unreadable'}`,
    `aud ${aud === expected.audience ? 'equal' : `not equal, ${kindOf(aud)}`}`,
    `email ${email === expected.email ? 'equal' : `not equal, ${kindOf(email)}`}`,
    `email_verified ${typeof verified === 'boolean' ? verified : kindOf(verified)}`,
    `expired ${yesNo(typeof exp !== 'number' || exp <= now)}`,
    `iat ${typeof iat === 'number' ? `${Math.round(now - iat)} s old` : 'missing'}`,
  ];
  return { signed, detail: facts.join(', ') };
}

function kindOf(value: unknown): string {
  if (value === undefined) return 'missing';
  if (Array.isArray(value)) return 'a list';
  if (typeof value !== 'string') return `a ${typeof value}`;
  if (LINK.test(value)) return 'an address';
  return /^\d+$/.test(value) ? 'digits' : 'a text';
}

async function signedByGoogle(header: Json, input: string, signature: string, deps: Deps): Promise<{ keyFound: boolean; signed: boolean }> {
  try {
    const { body } = await googleJson(deps, GOOGLE_CERTS_URL);
    const keys = field(body, 'keys');
    const jwk = Array.isArray(keys) && typeof header['kid'] === 'string' ? (keys as unknown[]).find((key) => field(key, 'kid') === header['kid']) : undefined;
    if (!isObject(jwk)) return { keyFound: false, signed: false };
    if (header['alg'] !== 'RS256') return { keyFound: true, signed: false };
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: String(jwk['n']), e: String(jwk['e']) }, algorithm, false, ['verify']);
    return { keyFound: true, signed: await crypto.subtle.verify(algorithm.name, key, base64UrlToBytes(signature), new TextEncoder().encode(input)) };
  } catch {
    return { keyFound: false, signed: false };
  }
}

// ── Google's answers, seen beside the Worker's code ─────────────────────────────────────────────

interface Seen {
  readonly status: number;
  readonly body: unknown;
}

interface Watched {
  readonly deps: Deps;
  /** The last answer from an address that starts with `prefix`. */
  last(prefix: string): Seen | null;
  clear(): void;
  /** While set, a post gets another `requestId` than the Worker's, so that Google sees a repeated `messageId` only (C2). */
  otherRequestId: boolean;
}

/** One `deps` for good: the Worker keeps its access token per `deps`. */
function watch(deps: Deps): Watched {
  let seen: Array<Seen & { url: string }> = [];
  const watched: Watched = {
    otherRequestId: false,
    last: (prefix) => seen.filter((answer) => answer.url.startsWith(prefix)).at(-1) ?? null,
    clear: () => void (seen = []),
    deps: {
      ...deps,
      fetch: (async (input: string, init?: RequestInit) => {
        const url = watched.otherRequestId ? input.replace(/([?&]requestId=)/, '$1again-') : input;
        const res = await deps.fetch(url, init);
        seen.push({ url, status: res.status, body: await res.clone().json().catch(() => null) });
        return res;
      }) as typeof fetch,
    },
  };
  return watched;
}

/** `HTTP 403 PERMISSION_DENIED`. */
function statusDetail(seen: Seen | null): string {
  if (seen === null) return 'no answer from the Chat API';
  const status = field(seen.body, 'error', 'status');
  return `HTTP ${seen.status}${typeof status === 'string' && ENUM_VALUE.test(status) ? ` ${status}` : ''}`;
}

/** `HTTP 403 PERMISSION_DENIED, domain googleapis.com`: the parts of Google's error that hold no data. */
function answerDetail(seen: Seen | null): string {
  if (seen === null) return statusDetail(seen);
  const error = field(seen.body, 'error');
  const details = field(error, 'details');
  const domain = (Array.isArray(details) ? (details as unknown[]) : []).map((detail) => field(detail, 'domain')).find((value) => typeof value === 'string');
  return [
    statusDetail(seen),
    ...(error === undefined ? [] : [`domain ${typeof domain === 'string' && /^[a-z.]{1,60}$/.test(domain) ? domain : 'none'}`]),
  ].join(', ');
}

type Outcome = Awaited<ReturnType<typeof postMessage>> | Awaited<ReturnType<typeof updateMessage>>;
const outcomeOf = (result: Outcome): string => (result.ok ? 'the Worker says ok' : `the Worker says ${result.reason}`);

const text = (value: string): IntegrationChatMessage => ({ kind: 'text', text: value });
const post = (space: string, thread: string | null, postId: string, message: IntegrationChatMessage, viewer: string | null = null): Extract<IntegrationChatCall, { op: 'post' }> =>
  ({ op: 'post', postId, space, thread, viewer, message });

/** C3, first half: while the project's Chat API is off, a post must read as our own trouble and not as a lost space. */
export async function probeOff(options: { config: GoogleChatConfig; publicBaseUrl: string; space: string; deps: Deps }): Promise<Step> {
  const watched = watch(options.deps);
  const rest: ChatRest = { deps: watched.deps, account: options.config.serviceAccount, publicBaseUrl: options.publicBaseUrl, workspaceId: '1' };
  const result = await postMessage(rest, post(options.space, null, 'probe-off', text('Overdeck probe.')));
  const seen = watched.last(CHAT_API);
  return { name: 'post-while-api-off', ok: seen?.status === 403 && !result.ok && result.reason === 'unavailable', detail: `${answerDetail(seen)}; ${outcomeOf(result)}` };
}

// ── upload ──────────────────────────────────────────────────────────────────────────────────────

export const UPLOAD_DEFAULT_BYTES = 300 * 1_024;
const UPLOAD_NAME = 'overdeck-probe.patch';

/** A text that looks like a patch, of exactly `size` bytes. */
function madeUpPatch(size: number): Uint8Array {
  const head = '--- a/overdeck-probe.txt\n+++ b/overdeck-probe.txt\n@@ -0,0 +1 @@\n';
  const line = '+This line fills a test file of Overdeck.\n';
  return new TextEncoder().encode((head + line.repeat(Math.ceil(size / line.length))).slice(0, size));
}

/**
 * PAN-8250 CP-1: does Google take a file of the app in this space? First as the Worker sends it, with its
 * own functions, and then with the `multipart` upload, which only Google's guide shows and the Worker does
 * not have. Each posts its file. A line holds which request failed, and Google's status.
 */
export async function checkUpload(options: { config: GoogleChatConfig; space: string; size: number; deps: Deps; wait: (ms: number) => Promise<void> }): Promise<Step[]> {
  const { space, size, wait } = options;
  const watched = watch(options.deps);
  const rest: ChatRest = { deps: watched.deps, account: options.config.serviceAccount, publicBaseUrl: 'https://probe.invalid', workspaceId: '1' };
  const bytes = madeUpPatch(size);
  // An id of an earlier run would answer with that run's message.
  const run = Array.from(options.deps.randomBytes(8), (byte) => byte.toString(16).padStart(2, '0')).join('');

  const resumable = async (): Promise<string | null> => {
    const started = await startUpload(rest, { space, name: UPLOAD_NAME, size });
    if (!started.ok) return null;
    const { uploadPieceBytes } = INTEGRATION_CHAT_LIMITS;
    for (let offset = 0; offset < size; offset += uploadPieceBytes) {
      const sent = await uploadPiece(rest, started.session, { offset, size, bytes: bytes.slice(offset, offset + uploadPieceBytes) });
      if (!sent.ok) return null;
      if (sent.token !== null) return sent.token;
    }
    return null;
  };
  const multipart = async (): Promise<string | null> => {
    const access = await accessOf(rest);
    if (access === null) return null;
    const boundary = `overdeck-${run}`;
    const part = (type: string): string => `--${boundary}\r\nContent-Type: ${type}\r\n\r\n`;
    const body = new Blob([part('application/json; charset=UTF-8'), JSON.stringify({ filename: UPLOAD_NAME }), '\r\n', part('application/octet-stream'), bytes, `\r\n--${boundary}--\r\n`]);
    const res = await watched.deps.fetch(new URL(`/upload/v1/spaces/${space}/attachments:upload?uploadType=multipart`, CHAT_API).href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: new Uint8Array(await body.arrayBuffer()),
      redirect: 'manual',
    });
    const token = res.status === 200 ? field(await res.json(), 'attachmentDataRef', 'attachmentUploadToken') : null;
    return typeof token === 'string' ? token : null;
  };

  const steps: Step[] = [];
  for (const [name, upload] of [['resumable', resumable], ['multipart', multipart]] as const) {
    watched.clear();
    const token = await upload().catch(() => null);
    if (token === null) {
      steps.push({ name: `upload-${name}`, ok: false, detail: `the upload: ${statusDetail(watched.last('https://'))}` });
      continue;
    }
    watched.clear();
    const posted = await postMessage(rest, { op: 'post', postId: `${name}-${run}`, space, thread: null, viewer: null, message: { kind: 'attachment', token } });
    steps.push({ name: `upload-${name}`, ok: posted.ok, detail: posted.ok ? '' : `the post: ${statusDetail(watched.last(CHAT_API))}` });
    await wait(WRITE_PAUSE_MS);
  }
  return steps;
}

// ── The recorder ────────────────────────────────────────────────────────────────────────────────

/** Google Chat's quota is one write per second and space. */
const WRITE_PAUSE_MS = 1_200;
const SIZES = [4_000, 4_097, 8_000, 16_000, 31_000] as const;
const CARD_TEXT = 'Is 1 < 2 & 3 > 2?\nA new line.\n\u00a0\u00a0Two spaces before this.';
const THREAD_KEY_LIMIT = 64;

export interface RecorderOptions {
  readonly config: GoogleChatConfig;
  /** The tunnel's address, without a trailing slash. */
  readonly publicBaseUrl: string;
  readonly deps: Deps;
  readonly wait: (ms: number) => Promise<void>;
  readonly print: (step: Step) => void;
  /** Stores one masked body. */
  readonly write: (name: string, content: string) => Promise<void>;
}

export interface Recorder {
  /** Google's sign-in page for the probe app. */
  readonly startUrl: string;
  handle(req: Request): Promise<Response>;
  /** Resolves when the posts that events started are done. */
  idle(): Promise<void>;
}

const say = (message: Json): Response => Response.json({ hostAppDataAction: { chatDataAction: { createMessageAction: { message } } } });
const recorded = (): Response => say({ text: 'Recorded.' });

export function createRecorder({ config, publicBaseUrl, deps, wait, print, write }: RecorderOptions): Recorder {
  const mask = createMasker(deps.randomBytes);
  // The public address: people sign in with their own browser, never through a localhost link.
  const redirectUri = `${publicBaseUrl}/callback`;
  const signInState = Array.from(deps.randomBytes(16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const chat = watch(deps);
  const tokens = new GoogleTokenCache(CHAT_SCOPE, 'chat');
  const expected = { audience: `${publicBaseUrl}${GOOGLE_CHAT_PATHS.events}`, email: config.senderEmail };

  let count = 0;
  let longestKey = 0;
  let failedOnce: { eventTime: unknown; eventId: string; at: number } | null = null;
  let posting = Promise.resolve();
  const peopleSeen = new Set<string>();
  /** The space of each card, by its button's value, for C6. */
  const cardSpaces = new Map<string, string>();

  const report = (name: string, ok: boolean, detail: string): void => print({ name, ok, detail });
  /** One place after the other: `chat` keeps the answers of one call. */
  const later = (work: () => Promise<void>): void => {
    posting = posting.then(work).catch(() => report('probe', false, 'stopped by an unexpected error'));
  };

  async function events(req: Request): Promise<Response> {
    const bearer = await verifyGoogleBearer(req, expected, deps);
    const token = await reportToken(req, expected, deps);
    report('token', bearer === 'ok', `${bearer}: ${token.detail}`);
    if (bearer !== 'ok' && !token.signed) return Response.json({ error: bearer }, { status: bearer === 'bad_token' ? 401 : 503 });

    const read = await readCapped(req, INTEGRATION_BODY_MAX_BYTES);
    let body: unknown;
    try {
      body = read.ok ? JSON.parse(new TextDecoder().decode(read.body)) : undefined;
    } catch {
      // Reported below.
    }
    if (!isObject(body)) {
      report('body', false, read.ok ? 'not a JSON object' : 'over the size limit');
      return Response.json({ error: 'bad_body' }, { status: 400 });
    }
    const event = readGoogleChatEvent(body);
    const lifecycle = readGoogleChatLifecycle(body);
    await store(body, event, lifecycle?.kind ?? event?.source ?? 'unread');
    // A Google token for somebody else's address can be recorded, but it must not start posts.
    if (bearer !== 'ok') return recorded();

    if (lifecycle?.kind === 'removed') {
      later(() => postAfterRemoval(lifecycle.space));
      return Response.json({});
    }
    if (lifecycle !== null) return lifecycle.byMention ? Response.json({}) : recorded();
    if (event === null) return recorded();
    const files = filesOf(body);
    if (files.length > 0) later(() => tryFiles(files));
    return answer(body, event);
  }

  async function store(body: Json, event: GoogleChatInbound | null, kind: string): Promise<void> {
    const name = `${String(++count).padStart(2, '0')}-${kind}`;
    const masked = mask(body);
    await write(`${name}.json`, `${JSON.stringify(masked, null, 2)}\n`);

    const payload = Object.entries(isObject(body['chat']) ? body['chat'] : {}).find(([key]) => key.endsWith('Payload'));
    const message = field(payload?.[1], 'message');
    const space = idOf(field(payload?.[1], 'space', 'name'));
    const thread = idOf(field(message, 'thread', 'name'));
    const facts = [`payload ${payload?.[0] ?? 'none'}`];
    let ok = true;
    if (space !== null) {
      // Not googleChatThreadKey: that one answers null exactly when the key is too long.
      const length = `${space.length}-${space}-${thread ?? ''}`.length;
      longestKey = Math.max(longestKey, length);
      ok = length <= THREAD_KEY_LIMIT;
      facts.push(`space id ${space.length}, thread id ${thread?.length ?? 'none'}, key ${length} of ${THREAD_KEY_LIMIT}, longest ${longestKey}`);
    }
    if (kind === 'unread') {
      report(`event ${name}`, false, `the Worker's reader does not accept it; ${facts.join(', ')}`);
      return;
    }
    if (event !== null) {
      peopleSeen.add(event.actorId);
      const reply = field(message, 'threadReply');
      const forwarded = googleChatForwardBody(body);
      const readsSame = forwarded !== null && JSON.stringify(readGoogleChatEvent(JSON.parse(forwarded))) === JSON.stringify(event);
      const maskedReads = readGoogleChatEvent(masked) !== null;
      ok &&= readsSame && maskedReads;
      facts.push(
        `direct ${yesNo(event.direct)}`,
        `threadReply ${typeof reply === 'boolean' ? reply : 'missing'}`,
        `eventTime ${typeof field(body, 'chat', 'eventTime') === 'string' ? 'given' : 'missing'}`,
        `quote ${yesNo(event.quote !== null)}, quoted text ${yesNo((event.quote?.text ?? null) !== null)}`,
        `forwarded body reads the same ${yesNo(readsSame)}`,
        `masked body reads ${yesNo(maskedReads)}`,
      );
      const card = event.source === 'action' ? cardSpaces.get(event.text.split('\n')[0]!) : undefined;
      if (event.source === 'action') facts.push(`typed text ${yesNo(event.text.includes('\n'))}`, `same space as the card ${card === undefined ? 'unknown' : yesNo(card === event.space)}`);
    }
    report(`event ${name}`, ok, facts.join(', '));
  }

  /** PAN-7880: what Google says about a message's pictures and files, and whether the app may read them. Only a file's kind and size are printed. */
  async function tryFiles(files: readonly unknown[]): Promise<void> {
    report('files', true, `${files.length} in the message`);
    const access = await tokens.get(config.serviceAccount, deps.fetch, deps.now());
    for (const [i, file] of files.slice(0, MAX_FILES).entries()) {
      const [source, type, media] = [field(file, 'source'), field(file, 'contentType'), field(file, 'attachmentDataRef', 'resourceName')];
      const facts = [
        `source ${typeof source === 'string' && ENUM_VALUE.test(source) ? source : 'missing'}`,
        `type ${typeof type === 'string' && MIME_TYPE.test(type) ? type : 'missing'}`,
        `media name ${yesNo(typeof media === 'string')}, Drive file ${yesNo(field(file, 'driveDataRef') !== undefined)}`,
      ];
      let ok = false;
      if (!access.ok) facts.push('no app token');
      else if (typeof media === 'string') {
        const path = media.split('/').map(encodeURIComponent).join('/');
        try {
          // The first KiB proves the access; the file itself is not taken.
          const res = await deps.fetch(`${CHAT_API}media/${path}?alt=media`, { headers: { Authorization: `Bearer ${access.token}`, Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(15_000) });
          await res.body?.cancel();
          ok = res.ok;
          facts.push(`download as the app HTTP ${res.status}, size ${/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 'unknown'}`);
        } catch {
          facts.push('download unreachable');
        }
      }
      report(`file-${i + 1}`, ok, facts.join(', '));
    }
  }

  /** The first word chooses. On a click it is the first word that the person typed below the card. */
  function answer(body: Json, event: GoogleChatInbound): Response {
    const written = event.source === 'action' ? event.text.split('\n').slice(1).join('\n') : event.text;
    switch (written.trim().split(/\s+/)[0]!.toLowerCase()) {
      case 'retry':
        return retry(field(body, 'chat', 'eventTime'), event.eventId);
      case 'private':
        return say({ text: 'Recorded. Only you should see this.', privateMessageViewer: { name: `users/${event.actorId}` } });
      case 'probe':
        later(() => probe(event));
        return recorded();
      default:
        return recorded();
    }
  }

  /** F6: the first delivery fails, the next one is compared with it. */
  function retry(eventTime: unknown, eventId: string): Response {
    const now = deps.now();
    if (failedOnce === null) {
      failedOnce = { eventTime, eventId, at: now };
      report('retry-first', true, 'answered 500');
      return Response.json({ error: 'failed_on_purpose' }, { status: 500 });
    }
    const [sameTime, sameId] = [failedOnce.eventTime === eventTime, failedOnce.eventId === eventId];
    report('retry-second', sameTime && sameId, `eventTime ${sameTime ? 'same' : 'different'}, event id ${sameId ? 'same' : 'different'}, after ${Math.round((now - failedOnce.at) / 1000)} s`);
    failedOnce = null;
    return recorded();
  }

  /** C3, second half: after the app left, a 403 or 404 must read as a lost space. */
  async function postAfterRemoval(space: string): Promise<void> {
    chat.clear();
    const result = await postMessage(restFor('1'), post(space, null, `left-${deps.now().toString(36)}`, text('Overdeck probe.')));
    report('post-after-removal', !result.ok && (result.reason === 'gone' || result.reason === 'missing'), `${answerDetail(chat.last(CHAT_API))}; ${outcomeOf(result)}`);
  }

  const restFor = (workspaceId: string): ChatRest => ({ deps: chat.deps, account: config.serviceAccount, publicBaseUrl, workspaceId });

  /** F8 and C1 to C5 in the place of one message. */
  async function probe(event: GoogleChatInbound): Promise<void> {
    const { space, thread, actorId, direct } = event;
    const rest = restFor(actorId);
    // Not a count: after a restart, Google would answer an old name with the old message.
    const run = deps.now().toString(36);
    const buttons = { normal: `normal-${run}`, private: `private-${run}` };
    const write = async (name: string, call: () => Promise<Outcome>, judge: (result: Outcome, seen: Seen | null) => { ok: boolean; more?: string }): Promise<void> => {
      await wait(WRITE_PAUSE_MS);
      chat.clear();
      const result = await call();
      const seen = chat.last(CHAT_API);
      const { ok, more } = judge(result, seen);
      report(name, ok, [answerDetail(seen), outcomeOf(result), ...(more === undefined ? [] : [more])].join('; '));
    };
    const plainOk = (result: Outcome): { ok: boolean } => ({ ok: result.ok });
    report('probe', true, direct ? 'in a direct message' : 'in a space');

    for (const size of SIZES) {
      await write(`size-${size}`, () => postMessage(rest, post(space, thread, `size-${run}-${size}`, text('x'.repeat(size)))), (result, seen) => {
        const kept = field(seen?.body, 'text');
        return { ok: result.ok && kept === 'x'.repeat(size), more: `Google kept ${typeof kept === 'string' ? byteLength(kept) : 0} bytes` };
      });
    }
    await write('reply-in-thread', () => postMessage(rest, post(space, thread, `reply-${run}`, text('A reply in the thread.'))), (result) => ({
      ok: result.ok && 'thread' in result && result.thread === thread,
      more: `same thread ${yesNo(result.ok && 'thread' in result && result.thread === thread)}`,
    }));

    const again = post(space, thread, `again-${run}`, text('This must appear once.'));
    let first: unknown;
    await write('message-id-first', () => postMessage(rest, again), (result, seen) => {
      first = field(seen?.body, 'name');
      return { ok: result.ok };
    });
    // What a machine's retry sends: the same request again.
    await write('same-request-again', () => postMessage(rest, again), (result, seen) => {
      const same = first !== undefined && field(seen?.body, 'name') === first;
      return { ok: result.ok && same, more: `same message ${yesNo(same)}` };
    });
    chat.otherRequestId = true;
    try {
      await write('message-id-again', () => postMessage(rest, again), (result, seen) => ({ ok: result.ok && seen?.status === 409 && field(seen.body, 'error', 'status') === 'ALREADY_EXISTS' }));
    } finally {
      chat.otherRequestId = false;
    }

    const card = (title: string, value: string): IntegrationChatMessage =>
      ({ kind: 'card', card: { title, text: CARD_TEXT, buttons: [{ label: 'Send', value }], input: { label: 'Your words' } } });
    cardSpaces.set(buttons.normal, space);
    await write('card', () => postMessage(rest, post(space, thread, `card-${run}`, card('Normal card', buttons.normal))), plainOk);
    // Overdeck posts a private card only in a space (PAN-7719).
    const viewer = direct ? null : actorId;
    if (viewer !== null) {
      cardSpaces.set(buttons.private, space);
      await write('private-card', () => postMessage(rest, post(space, thread, `private-${run}`, card('Private card', buttons.private), viewer)), plainOk);
    }
    const changing = `change-${run}`;
    await write('change-post', () => postMessage(rest, post(space, thread, changing, card('Before the change', buttons.normal), viewer)), plainOk);
    await write('change-card', () => updateMessage(rest, { op: 'update', postId: changing, space, message: card('After the change', buttons.normal) }), plainOk);
    await write('change-card-to-text', () => updateMessage(rest, { op: 'update', postId: changing, space, message: text('The card is gone.') }), (result, seen) => {
      const cards = field(seen?.body, 'cardsV2');
      const left = Array.isArray(cards) ? cards.length : 0;
      return { ok: result.ok && left === 0, more: `cards left ${left}` };
    });

    const people = await listPeople(rest, space, null);
    report('people', people.ok, people.ok ? `${people.people.length} people, the writer is one of them ${yesNo(people.people.some((one) => one.id === actorId))}` : people.reason);
    const found = await findDirect(rest, actorId);
    const matches = found.ok && direct ? `, this space ${yesNo(found.space === space)}` : '';
    // A person who never wrote to the app has no direct messages with it.
    report('find-direct', found.ok ? !direct || found.space === space : !direct && found.reason === 'missing', `${found.ok ? 'found' : found.reason}${matches}`);
    report('probe-done', true, 'take the picture of the cards and click them');
  }

  /** F2 and F7: finishes a sign-in with the Worker's function and compares the ids. */
  async function callback(url: URL): Promise<Response> {
    const page = (status: number, message: string): Response => new Response(`${message}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (url.searchParams.get('state') !== signInState) return page(400, 'This is not the sign-in of this recorder.');
    const code = url.searchParams.get('code');
    if (code === null) {
      const error = url.searchParams.get('error') ?? '';
      report('sign-in', false, `Google answered ${/^[a-z_]{1,40}$/.test(error) ? error : 'no code'}`);
      return page(200, 'Google did not sign you in. The terminal has the result.');
    }
    const watched = watch(deps);
    const person = await readGooglePerson(watched.deps, config, code, redirectUri);
    report('sign-in', person.ok, person.ok ? 'Google let this person in' : person.error);
    const profile = watched.last(GOOGLE_PERSON_URL)?.body;
    const names = field(profile, 'names');
    const sources = (Array.isArray(names) ? (names as unknown[]) : []).map((name) => field(name, 'metadata', 'source'));
    const candidates: Array<[string, unknown]> = [
      ['resourceName', person.ok ? person.id : undefined],
      ['PROFILE source', field(sources.find((source) => field(source, 'type') === 'PROFILE'), 'id')],
      ['sub', subjectOf(field(watched.last(GOOGLE_TOKEN_URL)?.body, 'id_token'))],
    ];
    const facts = candidates.map(([name, id]) => `${name} ${typeof id !== 'string' ? 'missing' : peopleSeen.has(id) ? 'matches' : 'does not match'}`);
    report('person-id', person.ok && peopleSeen.has(person.id), `${facts.join(', ')}; people seen in Chat ${peopleSeen.size}`);
    return page(200, 'Done. The terminal has the result. You can close this page.');
  }

  return {
    startUrl: googleAuthorizeUrl(config, redirectUri, signInState),
    idle: async () => posting,
    async handle(req) {
      const url = new URL(req.url);
      const route = `${req.method} ${url.pathname}`;
      try {
        if (route === `POST ${GOOGLE_CHAT_PATHS.events}`) return await events(req);
        if (route === 'GET /callback') return await callback(url);
      } catch {
        report('request', false, 'stopped by an unexpected error');
        return Response.json({ error: 'internal_error' }, { status: 500 });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    },
  };
}

/** The last segment of a resource name. */
function idOf(name: unknown): string | null {
  return typeof name === 'string' && name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : null;
}

/** The files of a message, under either spelling. */
function filesOf(body: Json): readonly unknown[] {
  const message = field(body, 'chat', 'messagePayload', 'message');
  const files = field(message, 'attachment') ?? field(message, 'attachments');
  return Array.isArray(files) ? files : [];
}

function subjectOf(idToken: unknown): unknown {
  try {
    return field(JSON.parse(new TextDecoder().decode(base64UrlToBytes(String(idToken).split('.')[1] ?? ''))), 'sub');
  } catch {
    return undefined;
  }
}

/** True for an id that a call can name. */
export function isSpaceId(value: string): boolean {
  return googleChatThreadKey(value, null) !== null;
}
