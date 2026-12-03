import { describe, expect, it } from 'vitest';
import {
  decodeRelayTicketKey,
  RELAY_ADDON_REQUIRED_MESSAGE,
  RELAY_HOSTNAME_LIMIT_MESSAGE,
  RELAY_HOSTNAME_RE,
  verifyRelayTicket,
} from '../../../../packages/contracts/src/mcp-relay.ts';
import { mintDevice, revokeDevice, type MintedDevice } from '../../../../services/account/src/devices.ts';
import type { Env, RequestContext } from '../../../../services/account/src/env.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

const HOUR = 3_600_000;

/** A distinct environment id per device, so one user can hold several active devices. */
function envId(n: number): string {
  return `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
}

let nextEnv = 1;

async function device(rc: RequestContext, userId: string): Promise<MintedDevice> {
  const minted = await mintDevice(rc, userId, 'linux-x64', envId(nextEnv++));
  if (!minted.ok) throw new Error(`mintDevice failed: ${minted.error}`);
  return minted;
}

async function setup(envOverrides: Partial<Env> = {}) {
  const env = makeEnv(envOverrides);
  const deps = makeDeps({ now: Date.UTC(2026, 11, 3, 12) });
  const rc = makeRc({ env, deps });
  const now = deps.now();
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)')
    .bind('u-alice', 100, 'alice', now, 'u-bob', 200, 'bob', now, 'u-carol', 300, 'carol', now)
    .run();
  await addGrant(rc, 100, 'alice', { expiresAt: now + HOUR }, 'admin-add');
  await addGrant(rc, 200, 'bob', {}, 'admin-add');
  await rc.env.DB.prepare(
    "INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (300, 'carol', 'free', ?, 'open-signup')",
  )
    .bind(now)
    .run();
  const alice = await device(rc, 'u-alice');
  const alice2 = await device(rc, 'u-alice');
  const bob = await device(rc, 'u-bob');
  const carol = await device(rc, 'u-carol');
  return { env, deps, rc, db: dbOf(env), alice, alice2, bob, carol };
}

function relay(env: Env, deps: TestDeps, token: string | null, method: string, path: string) {
  return call(method, path, { env, deps, headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
}

describe('POST /v1/mcp-hostname (PAN-5490 W-4)', () => {
  it('allocates a hostname with 201, then returns the same one with 200', async () => {
    const { env, deps, alice } = await setup();
    const first = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(first.status).toBe(201);
    const { hostname } = (await first.json()) as { hostname: string };
    expect(hostname).toMatch(RELAY_HOSTNAME_RE);

    const second = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ hostname });
  });

  it('refuses an account without the relay add-on and stores nothing', async () => {
    const { env, deps, db, carol } = await setup();
    const res = await relay(env, deps, carol.token, 'POST', '/v1/mcp-hostname');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM mcp_hostnames').first<number>('n')).toBe(0);
  });

  it('answers 401 without a token and 403 grant_expired for an expired grant', async () => {
    const { env, deps, alice } = await setup();
    const anonymous = await relay(env, deps, null, 'POST', '/v1/mcp-hostname');
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: 'invalid_token' });

    deps.clock.advance(HOUR + 1);
    const expired = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: 'grant_expired' });
  });

  it('rate-limits per device with a JSON 429', async () => {
    const { env, deps, alice, alice2 } = await setup();
    for (let i = 0; i < 30; i++) {
      expect((await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname')).status).toBeLessThan(300);
    }
    const limited = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);

    expect([200, 201]).toContain((await relay(env, deps, alice2.token, 'POST', '/v1/mcp-hostname')).status);

    deps.clock.advance(60_000);
    expect((await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname')).status).toBe(200);
  });

  it('refuses a sixth active hostname on the account with 409', async () => {
    const { env, deps, db, alice } = await setup();
    for (let i = 1; i <= 5; i++) {
      await db
        .prepare('INSERT INTO mcp_hostnames (label, user_id, device_id, created_at) VALUES (?, ?, ?, ?)')
        .bind(`seed${'abcde'[i - 1]}aaaaaaa`, 'u-alice', `seed-device-${i}`, deps.now())
        .run();
    }
    const res = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'hostname_limit', message: RELAY_HOSTNAME_LIMIT_MESSAGE });
  });
});

describe('DELETE /v1/mcp-hostname (PAN-5490 W-5)', () => {
  it('releases the active hostname with 204 and keeps the row', async () => {
    const { env, deps, db, alice } = await setup();
    const claimed = (await (await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname')).json()) as { hostname: string };
    const res = await relay(env, deps, alice.token, 'DELETE', '/v1/mcp-hostname');
    expect(res.status).toBe(204);
    const row = await db
      .prepare('SELECT label, released_at FROM mcp_hostnames WHERE device_id = ?')
      .bind(alice.deviceId)
      .first<{ label: string; released_at: number | null }>();
    expect(row).toEqual({ label: claimed.hostname.split('.')[0], released_at: deps.now() });
  });

  it('answers 204 when the device has no active hostname', async () => {
    const { env, deps, alice } = await setup();
    expect((await relay(env, deps, alice.token, 'DELETE', '/v1/mcp-hostname')).status).toBe(204);
  });

  it('allocates a different hostname after a release', async () => {
    const { env, deps, alice } = await setup();
    const first = (await (await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname')).json()) as { hostname: string };
    await relay(env, deps, alice.token, 'DELETE', '/v1/mcp-hostname');
    const again = await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    expect(again.status).toBe(201);
    const second = (await again.json()) as { hostname: string };
    expect(second.hostname).toMatch(RELAY_HOSTNAME_RE);
    expect(second.hostname).not.toBe(first.hostname);
  });

  it('leaves another device of the same user active', async () => {
    const { env, deps, db, alice, alice2 } = await setup();
    await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    await relay(env, deps, alice2.token, 'POST', '/v1/mcp-hostname');
    await relay(env, deps, alice.token, 'DELETE', '/v1/mcp-hostname');
    const active = await db
      .prepare('SELECT device_id FROM mcp_hostnames WHERE released_at IS NULL')
      .all<{ device_id: string }>();
    expect(active.results).toEqual([{ device_id: alice2.deviceId }]);
  });

  it('refuses an account without the relay add-on', async () => {
    const { env, deps, carol } = await setup();
    const res = await relay(env, deps, carol.token, 'DELETE', '/v1/mcp-hostname');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE });
  });
});

describe('POST /v1/mcp-relay/ticket (PAN-5490 W-6)', () => {
  // Built at runtime so no committed literal looks like a secret.
  const KEY_BASE64 = Buffer.alloc(32, 5).toString('base64');

  it('issues a ticket for the active hostname that verifies with the key', async () => {
    const { env, deps, alice } = await setup({ MCP_RELAY_TICKET_KEY: KEY_BASE64 });
    const { hostname } = (await (await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname')).json()) as { hostname: string };
    const res = await relay(env, deps, alice.token, 'POST', '/v1/mcp-relay/ticket');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('odd_');
    const body = JSON.parse(text) as { ticket: string; hostname: string; expiresAt: number };
    expect(body.hostname).toBe(hostname);
    expect(body.expiresAt).toBe(deps.now() + 600_000);

    const key = decodeRelayTicketKey(KEY_BASE64);
    if (key === null) throw new Error('test key did not decode');
    expect(await verifyRelayTicket(key, body.ticket, deps.now())).toEqual({
      ok: true,
      payload: { v: 1, hostname, userId: 'u-alice', deviceId: alice.deviceId, iat: deps.now(), exp: body.expiresAt },
    });
  });

  it('answers 404 no_hostname without a claim', async () => {
    const { env, deps, alice } = await setup({ MCP_RELAY_TICKET_KEY: KEY_BASE64 });
    const res = await relay(env, deps, alice.token, 'POST', '/v1/mcp-relay/ticket');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'no_hostname' });
  });

  it('answers 503 relay_not_configured without the key', async () => {
    const { env, deps, alice } = await setup();
    await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    const res = await relay(env, deps, alice.token, 'POST', '/v1/mcp-relay/ticket');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'relay_not_configured' });
  });

  it('refuses an account without the relay add-on', async () => {
    const { env, deps, carol } = await setup({ MCP_RELAY_TICKET_KEY: KEY_BASE64 });
    const res = await relay(env, deps, carol.token, 'POST', '/v1/mcp-relay/ticket');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE });
  });

  it('answers 401 for a revoked device', async () => {
    const { env, deps, rc, alice } = await setup({ MCP_RELAY_TICKET_KEY: KEY_BASE64 });
    await relay(env, deps, alice.token, 'POST', '/v1/mcp-hostname');
    await revokeDevice(rc, 'u-alice', alice.deviceId);
    const res = await relay(env, deps, alice.token, 'POST', '/v1/mcp-relay/ticket');
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('odd_');
  });
});
