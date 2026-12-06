import { beforeAll, describe, expect, it } from 'vitest';
import { RELAY_ADDON_REQUIRED_MESSAGE } from '../../../../packages/contracts/src/mcp-relay.ts';
import { mintDevice, type MintedDevice } from '../../../../services/account/src/devices.ts';
import type { Env, RequestContext } from '../../../../services/account/src/env.ts';
import { GTS_TOKEN_URL } from '../../../../services/account/src/gts-eab.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { call, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

const HOUR = 3_600_000;
const PROJECT = 'overdeck-gts-test';
const MINT_URL = `https://publicca.googleapis.com/v1/projects/${PROJECT}/locations/global/externalAccountKeys`;
const KEY_ID = 'eab-key-id-1';
const MAC_KEY = Buffer.alloc(32, 0x7e).toString('base64url');

let serviceAccountJson: string;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const pem = ['-----BEGIN PRIVATE KEY-----', ...(der.match(/.{1,64}/g) ?? []), '-----END PRIVATE KEY-----'].join('\n');
  serviceAccountJson = JSON.stringify({ type: 'service_account', project_id: PROJECT, client_email: `eab@${PROJECT}.iam.gserviceaccount.com`, private_key: pem });
});

function envId(n: number): string {
  return `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
}

let nextEnv = 1;

async function device(rc: RequestContext, userId: string): Promise<MintedDevice> {
  const minted = await mintDevice(rc, userId, 'linux-x64', envId(nextEnv++));
  if (!minted.ok) throw new Error(`mintDevice failed: ${minted.error}`);
  return minted;
}

/** Answers the Google token call and the Public CA call; `mint()` decides the Public CA answer. */
function googleFetch(mint: () => Response = () => Response.json({ name: 'k', keyId: KEY_ID, b64MacKey: MAC_KEY })): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url === GTS_TOKEN_URL) return Response.json({ access_token: 'ya29.route-test', expires_in: 3600 });
    if (url === MINT_URL) return mint();
    throw new Error(`unexpected outbound fetch: ${url}`);
  };
}

async function setup(opts: { env?: Partial<Env>; fetch?: typeof fetch } = {}) {
  const env = makeEnv({ GTS_SERVICE_ACCOUNT_JSON: serviceAccountJson, ...opts.env });
  const deps = makeDeps({ now: Date.UTC(2026, 11, 6, 12), fetch: opts.fetch ?? googleFetch() });
  const rc = makeRc({ env, deps });
  const now = deps.now();
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
    .bind('u-alice', 100, 'alice', now, 'u-carol', 300, 'carol', now)
    .run();
  await addGrant(rc, 100, 'alice', { expiresAt: now + 48 * HOUR }, 'admin-add');
  await rc.env.DB.prepare(
    "INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (300, 'carol', 'free', ?, 'open-signup')",
  )
    .bind(now)
    .run();
  const alice = await device(rc, 'u-alice');
  const alice2 = await device(rc, 'u-alice');
  const carol = await device(rc, 'u-carol');
  return { env, deps, alice, alice2, carol };
}

function post(env: Env, deps: TestDeps, token: string | null, path = '/v1/mcp-relay/eab') {
  return call('POST', path, { env, deps, headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
}

async function claimHostname(env: Env, deps: TestDeps, token: string): Promise<void> {
  const res = await post(env, deps, token, '/v1/mcp-hostname');
  expect([200, 201]).toContain(res.status);
}

const googleCalls = (deps: TestDeps) => deps.fetchCalls.filter((c) => c.url === GTS_TOKEN_URL || c.url === MINT_URL);

describe('POST /v1/mcp-relay/eab (PAN-5495 W-2)', () => {
  it('mints a key for an entitled device with an active hostname', async () => {
    const { env, deps, alice } = await setup();
    await claimHostname(env, deps, alice.token);
    const res = await post(env, deps, alice.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ keyId: KEY_ID, hmacKey: MAC_KEY });
    const mintCall = deps.fetchCalls.find((c) => c.url === MINT_URL);
    expect(mintCall?.url).toContain(`/projects/${PROJECT}/`);
    expect(mintCall?.init?.method).toBe('POST');
  });

  it('refuses an account without the relay add-on with no outbound fetch', async () => {
    const { env, deps, carol } = await setup();
    const res = await post(env, deps, carol.token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE });
    expect(deps.fetchCalls).toHaveLength(0);
  });

  it('answers 503 gts_not_configured with the secret unset or invalid, with no outbound fetch', async () => {
    for (const secret of [undefined, 'not json', JSON.stringify({ client_email: 'x@y.z' })]) {
      const { env, deps, alice } = await setup({ env: { GTS_SERVICE_ACCOUNT_JSON: secret } });
      await claimHostname(env, deps, alice.token);
      const res = await post(env, deps, alice.token);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'gts_not_configured' });
      expect(deps.fetchCalls).toHaveLength(0);
    }
  });

  it('answers 404 no_hostname for a device without an active hostname', async () => {
    const { env, deps, alice } = await setup();
    const res = await post(env, deps, alice.token);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'no_hostname' });
    expect(deps.fetchCalls).toHaveLength(0);
  });

  it('answers 502 gts_unavailable when Google answers 500', async () => {
    const { env, deps, alice } = await setup({ fetch: googleFetch(() => new Response('boom', { status: 500 })) });
    await claimHostname(env, deps, alice.token);
    const res = await post(env, deps, alice.token);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'gts_unavailable', detail: 'publicca_500' });
  });

  it('refuses the 11th mint in 24 hours for one device with 429 and Retry-After, while another device still mints', async () => {
    const { env, deps, alice, alice2 } = await setup();
    await claimHostname(env, deps, alice.token);
    await claimHostname(env, deps, alice2.token);
    for (let i = 0; i < 10; i++) {
      expect((await post(env, deps, alice.token)).status).toBe(200);
      deps.clock.advance(60_000);
    }
    const before = googleCalls(deps).length;
    const limited = await post(env, deps, alice.token);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(googleCalls(deps)).toHaveLength(before);

    expect((await post(env, deps, alice2.token)).status).toBe(200);
  });

  it('answers 401 without a valid device token', async () => {
    const { env, deps } = await setup();
    expect((await post(env, deps, null)).status).toBe(401);
    expect((await post(env, deps, 'not-a-token')).status).toBe(401);
    expect(deps.fetchCalls).toHaveLength(0);
  });
});
