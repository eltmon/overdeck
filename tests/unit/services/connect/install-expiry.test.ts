/**
 * PAN-7696: the ids of handled events and bound threads are deleted by the object's alarm, through the real
 * SlackInstallHost on a fake Durable Object context (node:sqlite storage).
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { installAlarm } from '../../../../services/connect/src/integrations/install-alarm.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { SlackInstallHost } from '../../../../services/connect/src/integrations/slack-install.ts';
import { jsonAnswer, storageShim } from './google-chat-harness.ts';

const NOW = Date.UTC(2026, 11, 15, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ACCOUNT = 'a'.repeat(64);

function setup() {
  const db = new DatabaseSync(':memory:');
  const { ctx, alarm } = storageShim(db);
  Object.assign(ctx, { waitUntil: () => {} });
  const clock = { now: NOW };
  const deps: Deps = {
    now: () => clock.now,
    fetch: (async () => jsonAnswer({ ok: true })) as typeof fetch,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  const env = {
    DIRECTORY: { idFromString: (hex: string) => ({ hex }), get: () => ({ fetch: async () => jsonAnswer({ delivered: true, label: 'Studio' }) }) },
    SLACK_CLIENT_ID: 'slack-client-id',
    SLACK_CLIENT_SECRET: 'slack-client-secret',
    SLACK_SIGNING_SECRET: 'slack-signing-secret',
    INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
  } as unknown as Env;
  const host = new SlackInstallHost(ctx, env, deps);

  async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const res = await host.fetch(new Request(`https://install${path}`, {
      method: 'POST', headers: { [HDR_PROVIDER]: 'slack', [HDR_ACCOUNT_DO]: ACCOUNT }, body: JSON.stringify(body),
    }));
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }
  const keys = (table: string): string[] =>
    (db.prepare(`SELECT key FROM ${table} ORDER BY at, key`).all() as Array<{ key: string }>).map((r) => r.key);
  const seed = (table: string, key: string, at: number): void => { db.prepare(`INSERT INTO ${table} (key, at) VALUES (?, ?)`).run(key, at); };
  /** The alarm fires: Cloudflare has cleared it when `alarm()` starts. */
  async function fire(at: number): Promise<void> {
    clock.now = at;
    alarm.at = null;
    await installAlarm(ctx, deps, () => host);
  }
  async function install(): Promise<void> {
    await post(INSTALL_PATHS.install, {
      accountDoId: ACCOUNT, environmentId: '00000000-0000-4000-8000-000000000001', workspaceId: 'T1', workspaceName: 'Acme',
      appUserId: 'UBOT', installer: { id: 'U1', name: 'Ada' }, accessToken: ['xoxb', 'test', '1'].join('-'),
    });
    await post(INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] });
  }
  const mention = async (ts: string): Promise<void> => {
    const event = { type: 'app_mention', user: 'U1', channel: 'C1', ts, text: '<@UBOT> fix PAN-123' };
    const payload = { type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: `Ev-${ts}`, event_time: 1_700_000_000, event };
    expect(await post(INSTALL_PATHS.event, { body: JSON.stringify(payload) })).toMatchObject({ outcome: 'forwarded' });
  };
  const connection = () => ['install', 'allowlist'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  return { db, ctx, alarm, clock, deps, env, post, keys, seed, fire, install, mention, connection };
}

describe('expired ids of an installation (PAN-7696)', () => {
  it('deletes the event id after 24 hours and the thread after 30 days, with no further event', async () => {
    const t = setup();
    await t.install();
    const before = t.connection();
    await t.mention('1700000000.000100');
    expect(t.alarm.at).toBe(NOW + DAY);

    await t.fire(NOW + DAY - 1);
    expect(t.keys('seen_deliveries')).toHaveLength(1);
    expect(t.alarm.at).toBe(NOW + DAY);

    await t.fire(NOW + DAY);
    expect(t.keys('seen_deliveries')).toEqual([]);
    expect(t.keys('slack_threads')).toHaveLength(1);
    expect(t.alarm.at).toBe(NOW + 30 * DAY);

    await t.fire(NOW + 30 * DAY);
    expect(t.keys('slack_threads')).toEqual([]);
    expect(t.alarm.at).toBeNull();
    expect(t.connection()).toEqual(before);
    expect(before.map((rows) => rows.length)).toEqual([1, 1]);
  });

  it('deletes two ids at their own times', async () => {
    const t = setup();
    await t.install();
    await t.mention('1700000000.000100');
    t.clock.now = NOW + HOUR;
    await t.mention('1700000001.000100');
    expect(t.alarm.at).toBe(NOW + DAY);

    await t.fire(NOW + DAY);
    expect(t.keys('seen_deliveries')).toHaveLength(1);
    expect(t.alarm.at).toBe(NOW + HOUR + DAY);
  });

  it('sets the alarm to a thread that ends before the newest id', async () => {
    const t = setup();
    await t.install();
    t.seed('slack_threads', 'C9-old', NOW - 30 * DAY + HOUR);
    await t.mention('1700000000.000100');
    expect(t.alarm.at).toBe(NOW + HOUR);
  });

  it('rows stored without an alarm get one from /status, which deletes the old ones', async () => {
    const t = setup();
    await t.install();
    t.seed('seen_deliveries', 'old', NOW - DAY);
    t.seed('seen_deliveries', 'new', NOW - HOUR);
    t.seed('slack_threads', 'C1-old', NOW - 30 * DAY);
    t.seed('slack_threads', 'C1-new', NOW - DAY);
    expect(t.alarm.at).toBeNull();

    await t.post(INSTALL_PATHS.status, {});
    expect(t.keys('seen_deliveries')).toEqual(['new']);
    expect(t.keys('slack_threads')).toEqual(['C1-new']);
    expect(t.alarm.at).toBe(NOW + DAY - HOUR);
  });

  it('deletes the ids of a Linear object, which gets no table for threads', async () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, alarm } = storageShim(db);
    const deps: Deps = { now: () => NOW, fetch: (async () => jsonAnswer({ ok: true })) as typeof fetch, randomBytes: (n) => new Uint8Array(n) };
    const host = new IntegrationInstallHost(ctx, {} as Env, deps);
    db.prepare('INSERT INTO seen_deliveries (key, at) VALUES (?, ?), (?, ?)').run('old', NOW - DAY, 'new', NOW - HOUR);
    db.prepare(`INSERT INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
      installer_id, installer_name, status, installed_at, updated_at) VALUES (1, 'linear', 'org-1', 'Acme', ?, 'env', 'app', 'u-1', 'Ada', 'active', ?, ?)`)
      .run(ACCOUNT, NOW - 40 * DAY, NOW - 40 * DAY);
    db.prepare("INSERT INTO allowlist (user_id, name, added_at) VALUES ('u-2', 'Bo', ?)").run(NOW - 40 * DAY);
    const connection = () => ['install', 'allowlist'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const before = connection();

    await installAlarm(ctx, deps, () => host);
    expect(connection()).toEqual(before);
    expect(db.prepare('SELECT key FROM seen_deliveries').all()).toEqual([{ key: 'new' }]);
    expect(alarm.at).toBe(NOW + DAY - HOUR);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'slack_threads'").all()).toEqual([]);
  });
});
