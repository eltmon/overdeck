/**
 * PAN-7697: a connection whose token was refused is deleted 30 days later, unless somebody signs in again. The real
 * Linear, Slack and Jira hosts on a fake Durable Object context (node:sqlite storage), with the alarm as index.ts runs it.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL } from '../../../../services/connect/src/env.ts';
import { installAlarm } from '../../../../services/connect/src/integrations/install-alarm.ts';
import { expireRows, RECONNECT_RETRY_MS, RECONNECT_TTL_MS } from '../../../../services/connect/src/integrations/install-expiry.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { JiraInstallHost } from '../../../../services/connect/src/integrations/jira-install.ts';
import { installHostFor, SlackInstallHost } from '../../../../services/connect/src/integrations/slack-install.ts';
import { ACCOUNT_A, ENV_1, jsonAnswer, storageShim } from './google-chat-harness.ts';

const NOW = Date.UTC(2027, 0, 1, 12);
const DAY = 86_400_000;
/** The refusal comes a day after the install. */
const REFUSED = NOW + DAY;
const LIMIT = REFUSED + 30 * DAY;

type Provider = 'linear' | 'slack' | 'jira';
const PROVIDERS: Provider[] = ['linear', 'slack', 'jira'];
const WORKSPACE: Record<Provider, string> = { linear: 'org-1', slack: 'T1', jira: 'cd'.repeat(32) };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

function setup(provider: Provider) {
  const db = new DatabaseSync(':memory:');
  const { ctx, alarm } = storageShim(db);
  Object.assign(ctx, { waitUntil: () => {} });
  const clock = { now: NOW };
  /** The provider refuses every token. */
  const deps: Deps = {
    now: () => clock.now,
    fetch: (async () => (provider === 'slack' ? jsonAnswer({ ok: false, error: 'invalid_auth' }) : jsonAnswer({ error: 'invalid_grant' }, 400))) as typeof fetch,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  const calls: Array<{ doId: string; path: string; body: unknown }> = [];
  /** Answers instead of the account when it returns a response. */
  const account: { answer: ((path: string) => Response | Promise<Response> | null) | null } = { answer: null };
  const env = {
    PUBLIC_BASE_URL: 'https://connect.test',
    LINEAR_CLIENT_ID: 'linear-client', LINEAR_CLIENT_SECRET: 'linear-secret', LINEAR_WEBHOOK_SECRET: 'linear-webhook',
    SLACK_CLIENT_ID: 'slack-client', SLACK_CLIENT_SECRET: 'slack-secret', SLACK_SIGNING_SECRET: 'slack-signing',
    JIRA_CLIENT_ID: 'jira-client', JIRA_CLIENT_SECRET: 'jira-secret',
    INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
    DIRECTORY: {
      idFromString: (hex: string) => ({ hex }),
      get: (id: { hex: string }) => ({
        fetch: async (url: string, init: RequestInit) => {
          const { pathname } = new URL(url);
          calls.push({ doId: id.hex, path: pathname, body: JSON.parse(String(init.body)) });
          return (await account.answer?.(pathname)) ?? jsonAnswer({ ok: true });
        },
      }),
    },
  } as unknown as Env;
  const linear = new IntegrationInstallHost(ctx, env, deps);
  let slack: SlackInstallHost | null = null;
  let jira: JiraInstallHost | null = null;
  const hostOf = (name: string) =>
    installHostFor(name, linear, () => (slack ??= new SlackInstallHost(ctx, env, deps)), () => (jira ??= new JiraInstallHost(ctx, env, deps)));

  async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await hostOf(provider).fetch(new Request(`https://install${path}`, {
      method: 'POST', headers: { [HDR_ACCOUNT_DO]: ACCOUNT_A }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  const signIn = () => post(INSTALL_PATHS.install, {
    accountDoId: ACCOUNT_A, environmentId: ENV_1, workspaceId: WORKSPACE[provider], workspaceName: 'Acme', appUserId: 'app-1',
    installer: { id: 'U1', name: 'Ada' }, accessToken: 'access-token', refreshToken: 'refresh-token', expiresIn: 86_400,
    site: 'https://acme.atlassian.net', cloudId: '1324a887-45db-1bf4-1e99-ef0ff456d421',
  });
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table}`).all();
  return {
    db, ctx, alarm, clock, calls, account, post, signIn, rows, hostOf,
    status: async () => (await post(INSTALL_PATHS.status, {})).body,
    /** Everything the object keeps about the connection. Jira has no allowlist. */
    kept: () => ({ install: rows('install'), allowlist: rows('allowlist') }),
    removals: () => calls.filter((c) => c.path === INTERNAL.integrationRemoved),
    /** The alarm fires: Cloudflare has cleared it when `alarm()` starts. */
    fire: async (at: number): Promise<void> => {
      clock.now = at;
      alarm.at = null;
      await installAlarm(ctx, deps, hostOf);
    },
  };
}

type Setup = ReturnType<typeof setup>;

/** A connection with one more allowed person, whose token the provider refused at REFUSED. */
async function refused(provider: Provider): Promise<Setup> {
  const t = setup(provider);
  expect((await t.signIn()).status).toBe(200);
  if (provider !== 'jira') expect((await t.post(INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] })).status).toBe(200);
  t.clock.now = REFUSED;
  expect(await t.post(INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true })).toEqual({ status: 409, body: { error: 'reconnect_required' } });
  expect(t.rows('install')).toMatchObject([{ status: 'reconnect', access_ct: null }]);
  return t;
}

const EMPTY = { install: [], allowlist: [] };

describe('a connection that nobody signs in to again (PAN-7697)', () => {
  it('is kept for 30 days and tried again every hour', () => {
    expect(RECONNECT_TTL_MS).toBe(30 * DAY);
    expect(RECONNECT_RETRY_MS).toBe(3_600_000);
  });

  it('Linear refuses first and the webhook comes second: both go at the limit and not before', async () => {
    const t = await refused('linear');
    expect(t.alarm.at).toBe(LIMIT);
    const before = t.kept();
    expect(before.allowlist).toHaveLength(1);

    t.clock.now = REFUSED + DAY;
    expect((await t.post(INSTALL_PATHS.revoked, { oauthClientId: 'linear-client' })).body).toEqual({ outcome: 'reconnect' });
    expect(t.kept()).toEqual(before);
    expect(t.alarm.at).toBe(LIMIT);

    await t.fire(LIMIT - 1);
    expect(t.kept()).toEqual(before);
    expect(t.alarm.at).toBe(LIMIT);
    expect(t.removals()).toEqual([]);

    await t.fire(LIMIT);
    expect(t.kept()).toEqual(EMPTY);
    expect(t.removals()).toEqual([{ doId: ACCOUNT_A, path: INTERNAL.integrationRemoved, body: { provider: 'linear', workspaceId: 'org-1' } }]);
  });

  it.each(PROVIDERS)('%s: the alarm deletes it 30 days after the refusal, with one call to the account', async (provider) => {
    const t = await refused(provider);
    expect(t.alarm.at).toBe(LIMIT);
    if (provider === 'slack') t.db.prepare('INSERT INTO slack_threads (key, at) VALUES (?, ?)').run('C1-1', LIMIT - DAY);
    const revision = () => t.rows('jira_meta')[0]?.['revision'] as number;
    const before = provider === 'jira' ? revision() : 0;

    await t.fire(LIMIT);
    expect(t.kept()).toEqual(EMPTY);
    expect(t.removals()).toEqual([{ doId: ACCOUNT_A, path: INTERNAL.integrationRemoved, body: { provider, workspaceId: WORKSPACE[provider] } }]);
    if (provider === 'slack') expect(t.rows('slack_threads')).toEqual([]);
    if (provider === 'jira') {
      expect(t.rows('jira_meta')).toMatchObject([{ cloud_id: null }]);
      expect(revision()).toBeGreaterThan(before);
    }

    // The next try was set before the first one; it finds nothing.
    expect(t.alarm.at).toBe(LIMIT + RECONNECT_RETRY_MS);
    await t.fire(LIMIT + RECONNECT_RETRY_MS);
    expect(t.removals()).toHaveLength(1);
    expect(t.alarm.at).toBeNull();
  });

  it.each(PROVIDERS)('%s: a new sign-in on day 29 goes on with the allowlist, and the old alarm deletes nothing', async (provider) => {
    const t = await refused(provider);
    t.clock.now = REFUSED + 29 * DAY;
    expect((await t.signIn()).status).toBe(200);
    const before = t.kept();
    expect(before.install).toMatchObject([{ status: 'active' }]);
    expect(before.allowlist).toHaveLength(provider === 'jira' ? 0 : 1);

    await t.fire(LIMIT);
    expect(t.kept()).toEqual(before);
    expect(t.removals()).toEqual([]);
    expect(await t.status()).toMatchObject({ status: 'active' });
  });

  it.each(PROVIDERS)('%s: a sign-in that is being stored when the alarm comes wins', async (provider) => {
    const t = await refused(provider);
    const gate = Promise.withResolvers<Response>();
    const reached = Promise.withResolvers<void>();
    t.account.answer = (path) => {
      if (path !== INTERNAL.integrationInstalled) return null;
      reached.resolve();
      return gate.promise;
    };
    t.clock.now = LIMIT;
    const storing = t.signIn();
    await reached.promise;
    const firing = t.fire(LIMIT);
    gate.resolve(jsonAnswer({ ok: true }));
    expect((await storing).status).toBe(200);
    await firing;
    expect(t.removals()).toEqual([]);
    expect(t.rows('install')).toMatchObject([{ status: 'active' }]);
    expect(t.rows('allowlist')).toHaveLength(provider === 'jira' ? 0 : 1);
  });

  it('a Jira sign-in that the account refuses while the alarm comes leaves the limit as it was', async () => {
    const t = await refused('jira');
    const before = t.rows('install');
    t.clock.now = LIMIT;
    t.account.answer = async (path) => {
      if (path !== INTERNAL.integrationInstalled) return null as unknown as Response;
      // The new sign-in is stored already, so the alarm sees an active connection.
      await t.fire(LIMIT);
      return jsonAnswer({}, 500);
    };
    expect((await t.signIn()).status).toBe(502);
    expect(t.rows('install')).toEqual(before);
    expect(t.alarm.at).toBe(LIMIT);

    t.account.answer = null;
    await t.fire(LIMIT);
    expect(t.kept()).toEqual(EMPTY);
  });

  it.each([
    ['answers 500', () => jsonAnswer({}, 500)],
    ['throws', () => Promise.reject(new Error('account down'))],
  ])('an account that %s keeps every row, and the try an hour later deletes them', async (_name, fail) => {
    const t = await refused('slack');
    const before = t.kept();
    t.account.answer = (path) => (path === INTERNAL.integrationRemoved ? fail() : null);
    await t.fire(LIMIT);
    expect(t.kept()).toEqual(before);
    expect(t.alarm.at).toBe(LIMIT + RECONNECT_RETRY_MS);

    t.account.answer = null;
    await t.fire(LIMIT + RECONNECT_RETRY_MS);
    expect(t.kept()).toEqual(EMPTY);
    expect(t.removals()).toHaveLength(2);
  });

  it.each([
    ['linear', INSTALL_PATHS.status], ['slack', INSTALL_PATHS.status], ['jira', INSTALL_PATHS.status], ['linear', INSTALL_PATHS.revoked],
  ] as const)('%s: a row from before this change gets its alarm from %s', async (provider, path) => {
    const t = await refused(provider);
    t.alarm.at = null;
    t.clock.now = REFUSED + 3 * DAY;
    expect((await t.post(path, { oauthClientId: 'linear-client' })).status).toBe(200);
    expect(t.alarm.at).toBe(LIMIT);

    // Refused more than 30 days ago: the alarm is due at once.
    t.clock.now = LIMIT + DAY;
    await t.post(path, { oauthClientId: 'linear-client' });
    expect(t.alarm.at).toBe(LIMIT + DAY);
  });

  it.each(PROVIDERS)('%s: /status says when it is deleted, and nothing for an active connection', async (provider) => {
    const t = await refused(provider);
    expect(await t.status()).toMatchObject({ status: 'reconnect', deletesAt: LIMIT });
    await t.signIn();
    const active = await t.status();
    expect(active['status']).toBe('active');
    expect(active).not.toHaveProperty('deletesAt');
  });

  it('an object without a connection table has no limit', async () => {
    const { ctx, alarm } = storageShim(new DatabaseSync(':memory:'));
    await expireRows(ctx, NOW);
    expect(alarm.at).toBeNull();
  });
});
