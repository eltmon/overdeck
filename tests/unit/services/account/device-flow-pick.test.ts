/** PAN-5800: a bot sign-in that names no machine (pick_machine=1) picks the machine after GitHub. */
import { describe, expect, it } from 'vitest';
import type { DirectoryMachine, DirectoryView } from '../../../../services/account/src/directory-view.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, TEST_BASE_URL, TEST_OWNER_GITHUB_ID, type TestDeps } from './helpers/harness.ts';

const ENV_ID = '11111111-2222-4333-8444-555555555555';
const OWNER: GitHubIdentity = { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' };
const CLI_IP = '192.0.2.50';
const BROWSER_IP = '198.51.100.50';
const ORIGIN = { Origin: TEST_BASE_URL };

interface CodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

function machine(environmentId: string, label: string, online = true): DirectoryMachine {
  return { environmentId, label, online, lastSeenAt: '2026-12-01T00:00:00.000Z', serverVersion: '0.80.0', deviceId: `d-${environmentId}` };
}

function viewOf(machines: DirectoryMachine[]): DirectoryView {
  return { machines, relay: { month: '2026-12', bytesUsed: 0, capBytes: 50_000_000_000, stopped: false } };
}

/** A fake DIRECTORY namespace whose stub answers every fetch with `view` as JSON (D-14: local, like directory-view.test.ts). */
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

function setup(opts: { view?: DirectoryView | null; identity?: GitHubIdentity } = {}) {
  const env = makeEnv(opts.view ? { DIRECTORY: fakeDirectory(opts.view) } : {});
  const deps = makeDeps({ now: Date.UTC(2026, 11, 2, 12), fetch: githubMock({ identity: opts.identity ?? OWNER }).fetch });
  return { env, deps };
}

async function issue(env: Env, deps: TestDeps, extra: Record<string, string> = {}): Promise<CodeResponse> {
  const res = await call('POST', '/oauth/device/code', { env, deps, ip: CLI_IP, ...form({ platform: 'linux-x64', environment_id: ENV_ID, ...extra }) });
  expect(res.status).toBe(200);
  return (await res.json()) as CodeResponse;
}

function withOrigin(f: { body: string; headers: Record<string, string> }) {
  return { body: f.body, headers: { ...f.headers, ...ORIGIN } };
}

function poll(env: Env, deps: TestDeps, deviceCode: string) {
  return call('POST', '/oauth/token', { env, deps, ip: CLI_IP, ...form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }) });
}

function stateOf(res: Response): string {
  return /__Host-od_state=([0-9a-f]{64});/.exec(res.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
}

function callback(env: Env, deps: TestDeps, state: string) {
  return call('GET', `/auth/github/callback?code=gh&state=${state}`, { env, deps, ip: BROWSER_IP, headers: { Cookie: `__Host-od_state=${state}` } });
}

/** Today's approval of a grant without pick_machine: the confirm step, then the GitHub leg. */
async function approveWithoutPick(env: Env, deps: TestDeps, userCode: string) {
  const normalized = userCode.replace('-', '');
  const confirm = await call('POST', '/activate/confirm', { env, deps, ip: BROWSER_IP, ...withOrigin(form({ user_code: normalized })) });
  expect(confirm.status).toBe(302);
  const done = await callback(env, deps, stateOf(confirm));
  expect(done.status).toBe(200);
}

async function storedPick(env: Env): Promise<number | null> {
  return dbOf(env).prepare('SELECT pick_machine FROM device_grants').first<number>('pick_machine');
}

describe('POST /oauth/device/code stores pick_machine (PAN-5800 FR-2)', () => {
  it('pick_machine=1 stores 1 and the response keeps the six RFC keys', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps, { pick_machine: '1' });
    expect(await storedPick(env)).toBe(1);
    expect(Object.keys(code).sort()).toEqual(['device_code', 'expires_in', 'interval', 'user_code', 'verification_uri', 'verification_uri_complete']);
  });

  it.each([
    ['true', { pick_machine: 'true' }],
    ['0', { pick_machine: '0' }],
    ['absent', {}],
  ])('pick_machine %s stores 0 and the response keeps the six RFC keys', async (_name, extra) => {
    const { env, deps } = setup();
    const code = await issue(env, deps, extra);
    expect(await storedPick(env)).toBe(0);
    expect(Object.keys(code).sort()).toEqual(['device_code', 'expires_in', 'interval', 'user_code', 'verification_uri', 'verification_uri_complete']);
  });
});

describe('the device-code token response carries the picked machine (PAN-5800 FR-8, FR-9)', () => {
  it('a grant with a target returns target_environment_id and target_label beside the token', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps);
    await approveWithoutPick(env, deps, code.user_code);
    await dbOf(env).prepare('UPDATE device_grants SET target_environment_id = ?, target_label = ?').bind('env-1', 'desk').run();
    const res = await poll(env, deps, code.device_code);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ token_type: 'Bearer', target_environment_id: 'env-1', target_label: 'desk' });
    expect(typeof body.access_token).toBe('string');
  });

  it('a grant without a target returns exactly access_token, token_type, device_id and label', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps);
    await approveWithoutPick(env, deps, code.user_code);
    const res = await poll(env, deps, code.device_code);
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object).sort()).toEqual(['access_token', 'device_id', 'label', 'token_type']);
  });

  it('a target with a null label defaults target_label to the environment id', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps);
    await approveWithoutPick(env, deps, code.user_code);
    await dbOf(env).prepare('UPDATE device_grants SET target_environment_id = ?, target_label = NULL').bind('env-1').run();
    const body = (await (await poll(env, deps, code.device_code)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ target_environment_id: 'env-1', target_label: 'env-1' });
  });
});
