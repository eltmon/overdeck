import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNT_PATHS, ACCOUNT_TABLES, accountView } from '../../../../services/connect/src/account-view.ts';
import type { AccountView } from '../../../../services/connect/src/account-view.ts';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { EMPTY_DIRECTORY } from '../../../../services/connect/src/directory-state.ts';
import type { DirectoryState, MachineRow } from '../../../../services/connect/src/directory-state.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { INBOX_SCHEMA } from '../../../../services/connect/src/inbox.ts';
import { INTEGRATION_SCHEMA } from '../../../../services/connect/src/integrations/account-store.ts';
import { sqlShim } from './google-chat-harness.ts';

const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
const CAP = 1_000;
const env = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function machine(n: number, lastSeenAt: number): MachineRow {
  return {
    environmentId: env(n),
    label: `machine-${n}`,
    publicKeyHex: n.toString(16).padStart(2, '0').repeat(32),
    fingerprint: `fp-${n}`,
    endpoints: [],
    serverVersion: `0.7${n}.0`,
    deviceId: `d-${n}`,
    registeredAt: Date.UTC(2026, 9, n),
    lastSeenAt,
  };
}

const NONE = () => ({ connections: [], webhooks: 0 });

const TWO: DirectoryState = { ...EMPTY_DIRECTORY, machines: [machine(1, Date.UTC(2026, 10, 1)), machine(2, Date.UTC(2026, 10, 2, 8, 30))] };

describe('account view (PAN-4959 WI-1)', () => {
  it('names the four internal DO paths', () => {
    // PAN-5701: /revoke-device closes a revoked device's open sockets.
    expect(ACCOUNT_PATHS).toEqual({ view: '/account-view', removeMachine: '/remove-machine', deleteAccount: '/delete-account', revokeDevice: '/revoke-device' });
  });

  it('lists both machines oldest first, online only for the one with an open socket', () => {
    const view = accountView(TWO, new Set([env(2)]), NOW, CAP, NONE);
    expect(view.machines).toEqual([
      {
        environmentId: env(1), label: 'machine-1', online: false, lastSeenAt: '2026-11-01T00:00:00.000Z', serverVersion: '0.71.0', deviceId: 'd-1',
        addedAt: '2026-10-01T00:00:00.000Z', connections: [], webhooks: 0,
      },
      {
        environmentId: env(2), label: 'machine-2', online: true, lastSeenAt: '2026-11-02T08:30:00.000Z', serverVersion: '0.72.0', deviceId: 'd-2',
        addedAt: '2026-10-02T00:00:00.000Z', connections: [], webhooks: 0,
      },
    ]);
  });

  it('counts a relay row from the previous UTC month as zero', () => {
    const view = accountView({ ...TWO, relay: { month: '2026-10', bytes: 5_000 } }, new Set(), NOW, CAP, NONE);
    expect(view.relay).toEqual({ month: '2026-11', bytesUsed: 0, capBytes: CAP, stopped: false });
  });

  it('reports the relay stopped when this month is at the cap', () => {
    const view = accountView({ ...TWO, relay: { month: '2026-11', bytes: CAP } }, new Set(), NOW, CAP, NONE);
    expect(view.relay).toEqual({ month: '2026-11', bytesUsed: CAP, capBytes: CAP, stopped: true });
  });

  it('answers an empty directory with no machines and an unused relay', () => {
    expect(accountView(EMPTY_DIRECTORY, new Set(), NOW, CAP, NONE)).toEqual({
      machines: [],
      relay: { month: '2026-11', bytesUsed: 0, capBytes: CAP, stopped: false },
    });
  });

  it('lists every table the Directory DO creates, so /delete-account empties all of them (WI-3, PAN-6140)', () => {
    const created = [...SCHEMA, ...INBOX_SCHEMA, ...INTEGRATION_SCHEMA].flatMap((sql) => /CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)?.[1] ?? []);
    expect([...ACCOUNT_TABLES].sort()).toEqual([...created].sort());
    expect(ACCOUNT_TABLES).toEqual(expect.arrayContaining(['integration_installs', 'integration_states', 'integration_events']));
  });
});

/**
 * A real DirectoryHost on node:sqlite with two machines: the first has a Slack and then an older Linear
 * install and two inboxes. Its INTEGRATION_INSTALL binding records any use, which the view must not make.
 */
function attachedAccount() {
  const sql = sqlShim(new DatabaseSync(':memory:'));
  for (const statement of [...SCHEMA, ...INBOX_SCHEMA, ...INTEGRATION_SCHEMA]) sql.exec(statement);
  for (const n of [1, 2]) {
    const m = machine(n, NOW);
    sql.exec(
      `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
       VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
      m.environmentId, m.label, m.publicKeyHex, m.fingerprint, m.serverVersion, m.deviceId, m.registeredAt, m.lastSeenAt,
    );
  }
  for (const [provider, workspaceId, name, installedAt] of [['slack', 'T1', 'Acme Slack', 2_000], ['linear', 'L1', 'Acme Linear', 1_000]] as const) {
    sql.exec(
      'INSERT INTO integration_installs (provider, workspace_id, workspace_name, environment_id, installed_at) VALUES (?, ?, ?, ?, ?)',
      provider, workspaceId, name, env(1), installedAt,
    );
  }
  for (const id of ['ib_a', 'ib_b']) {
    sql.exec('INSERT INTO inboxes (inbox_id, secret_hash, environment_id, created_at) VALUES (?, ?, ?, ?)', id, `hash-${id}`, env(1), NOW);
  }

  const installCalls: string[] = [];
  const ctx = {
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} },
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const bindings = {
    PUBLIC_BASE_URL: 'https://c.test',
    INTEGRATION_INSTALL: new Proxy({}, { get: (_target, property) => { installCalls.push(String(property)); throw new Error('an install object was called'); } }),
  } as unknown as Env;
  const deps: Deps = { now: () => NOW, fetch: async () => new Response(null, { status: 500 }), randomBytes: (n) => new Uint8Array(n) };
  return {
    host: new DirectoryHost(ctx, bindings, deps),
    installCalls,
    installRows: () => sql.exec('SELECT workspace_id FROM integration_installs ORDER BY workspace_id').toArray(),
  };
}

describe('account view: what goes with a machine (PAN-7909)', () => {
  beforeAll(() => {
    // The workerd global the DirectoryHost constructor uses for the ping auto-response.
    (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
  });

  it('answers each machine its own connections and webhook count from the index, and changes nothing', async () => {
    const { host, installCalls, installRows } = attachedAccount();
    const res = await host.fetch(new Request('https://directory/account-view'));
    const view = (await res.json()) as AccountView;
    expect(view.machines.map(({ connections, webhooks }) => ({ connections, webhooks }))).toEqual([
      { connections: [{ provider: 'linear', name: 'Acme Linear' }, { provider: 'slack', name: 'Acme Slack' }], webhooks: 2 },
      { connections: [], webhooks: 0 },
    ]);
    expect(installCalls).toEqual([]);
    expect(installRows()).toEqual([{ workspace_id: 'L1' }, { workspace_id: 'T1' }]);
  });
});
