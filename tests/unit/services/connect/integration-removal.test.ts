/**
 * PAN-7695: the real account store joined with the real Slack install object. An install record and
 * the index row that leads to it are both there, or both gone.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationRequestFrame } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL } from '../../../../services/connect/src/env.ts';
import {
  forgetIntegrationMachine, handleIntegrationInternal, handleIntegrationRequest, INTEGRATION_REMOVAL_RETRY_MS, IntegrationAccountStore, integrationAlarm,
  type IntegrationRequestContext,
} from '../../../../services/connect/src/integrations/account-store.ts';
import { installAlarm } from '../../../../services/connect/src/integrations/install-alarm.ts';
import { RECONNECT_RETRY_MS, RECONNECT_TTL_MS } from '../../../../services/connect/src/integrations/install-expiry.ts';
import { SlackInstallHost } from '../../../../services/connect/src/integrations/slack-install.ts';
import { ACCOUNT_A, ENV_1, jsonAnswer, NOW, sqlShim, storageShim } from './google-chat-harness.ts';

const ENV_2 = '00000000-0000-4000-8000-000000000002';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

/** An account with one Slack workspace, T1. `intercept` answers instead of an object when it returns a response. */
async function world() {
  const clock = { now: NOW };
  /** Slack's answer to every call. */
  const slack: { ok: boolean; error?: string } = { ok: true };
  const deps: Deps = { now: () => clock.now, fetch: (async () => jsonAnswer(slack)) as typeof fetch, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) };
  const intercept: Record<'install' | 'account', ((path: string, forward: () => Promise<Response>) => Promise<Response> | null) | null> = { install: null, account: null };
  const accountDb = new DatabaseSync(':memory:');
  const store = new IntegrationAccountStore(sqlShim(accountDb), deps);
  const env = {
    SLACK_CLIENT_ID: 'slack-client-id', SLACK_CLIENT_SECRET: 'slack-client-secret', SLACK_SIGNING_SECRET: 'slack-signing-secret',
    INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
    DIRECTORY: {
      idFromString: (hex: string) => ({ hex }),
      get: () => ({
        fetch: async (url: string, init: RequestInit) => {
          const { pathname } = new URL(url);
          const forward = () => handleIntegrationInternal(pathname, new Request(url, init), account);
          return intercept.account?.(pathname, forward) ?? forward();
        },
      }),
    },
    INSTALLS: {
      idFromName: (name: string) => ({ name }),
      get: () => ({
        fetch: async (url: string, init: RequestInit) => {
          const forward = () => object.fetch(new Request(url, init));
          return intercept.install?.(new URL(url).pathname, forward) ?? forward();
        },
      }),
    },
  } as unknown as Env;
  const objectDb = new DatabaseSync(':memory:');
  const objectState = storageShim(objectDb);
  Object.assign(objectState.ctx, { waitUntil: () => {} });
  const object = new SlackInstallHost(objectState.ctx, env, deps);
  const answers: unknown[] = [];
  const account: IntegrationRequestContext = {
    env, store, accountDoId: ACCOUNT_A, environmentId: ENV_1, publicKeyHex: null,
    broadcastChanged: () => {}, machine: () => null, sendToMachine: () => false, rearm: async () => {}, send: (frame) => { answers.push(frame); },
  };
  /** Installs Overdeck in T1, a moment later than the last time; answers the status. */
  async function connect(environmentId = ENV_1): Promise<number> {
    clock.now += 1;
    const body = {
      accountDoId: ACCOUNT_A, environmentId, workspaceId: 'T1', workspaceName: 'Acme', appUserId: 'UBOT',
      // Built at run time: GitHub push protection blocks a literal bot-token fixture.
      installer: { id: 'U1', name: 'Ada' }, accessToken: ['xoxb', 'test', '1'].join('-'),
    };
    return (await object.fetch(new Request(`https://install${INSTALL_PATHS.install}`, { method: 'POST', body: JSON.stringify(body) }))).status;
  }
  const times = (db: DatabaseSync, table: string) => db.prepare(`SELECT installed_at FROM ${table}`).all().map((r) => r['installed_at']);
  return {
    clock, account, intercept, connect, answers,
    uninstall: () => handleIntegrationRequest({ type: 'integration-uninstall', provider: 'slack', workspaceId: 'T1', requestId: 'r' } as IntegrationRequestFrame, account),
    list: () => handleIntegrationRequest({ type: 'integration-list', requestId: 'r' } as IntegrationRequestFrame, account),
    /** When the record and the index row were made: both the same, or neither. */
    both: () => ({ record: times(objectDb, 'install'), entry: times(accountDb, 'integration_installs') }),
    /** Slack refuses the token, 30 days pass, and the object's alarm fires. */
    unrenewed: async () => {
      Object.assign(slack, { ok: false, error: 'invalid_auth' });
      const body = JSON.stringify({ environmentId: ENV_1, forceRefresh: true });
      const res = await object.fetch(new Request(`https://install${INSTALL_PATHS.token}`, { method: 'POST', headers: { [HDR_ACCOUNT_DO]: ACCOUNT_A }, body }));
      expect(res.status).toBe(409);
      clock.now += RECONNECT_TTL_MS;
    },
    alarm: () => installAlarm(objectState.ctx, deps, () => object),
    waiting: () => accountDb.prepare('SELECT next_attempt_at FROM integration_removals').all().map((r) => r['next_attempt_at']),
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function connected(): Promise<World> {
  const t = await world();
  expect(await t.connect()).toBe(200);
  expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  return t;
}

const NEITHER = { record: [], entry: [] };

/** Reinstalls after the object has answered the uninstall, and before that answer arrives. */
function reinstallBeforeAnswer(t: World, environmentId: string): void {
  t.intercept.install = (path, forward) => {
    if (path !== INSTALL_PATHS.uninstall) return null;
    t.intercept.install = null;
    return forward().then(async (res) => {
      expect(await t.connect(environmentId)).toBe(200);
      return res;
    });
  };
}

/** The install object does not answer an uninstall until this is undone. */
function unreachable(t: World): void {
  t.intercept.install = (path) => (path === INSTALL_PATHS.uninstall ? Promise.reject(new Error('object down')) : null);
}

describe('an install record and its index row (PAN-7695)', () => {
  it.each([
    ['a person uninstalls', (t: World) => t.uninstall()],
    ['its machine is removed', (t: World) => forgetIntegrationMachine(t.account, ENV_1)],
  ])('a reinstall between the uninstall and its answer keeps both when %s', async (_name, remove) => {
    const t = await connected();
    reinstallBeforeAnswer(t, ENV_2);
    await remove(t);
    expect(t.both()).toEqual({ record: [NOW + 2], entry: [NOW + 2] });
    expect(t.waiting()).toEqual([]);
  });

  it('a first install that the account cannot take leaves neither, and a reinstall keeps the earlier pair', async () => {
    const t = await world();
    const fail = (path: string) => (path === INTERNAL.integrationInstalled ? Promise.resolve(jsonAnswer({}, 500)) : null);
    t.intercept.account = fail;
    expect(await t.connect()).toBe(502);
    expect(t.both()).toEqual(NEITHER);

    t.intercept.account = null;
    expect(await t.connect()).toBe(200);
    t.intercept.account = fail;
    expect(await t.connect(ENV_2)).toBe(502);
    expect(t.both()).toEqual({ record: [NOW + 2], entry: [NOW + 2] });
  });

  it('a list that comes while the account has the row and the object not yet the record keeps both', async () => {
    const t = await world();
    let listing: Promise<void> | undefined;
    t.intercept.account = (path, forward) => {
      if (path !== INTERNAL.integrationInstalled) return null;
      return forward().then((res) => {
        listing = t.list();
        return res;
      });
    };
    expect(await t.connect()).toBe(200);
    await listing;
    expect(t.answers).toMatchObject([{ type: 'integration-installs', installs: [{ workspaceId: 'T1' }] }]);
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  });

  it('the alarm finishes a removal whose object did not answer', async () => {
    const t = await connected();
    unreachable(t);
    await forgetIntegrationMachine(t.account, ENV_1);
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
    expect(t.waiting()).toEqual([t.clock.now + INTEGRATION_REMOVAL_RETRY_MS]);

    t.intercept.install = null;
    t.clock.now += INTEGRATION_REMOVAL_RETRY_MS;
    await integrationAlarm(t.account, t.clock.now);
    expect(t.both()).toEqual(NEITHER);
    expect(t.waiting()).toEqual([]);
  });

  it('the alarm finishes a removal whose object worked but whose answer was lost', async () => {
    const t = await connected();
    t.intercept.install = (path, forward) => (path === INSTALL_PATHS.uninstall ? forward().then(() => { throw new Error('answer lost'); }) : null);
    await forgetIntegrationMachine(t.account, ENV_1);
    expect(t.both()).toEqual({ record: [], entry: [NOW + 1] });

    t.intercept.install = null;
    t.clock.now += INTEGRATION_REMOVAL_RETRY_MS;
    await integrationAlarm(t.account, t.clock.now);
    expect(t.both()).toEqual(NEITHER);
    expect(t.waiting()).toEqual([]);
  });

  it('the alarm of a connection that nobody signed in to again deletes both, and a failed call neither (PAN-7697)', async () => {
    const t = await connected();
    await t.unrenewed();
    t.intercept.account = (path) => (path === INTERNAL.integrationRemoved ? Promise.resolve(jsonAnswer({}, 500)) : null);
    await t.alarm();
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });

    t.intercept.account = null;
    t.clock.now += RECONNECT_RETRY_MS;
    await t.alarm();
    expect(t.both()).toEqual(NEITHER);
    expect(t.waiting()).toEqual([]);
  });

  it('a reinstall from another machine ends the wait, and the alarm leaves it alone', async () => {
    const t = await connected();
    unreachable(t);
    await forgetIntegrationMachine(t.account, ENV_1);
    t.intercept.install = null;
    expect(await t.connect(ENV_2)).toBe(200);
    expect(t.waiting()).toEqual([]);
    t.clock.now += INTEGRATION_REMOVAL_RETRY_MS;
    await integrationAlarm(t.account, t.clock.now);
    expect(t.both()).toEqual({ record: [NOW + 2], entry: [NOW + 2] });
  });
});
