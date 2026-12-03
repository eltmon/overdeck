/** PAN-5888: a sign-in that names the environment of a recently removed device gets a notice step after GitHub. */
import { describe, expect, it } from 'vitest';
import {
  CODE_EXPIRED_MESSAGE,
  DEVICE_CONNECTED_MESSAGE,
  DEVICE_GRANT_TTL_MS,
  RECENT_REMOVAL_WINDOW_MS,
  recentRemovalMessage,
  REMOVED_DURING_SIGN_IN_MESSAGE,
} from '../../../../services/account/src/device-flow.ts';
import { verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import type { DirectoryView } from '../../../../services/account/src/directory-view.ts';
import { reduceClient } from '../../../../services/connect/src/client-state.ts';
import { EMPTY_DIRECTORY } from '../../../../services/connect/src/directory-state.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { escapeHtml } from '../../../../services/account/src/pages.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, makeRc, TEST_BASE_URL, TEST_OWNER_GITHUB_ID, type TestDeps } from './helpers/harness.ts';

const ENV_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ENV_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const OWNER: GitHubIdentity = { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' };
const CLI_IP = '192.0.2.50';
const BROWSER_IP = '198.51.100.50';
const ORIGIN = { Origin: TEST_BASE_URL };
const DAY_MS = 24 * 60 * 60 * 1000;

interface CodeResponse {
  device_code: string;
  user_code: string;
}

/** A fake DIRECTORY namespace answering every fetch with `view` (as in device-flow-pick.test.ts). */
function fakeDirectory(view: DirectoryView): DurableObjectNamespace {
  return {
    idFromName(name: string) {
      return { name } as unknown as DurableObjectId;
    },
    get() {
      return {
        async fetch() {
          return Response.json(view);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

const VIEW: DirectoryView = {
  machines: [{ environmentId: ENV_ID, label: 'desk', online: true, lastSeenAt: '2026-12-01T00:00:00.000Z', serverVersion: '0.93.0', deviceId: 'd-1' }],
  relay: { month: '2026-12', bytesUsed: 0, capBytes: 50_000_000_000, stopped: false },
};

/**
 * Whether the connect directory accepts a connector's `hello-client` with this device token: the token's identity as
 * verifyDeviceToken reports it, the connector's client id as the frame's clientId (the id it signed in with).
 */
async function helloClientAccepted(env: Env, deps: TestDeps, token: string, clientId: string): Promise<boolean> {
  const verified = await verifyDeviceToken(makeRc({ env, deps }), token);
  if (!verified.ok) return false;
  const result = reduceClient(
    EMPTY_DIRECTORY,
    {
      kind: 'hello-client',
      registeredAs: null,
      identity: { deviceId: verified.deviceId, environmentId: verified.environmentId, plan: 'free', maxDevices: 3 },
      frame: { type: 'hello-client', protocol: 1, clientId, label: 'Grok Bot', publicKeyHex: 'ab'.repeat(32), appVersion: '1.0.0', platform: 'node' },
    },
    { now: deps.clock.now, online: new Set(), stunUrls: [], relayCapBytes: 50_000_000_000, turnConfigured: false },
  );
  return result.state.clients.some((c) => c.clientId === clientId);
}

function setup() {
  const env = makeEnv({ DIRECTORY: fakeDirectory(VIEW) });
  const deps = makeDeps({ now: Date.UTC(2026, 11, 3, 12), fetch: githubMock({ identity: OWNER }).fetch });
  return { env, deps };
}

function withOrigin(f: { body: string; headers: Record<string, string> }) {
  return { body: f.body, headers: { ...f.headers, ...ORIGIN } };
}

async function issue(env: Env, deps: TestDeps, extra: Record<string, string> = {}): Promise<CodeResponse> {
  const res = await call('POST', '/oauth/device/code', { env, deps, ip: CLI_IP, ...form({ platform: 'linux-x64', environment_id: ENV_ID, ...extra }) });
  expect(res.status).toBe(200);
  return (await res.json()) as CodeResponse;
}

function stateOf(res: Response): string {
  return /__Host-od_state=([0-9a-f]{64});/.exec(res.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
}

/** Authorize on the confirm step and finish the GitHub leg: the callback's page. */
async function authorize(env: Env, deps: TestDeps, userCode: string): Promise<{ status: number; page: string }> {
  const confirm = await call('POST', '/activate/confirm', { env, deps, ip: BROWSER_IP, ...withOrigin(form({ user_code: userCode.replace('-', '') })) });
  expect(confirm.status).toBe(302);
  const state = stateOf(confirm);
  const res = await call('GET', `/auth/github/callback?code=gh&state=${state}`, { env, deps, ip: BROWSER_IP, headers: { Cookie: `__Host-od_state=${state}` } });
  return { status: res.status, page: await res.text() };
}

async function poll(env: Env, deps: TestDeps, deviceCode: string): Promise<{ status: number; body: Record<string, unknown> }> {
  deps.clock.advance(6_000);
  const res = await call('POST', '/oauth/token', {
    env,
    deps,
    ip: CLI_IP,
    ...form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, current_token: '' }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function stepTokenOf(page: string): string {
  return /name="step_token" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? '';
}

function continueStep(env: Env, deps: TestDeps, stepToken: string, origin = true) {
  const body = form({ step_token: stepToken });
  return call('POST', '/activate/continue', { env, deps, ip: BROWSER_IP, ...(origin ? withOrigin(body) : body) });
}

/** Opens a pick grant's link (straight to GitHub) and finishes the GitHub leg: the step or the picker page. */
async function pickLeg(env: Env, deps: TestDeps, userCode: string): Promise<string> {
  const link = await call('GET', `/activate?user_code=${userCode.replace('-', '')}`, { env, deps, ip: BROWSER_IP });
  expect(link.status).toBe(302);
  const state = stateOf(link);
  const res = await call('GET', `/auth/github/callback?code=gh&state=${state}`, { env, deps, ip: BROWSER_IP, headers: { Cookie: `__Host-od_state=${state}` } });
  expect(res.status).toBe(200);
  return res.text();
}

function pickTokenOf(page: string): string {
  return /name="pick_token" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? '';
}

function choose(env: Env, deps: TestDeps, pickToken: string) {
  return call('POST', '/activate/machine', { env, deps, ip: BROWSER_IP, ...withOrigin(form({ pick_token: pickToken, environment_id: ENV_ID })) });
}

/** A full sign-in with no recent removal: the token. */
async function signIn(env: Env, deps: TestDeps, extra: Record<string, string> = {}): Promise<string> {
  const code = await issue(env, deps, extra);
  const done = await authorize(env, deps, code.user_code);
  expect(done.status).toBe(200);
  expect(done.page).not.toContain('step_token');
  const token = await poll(env, deps, code.device_code);
  expect(token.status).toBe(200);
  return token.body['access_token'] as string;
}

/** Signs the device of `token` out (revoked_by 'user') and returns the revoke time. */
async function signOut(env: Env, deps: TestDeps, token: string): Promise<number> {
  const me = await call('GET', '/v1/me', { env, deps, headers: { Authorization: `Bearer ${token}` } });
  const deviceId = ((await me.json()) as { deviceId: string }).deviceId;
  const at = deps.clock.now;
  const res = await call('DELETE', `/v1/devices/${deviceId}`, { env, deps, headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(204);
  return at;
}

describe('the recent-removal step (PAN-5888)', () => {
  it('holds a sign-in for a recently removed machine until Continue, then approves it once', async () => {
    const { env, deps } = setup();
    const removedAt = await signOut(env, deps, await signIn(env, deps));
    deps.clock.advance(DAY_MS);

    const code = await issue(env, deps);
    const step = await authorize(env, deps, code.user_code);
    expect(step.status).toBe(200);
    expect(step.page).toContain(escapeHtml(recentRemovalMessage(removedAt)));
    expect(step.page).toContain('2026-12-03 (UTC)');
    expect(step.page).toContain('<form method="post" action="/activate/continue">');
    const stepToken = stepTokenOf(step.page);
    expect(stepToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await poll(env, deps, code.device_code)).body['error']).toBe('authorization_pending');

    expect((await continueStep(env, deps, stepToken, false)).status).toBe(403);
    expect((await poll(env, deps, code.device_code)).body['error']).toBe('authorization_pending');

    const ok = await continueStep(env, deps, stepToken);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain(escapeHtml(DEVICE_CONNECTED_MESSAGE));
    const again = await continueStep(env, deps, stepToken);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain(escapeHtml(CODE_EXPIRED_MESSAGE));

    const token = await poll(env, deps, code.device_code);
    expect(token.status).toBe(200);
    expect(token.body['access_token']).toMatch(/^odd_/);
  });

  it('refuses a malformed or unknown step token', async () => {
    const { env, deps } = setup();
    expect((await continueStep(env, deps, 'nope')).status).toBe(400);
    expect((await continueStep(env, deps, 'a'.repeat(64))).status).toBe(400);
  });

  it('a second GitHub leg replaces the step token', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    const code = await issue(env, deps);
    const first = stepTokenOf((await authorize(env, deps, code.user_code)).page);
    const second = stepTokenOf((await authorize(env, deps, code.user_code)).page);
    expect(second).not.toBe(first);
    expect((await continueStep(env, deps, first)).status).toBe(400);
    expect((await continueStep(env, deps, second)).status).toBe(200);
  });

  it('shows no step once the removal is older than the window', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    deps.clock.advance(RECENT_REMOVAL_WINDOW_MS + DAY_MS);
    await signIn(env, deps);
  });

  it('shows no step for another environment', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    await signIn(env, deps, { environment_id: OTHER_ENV_ID });
  });

  it('shows no step while an active device holds the environment', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    const code = await issue(env, deps);
    expect((await continueStep(env, deps, stepTokenOf((await authorize(env, deps, code.user_code)).page))).status).toBe(200);
    expect((await poll(env, deps, code.device_code)).status).toBe(200);
    // The machine holds its environment again: a sign-in without proof gets an unbound device, so no notice.
    await signIn(env, deps);
  });

  it('ignores devices revoked by account deletion', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    await dbOf(env).prepare("UPDATE devices SET revoked_by = 'account-deletion'").run();
    await signIn(env, deps);
  });

  it('refuses to bind at exchange when the device was removed after the callback approved the grant', async () => {
    const { env, deps } = setup();
    const holder = await signIn(env, deps);
    // The environment is held at the callback, so the grant is approved with no step.
    const code = await issue(env, deps);
    const done = await authorize(env, deps, code.user_code);
    expect(done.page).not.toContain('step_token');
    await signOut(env, deps, holder);
    const token = await poll(env, deps, code.device_code);
    expect(token.status).toBe(400);
    expect(token.body).toEqual({ error: 'access_denied', error_description: REMOVED_DURING_SIGN_IN_MESSAGE });
    // Signing in again shows the step.
    const again = await issue(env, deps);
    expect(stepTokenOf((await authorize(env, deps, again.user_code)).page)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to bind at exchange when another removal follows the confirmed one', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    deps.clock.advance(60_000);
    const confirmed = await issue(env, deps);
    expect((await continueStep(env, deps, stepTokenOf((await authorize(env, deps, confirmed.user_code)).page))).status).toBe(200);
    // A second device takes the environment through its own confirmed step, then is removed.
    deps.clock.advance(60_000);
    const other = await issue(env, deps);
    expect((await continueStep(env, deps, stepTokenOf((await authorize(env, deps, other.user_code)).page))).status).toBe(200);
    const otherToken = await poll(env, deps, other.device_code);
    expect(otherToken.status).toBe(200);
    deps.clock.advance(60_000);
    await signOut(env, deps, otherToken.body['access_token'] as string);

    const token = await poll(env, deps, confirmed.device_code);
    expect(token.status).toBe(400);
    expect(token.body['error']).toBe('access_denied');
  });

  it('a confirmed step binds the environment at exchange', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    deps.clock.advance(60_000);
    const code = await issue(env, deps);
    expect((await continueStep(env, deps, stepTokenOf((await authorize(env, deps, code.user_code)).page))).status).toBe(200);
    const token = await poll(env, deps, code.device_code);
    expect(token.status).toBe(200);
    expect(await verifyDeviceToken(makeRc({ env, deps }), token.body['access_token'] as string)).toMatchObject({ ok: true, environmentId: ENV_ID });
  });

  it('Continue on an expired grant answers 400', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    const code = await issue(env, deps);
    const stepToken = stepTokenOf((await authorize(env, deps, code.user_code)).page);
    deps.clock.advance(DEVICE_GRANT_TTL_MS + 1);
    const res = await continueStep(env, deps, stepToken);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(escapeHtml(CODE_EXPIRED_MESSAGE));
  });

  it('a pick grant binds its client id, and the directory accepts the connector (no removal, no step)', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
    const picker = await pickLeg(env, deps, code.user_code);
    expect(picker).not.toContain('step_token');
    expect((await choose(env, deps, pickTokenOf(picker))).status).toBe(200);
    const token = await poll(env, deps, code.device_code);
    expect(token.status).toBe(200);
    const accessToken = token.body['access_token'] as string;
    expect(await verifyDeviceToken(makeRc({ env, deps }), accessToken)).toMatchObject({ ok: true, environmentId: ENV_ID });
    expect(await helloClientAccepted(env, deps, accessToken, ENV_ID)).toBe(true);

    // The check itself: a second connector sign-in while the first holds the id gets an unbound device, refused.
    const second = await issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
    expect((await choose(env, deps, pickTokenOf(await pickLeg(env, deps, second.user_code)))).status).toBe(200);
    const unbound = await poll(env, deps, second.device_code);
    expect(unbound.status).toBe(200);
    expect(await helloClientAccepted(env, deps, unbound.body['access_token'] as string, ENV_ID)).toBe(false);
  });

  it('a pick grant for a recently removed environment shows the step before the picker, then binds', async () => {
    const { env, deps } = setup();
    await signOut(env, deps, await signIn(env, deps));
    deps.clock.advance(60_000);
    const code = await issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
    const step = await pickLeg(env, deps, code.user_code);
    expect(step).toContain('<form method="post" action="/activate/continue">');
    expect(step).not.toContain('pick_token');
    const stepToken = stepTokenOf(step);

    // The step token is not a pick token.
    expect((await choose(env, deps, stepToken)).status).toBe(400);

    const continued = await continueStep(env, deps, stepToken);
    expect(continued.status).toBe(200);
    const picker = await continued.text();
    const pickToken = pickTokenOf(picker);
    expect(pickToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await poll(env, deps, code.device_code)).body['error']).toBe('authorization_pending');
    // The pick token is not a step token, and the step token is used up.
    expect((await continueStep(env, deps, pickToken)).status).toBe(400);
    expect((await continueStep(env, deps, stepToken)).status).toBe(400);

    expect((await choose(env, deps, pickToken)).status).toBe(200);
    const token = await poll(env, deps, code.device_code);
    expect(token.status).toBe(200);
    expect(await helloClientAccepted(env, deps, token.body['access_token'] as string, ENV_ID)).toBe(true);
  });

  it('a pick grant whose environment lost its device after the picker is refused at exchange, and binds after the step', async () => {
    const { env, deps } = setup();
    const holder = await signIn(env, deps);
    // The environment is held at the callback, so the picker comes with no step.
    const code = await issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
    const picker = await pickLeg(env, deps, code.user_code);
    expect(picker).not.toContain('step_token');
    expect((await choose(env, deps, pickTokenOf(picker))).status).toBe(200);
    await signOut(env, deps, holder);
    const refused = await poll(env, deps, code.device_code);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'access_denied', error_description: REMOVED_DURING_SIGN_IN_MESSAGE });

    const again = await issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
    const continued = await continueStep(env, deps, stepTokenOf(await pickLeg(env, deps, again.user_code)));
    expect((await choose(env, deps, pickTokenOf(await continued.text()))).status).toBe(200);
    const token = await poll(env, deps, again.device_code);
    expect(token.status).toBe(200);
    expect(await verifyDeviceToken(makeRc({ env, deps }), token.body['access_token'] as string)).toMatchObject({ ok: true, environmentId: ENV_ID });
  });
});
