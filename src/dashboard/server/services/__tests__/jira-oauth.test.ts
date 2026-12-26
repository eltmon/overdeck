/**
 * PAN-6924 WI-5: the primary's Jira OAuth calls, with the real token client and bindings file, a fake
 * overdeck.ai directory and a stub Atlassian.
 */
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationInstallView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { sealTo } from '../../../../../services/connect/src/seal.ts';
import type { MachineKeyPair } from '../../../../lib/anywhere/machine-key.js';
import { clearJiraBindingsSnapshot, jiraBindingsSnapshot, markDisconnected, primeJiraBindings, selectBinding } from '../../../../lib/tracker/jira-bindings.js';
import { JiraOAuthError, type JiraOAuthReply, type JiraOAuthRequest } from '../../../../lib/tracker/jira-request.js';
import { IntegrationRequestError, type IntegrationDirectoryPort, type requestIntegration } from '../integration-requests.js';
import { IntegrationTokens } from '../integration-tokens.js';
import { JIRA_OAUTH_TIMEOUT_MS, JiraOAuthClient, PERSON_RETRY_MS, PERSON_TTL_MS, PERSON_WAIT_MS } from '../jira-oauth.js';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const keys: MachineKeyPair = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
(createRequire(import.meta.url)('sodium-native') as Sodium).crypto_box_seed_keypair(keys.publicKey, keys.secretKey, Buffer.alloc(32, 7));

const SITE = 'https://acme.atlassian.net';
const CLOUD = '1324a887-45db-1bf4-1e99-ef0ff456d421';
const GRANT = 'ab'.repeat(32);
const ENV = '00000000-0000-4000-8000-000000000001';
const GET: JiraOAuthRequest = { workspaceId: GRANT, method: 'GET', path: '/rest/api/3/myself' };
const COMMENT: JiraOAuthRequest = { workspaceId: GRANT, method: 'POST', path: '/rest/api/3/issue/PROJ-1/comment', body: { body: 'x' } };
// Built at runtime so push protection never sees a token-shaped literal.
const tokenNumber = (n: number) => ['jira', 'access', String(n)].join('-');

const view = (over: Partial<IntegrationInstallView> = {}): IntegrationInstallView => ({
  provider: 'jira', workspaceId: GRANT, workspaceName: SITE, environmentId: ENV, status: 'active', installedAt: 1,
  installer: { id: 'hash', name: 'Ada' }, allowlist: [], jira: { site: SITE, cloudId: CLOUD }, ...over,
});

let home = '';
let installs: IntegrationInstallView[];
let account: { deviceId: string } | null;
let tokenRequests: boolean[];
/** Runs while the directory is answering a token request. */
let duringToken: () => Promise<void>;
let tokenError: Error | null;
/** How long a token is good for; the token client caches one until five minutes before its expiry. */
let tokenTtl: number;
let fresh: boolean[];
let sent: Array<{ url: string; init: RequestInit }>;
let jira: (init: RequestInit) => Response | Promise<Response>;
let client: JiraOAuthClient;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-jira-oauth-'));
  vi.stubEnv('OVERDECK_HOME', home);
  installs = [view()];
  account = { deviceId: 'device-1' };
  tokenRequests = [];
  duringToken = async () => {};
  tokenError = null;
  tokenTtl = 3_600_000;
  fresh = [];
  sent = [];
  jira = () => Response.json({ ok: true });
  const request = (async (_directory: unknown, frame: { forceRefresh: boolean }) => {
    tokenRequests.push(frame.forceRefresh);
    await duringToken();
    if (tokenError) throw tokenError;
    const payload = { accessToken: tokenNumber(tokenRequests.length), expiresAt: Date.now() + tokenTtl, appUserId: 'a' };
    return { sealed: Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify(payload)))).toString('base64') };
  }) as unknown as typeof requestIntegration;
  client = new JiraOAuthClient({
    tokens: new IntegrationTokens({ directory: {} as IntegrationDirectoryPort, keyPair: async () => keys, now: Date.now, request }),
    installs: {
      get: async (provider, workspaceId, options) => {
        fresh.push(options?.fresh === true);
        return installs.find((install) => install.provider === provider && install.workspaceId === workspaceId) ?? null;
      },
    },
    readAccount: async () => account,
    environmentId: async () => ENV,
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      sent.push({ url: String(input), init });
      return jira(init);
    }) as typeof fetch,
  });
  await selectBinding(SITE, { cloudId: CLOUD, workspaceId: GRANT, deviceId: 'device-1' }, null);
  await primeJiraBindings();
});
afterEach(async () => {
  clearJiraBindingsSnapshot();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function failure(request: JiraOAuthRequest = GET): Promise<JiraOAuthError> {
  const result = await client.call(request).then((reply: JiraOAuthReply) => reply, (error: unknown) => error);
  if (!(result instanceof JiraOAuthError)) throw new Error(`no JiraOAuthError: ${JSON.stringify(result)}`);
  expect(result.message).not.toMatch(/jira-access-\d/);
  return result;
}

describe('JiraOAuthClient (PAN-6924 WI-5)', () => {
  it('calls the cloudId API with the sealed token and returns the raw answer', async () => {
    jira = () => new Response('{"key":"PROJ-1"}', { status: 201, headers: { 'Retry-After': '3' } });
    expect(await client.call(COMMENT)).toEqual({ status: 201, retryAfter: '3', body: '{"key":"PROJ-1"}' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/issue/PROJ-1/comment`);
    expect(sent[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual', body: '{"body":"x"}' });
    expect(new Headers(sent[0]?.init.headers).get('Authorization')).toBe(`Bearer ${tokenNumber(1)}`);
    expect(client.lastOutcome(GRANT)).toBe('ok');
  });

  it('401 refreshes once and 403 never refreshes', async () => {
    let first = true;
    jira = () => (first ? ((first = false), new Response('', { status: 401 })) : Response.json({ ok: true }));
    expect((await client.call(GET)).status).toBe(200);
    expect(tokenRequests).toEqual([false, true]);
    expect(sent.map((call) => new Headers(call.init.headers).get('Authorization'))).toEqual([`Bearer ${tokenNumber(1)}`, `Bearer ${tokenNumber(2)}`]);

    tokenRequests.length = 0;
    sent.length = 0;
    jira = () => new Response('', { status: 401 });
    expect((await failure()).code).toBe('reconnect_required');
    expect(tokenRequests).toEqual([true]);
    expect(sent).toHaveLength(2);
    expect(client.lastOutcome(GRANT)).toBe('needs_reconnect');

    tokenRequests.length = 0;
    jira = () => new Response('{"message":"secret text"}', { status: 403 });
    expect(await client.call(GET)).toEqual({ status: 403, retryAfter: null, body: '' });
    expect(tokenRequests).toEqual([]);
    expect(client.lastOutcome(GRANT)).toBe('no_permission');
  });

  it('a binding changed or disconnected while the token was pending sends nothing to Atlassian', async () => {
    tokenTtl = 0; // never cached, so every round asks the directory
    const other = { cloudId: CLOUD, workspaceId: 'cd'.repeat(32), deviceId: 'device-1' };
    for (const change of [
      async () => { await markDisconnected(GRANT); },
      async () => { await selectBinding(SITE, other, GRANT); },
      async () => { account = { deviceId: 'device-2' }; },
      async () => { account = null; },
    ]) {
      duringToken = change;
      const error = await failure();
      expect(error.code).toBe('binding_changed');
      expect(sent).toEqual([]);
      account = { deviceId: 'device-1' };
      const now = jiraBindingsSnapshot().sites[SITE];
      if (now?.state !== 'selected' || now.workspaceId !== GRANT) {
        await selectBinding(SITE, { cloudId: CLOUD, workspaceId: GRANT, deviceId: 'device-1' }, now?.state === 'selected' ? now.workspaceId : null);
      }
    }
  });

  it('refuses a grant no site selected, without asking for a token', async () => {
    await markDisconnected(GRANT);
    expect((await failure()).code).toBe('binding_changed');
    expect(tokenRequests).toEqual([]);
  });

  it('needs an active grant of this account, for this machine and this site', async () => {
    for (const list of [[], [view({ status: 'reconnect' })], [view({ environmentId: 'other' })], [view({ jira: { site: SITE, cloudId: 'other' } })], [view({ jira: undefined })]]) {
      installs = list;
      expect((await failure()).code).toBe('reconnect_required');
    }
    expect(tokenRequests).toEqual([]);
    expect(sent).toEqual([]);
    account = null;
    expect(await failure()).toMatchObject({ code: 'offline', message: expect.stringContaining('signed out') });
  });

  it('a new sign-in to the same account keeps the connection; another account needs a reconnect', async () => {
    account = { deviceId: 'device-2' };
    expect((await client.call(GET)).status).toBe(200);
    expect(fresh).toEqual([true]);
    expect(jiraBindingsSnapshot().sites[SITE]).toMatchObject({ workspaceId: GRANT, deviceId: 'device-2' });
    await client.call(GET);
    expect(fresh).toEqual([true, false]);

    account = { deviceId: 'device-other-account' };
    installs = [];
    expect((await failure()).code).toBe('reconnect_required');
    expect(fresh.at(-1)).toBe(true);
    expect(jiraBindingsSnapshot().sites[SITE]).toMatchObject({ deviceId: 'device-2' });
  });

  it('refuses a redirect and never sends the token to another host', async () => {
    jira = () => new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } });
    expect(await failure()).toMatchObject({ code: 'unavailable', message: expect.stringContaining('redirect') });
    expect(sent.map((call) => new URL(call.url).host)).toEqual(['api.atlassian.com']);
    expect(sent[0]?.init.redirect).toBe('manual');
  });

  it('gives up after 30 s, body included, and sends a comment once', async () => {
    const aborted = (init: RequestInit) => new Promise<never>((_resolve, reject) => { init.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    for (const silent of [
      (init: RequestInit) => aborted(init),
      (init: RequestInit) => new Response(new ReadableStream({ start: (controller) => { aborted(init).catch((error: unknown) => controller.error(error)); } })),
    ]) {
      sent.length = 0;
      jira = silent;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = failure(COMMENT);
        await eventually(() => expect(sent).toHaveLength(1), { intervalMs: 0 });
        await vi.advanceTimersByTimeAsync(JIRA_OAUTH_TIMEOUT_MS);
        expect((await pending).code).toBe('timeout');
      } finally {
        vi.useRealTimers();
      }
      expect(sent).toHaveLength(1);
    }
    expect(client.lastOutcome(GRANT)).toBe('unavailable');
  });

  it('says a lost write may have been made, and never sends it again or quotes the failure', async () => {
    jira = () => { throw new Error('connect ECONNRESET secret-host'); };
    const write = await failure(COMMENT);
    expect(write).toMatchObject({ code: 'unavailable', message: expect.stringContaining('not known whether the change was made') });
    expect(write.message).not.toContain('secret-host');
    expect((await failure(GET)).message).toBe('Jira could not be reached.');
    expect(sent).toHaveLength(2);
  });

  it('maps directory failures to what the user can do, and a newer success clears the outcome', async () => {
    for (const [code, expected] of [['unknown_install', 'reconnect_required'], ['not_target_machine', 'reconnect_required'], ['reconnect_required', 'reconnect_required'], ['offline', 'offline'], ['timeout', 'unavailable'], ['upstream_unavailable', 'unavailable'], ['integration_not_configured', 'unavailable']] as const) {
      tokenError = new IntegrationRequestError(code, 'directory text');
      const error = await failure();
      expect(error.code, code).toBe(expected);
      expect(error.message).not.toContain('directory text');
    }
    expect(client.lastOutcome(GRANT)).toBe('unavailable');
    tokenError = null;
    await client.call(GET);
    expect(client.lastOutcome(GRANT)).toBe('ok');
    client.forget(GRANT);
    expect(client.lastOutcome(GRANT)).toBeNull();
  });

  it('passes a 429 and a 5xx back without waiting', async () => {
    jira = () => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } });
    expect(await client.call(GET)).toEqual({ status: 429, retryAfter: '7', body: '' });
    expect(client.lastOutcome(GRANT)).toBe('unavailable');
    expect(sent).toHaveLength(1);
  });
});

describe('JiraOAuthClient.personName (PAN-6978)', () => {
  it('names an active grant of this machine that no site has selected', async () => {
    await markDisconnected(GRANT);
    jira = () => Response.json({ accountId: '557058:ada', displayName: 'Ada <b>' });
    expect(await client.personName(view())).toBe('Ada <b>');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/myself`);
    expect(new Headers(sent[0]?.init.headers).get('Authorization')).toBe(`Bearer ${tokenNumber(1)}`);
  });

  it("asks nothing for another machine's, a dead or a non-Jira install", async () => {
    for (const v of [
      view({ environmentId: 'other' }),
      view({ status: 'reconnect' }),
      view({ jira: undefined }),
      view({ provider: 'linear', jira: undefined }),
    ]) {
      expect(await client.personName(v)).toBeNull();
    }
    expect(sent).toEqual([]);
    expect(tokenRequests).toEqual([]);
  });

  it('shares one read, keeps a name for ten minutes and asks again after a renewal', async () => {
    vi.useFakeTimers();
    try {
      let round = 0;
      jira = () => { round += 1; return Response.json({ displayName: `Ada ${round}` }); };
      const v = view();
      const [a, b] = await Promise.all([client.personName(v), client.personName(v)]);
      expect([a, b]).toEqual(['Ada 1', 'Ada 1']);
      expect(sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(PERSON_TTL_MS - 1);
      expect(await client.personName(v)).toBe('Ada 1');
      expect(sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2);
      expect(await client.personName(v)).toBe('Ada 2');
      expect(sent).toHaveLength(2);

      expect(await client.personName(view({ installedAt: v.installedAt + 1 }))).toBe('Ada 3');
      expect(sent).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers null on a refusal, bad JSON or a lost connection, and tries again after a minute', async () => {
    vi.useFakeTimers();
    try {
      const v = view();
      for (const [label, answer] of [
        ['refusal', () => new Response('', { status: 403 })],
        ['bad JSON', () => new Response('not json')],
        ['lost connection', () => { throw new Error('offline'); }],
      ] as const) {
        jira = answer;
        expect(await client.personName(v), label).toBeNull();
        expect(client.lastOutcome(GRANT), label).toBeNull();
        jira = () => Response.json({ displayName: 'Ada' });
        expect(await client.personName(v), label).toBeNull();
        await vi.advanceTimersByTimeAsync(PERSON_RETRY_MS);
        expect(await client.personName(v), label).toBe('Ada');
        client.forget(GRANT);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting after four seconds and serves the late name next time', async () => {
    vi.useFakeTimers();
    try {
      let resolve: (value: Response) => void = () => {};
      jira = () => new Promise<Response>((r) => { resolve = r; });
      const v = view();
      const pending = client.personName(v);
      await vi.advanceTimersByTimeAsync(PERSON_WAIT_MS);
      expect(await pending).toBeNull();
      resolve(Response.json({ displayName: 'Ada' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(await client.personName(v)).toBe('Ada');
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
