/** PAN-5800: a bot sign-in that names no machine (pick_machine=1) picks the machine after GitHub. */
import { describe, expect, it } from 'vitest';
import {
  DEVICE_GRANT_TTL_MS,
  machineChosenMessage,
  NAMES_ARE_CLAIMS_MESSAGE,
  PICK_EXPIRED_MESSAGE,
  PICK_ONLY_YOUR_SIGN_IN_MESSAGE,
  TOKEN_POWER_MESSAGE,
} from '../../../../services/account/src/device-flow.ts';
import { verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import type { DirectoryMachine, DirectoryView } from '../../../../services/account/src/directory-view.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { MACHINE_NOT_IN_ACCOUNT_MESSAGE, MACHINES_UNAVAILABLE_MESSAGE, NO_MACHINES_MESSAGE } from '../../../../services/account/src/machine-picker.ts';
import { escapeHtml } from '../../../../services/account/src/pages.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, makeRc, TEST_BASE_URL, TEST_OWNER_GITHUB_ID, type TestDeps } from './helpers/harness.ts';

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

async function issuePick(env: Env, deps: TestDeps): Promise<CodeResponse> {
  return issue(env, deps, { pick_machine: '1', client_name: 'Grok Bot' });
}

function openLink(env: Env, deps: TestDeps, userCode: string) {
  return call('GET', `/activate?user_code=${userCode.replace('-', '')}`, { env, deps, ip: BROWSER_IP });
}

/** Opens a pick grant's link, which goes straight to GitHub, and finishes the GitHub leg: the picker page. */
async function pickViaLink(env: Env, deps: TestDeps, userCode: string): Promise<{ status: number; page: string; pickToken: string }> {
  const link = await openLink(env, deps, userCode);
  expect(link.status).toBe(302);
  expect(link.headers.get('Location')).toContain('https://github.com/login/oauth/authorize');
  const res = await callback(env, deps, stateOf(link));
  const page = await res.text();
  const pickToken = /name="pick_token" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? '';
  return { status: res.status, page, pickToken };
}

function choose(env: Env, deps: TestDeps, fields: Record<string, string>, origin = true) {
  const body = form(fields);
  return call('POST', '/activate/machine', { env, deps, ip: BROWSER_IP, ...(origin ? withOrigin(body) : body) });
}

function radios(page: string): string[] {
  return page.match(/<input type="radio"[^>]*>/g) ?? [];
}

async function grantRow(env: Env): Promise<Record<string, unknown> | null> {
  return dbOf(env).prepare('SELECT * FROM device_grants').first<Record<string, unknown>>();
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

describe('a pick grant goes straight to GitHub and comes back to the machine picker (PAN-5800 FR-3 to FR-6)', () => {
  it('the link answers 302 to GitHub, and the callback lists the one machine preselected', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const picker = await pickViaLink(env, deps, code.user_code);
    expect(picker.status).toBe(200);
    const found = radios(picker.page);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('value="env-1"');
    expect(found[0]).toContain(' checked');
    expect(picker.page).toContain('desk');
    expect(picker.page).toContain('>Connect</button>');
    expect(picker.pickToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('with two machines both are listed and neither is preselected', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk'), machine('env-2', 'laptop', false)]) });
    const code = await issuePick(env, deps);
    const picker = await pickViaLink(env, deps, code.user_code);
    const found = radios(picker.page);
    expect(found).toHaveLength(2);
    for (const radio of found) expect(radio).not.toContain('checked');
    expect(picker.page).toContain('(offline)');
  });

  it('the picker carries the bot name claim, the claims notice, the place and age, the token power and the warning', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { page } = await pickViaLink(env, deps, code.user_code);
    expect(page).toContain('<strong>Grok Bot</strong>');
    expect(page).toContain(escapeHtml(NAMES_ARE_CLAIMS_MESSAGE));
    expect(page).toContain(escapeHtml(TOKEN_POWER_MESSAGE));
    expect(page).toContain(escapeHtml(PICK_ONLY_YOUR_SIGN_IN_MESSAGE));
    expect(page).toContain('Requested from an unknown location less than a minute ago.');
  });

  it('the link GET leaves the device_grants row unchanged and the next poll is authorization_pending', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const before = await grantRow(env);
    const link = await openLink(env, deps, code.user_code);
    expect(link.status).toBe(302);
    expect(await grantRow(env)).toEqual(before);
    expect(await (await poll(env, deps, code.device_code)).json()).toEqual({ error: 'authorization_pending' });
  });

  it('the 31st link GET from one IP inside 15 minutes answers 429', async () => {
    const { env, deps } = setup();
    const code = await issuePick(env, deps);
    for (let i = 0; i < 30; i++) expect((await openLink(env, deps, code.user_code)).status).toBe(302);
    const limited = await openLink(env, deps, code.user_code);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).not.toBeNull();
  });

  it('a typed code goes to GitHub, and after the callback the grant stays pending with user_id set', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const submit = await call('POST', '/activate', { env, deps, ip: BROWSER_IP, ...withOrigin(form({ user_code: code.user_code })) });
    expect(submit.status).toBe(302);
    expect(submit.headers.get('Location')).toContain('https://github.com/login/oauth/authorize');
    const res = await callback(env, deps, stateOf(submit));
    expect(res.status).toBe(200);
    const row = await grantRow(env);
    expect(row).toMatchObject({ status: 'pending', pick_machine: 1, target_environment_id: null });
    expect(row?.user_id).toEqual(expect.any(String));
    expect(row?.pick_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await (await poll(env, deps, code.device_code)).json()).toEqual({ error: 'authorization_pending' });
  });

  it('an unreadable directory shows the unavailable message and Check again, and no Connect', async () => {
    const { env, deps } = setup();
    const code = await issuePick(env, deps);
    const { page, pickToken } = await pickViaLink(env, deps, code.user_code);
    expect(page).toContain(escapeHtml(MACHINES_UNAVAILABLE_MESSAGE));
    expect(page).toContain('>Check again</button>');
    expect(page).not.toContain('>Connect</button>');
    expect(radios(page)).toHaveLength(0);
    expect(pickToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an account with no machines shows the no-machines message and Check again, and no Connect', async () => {
    const { env, deps } = setup({ view: viewOf([]) });
    const code = await issuePick(env, deps);
    const { page } = await pickViaLink(env, deps, code.user_code);
    expect(page).toContain(escapeHtml(NO_MACHINES_MESSAGE));
    expect(page).toContain('>Check again</button>');
    expect(page).not.toContain('>Connect</button>');
  });

  it('a refused sign-in denies the pick grant as today', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]), identity: { githubId: 9001, login: 'stranger' } });
    const code = await issuePick(env, deps);
    const link = await openLink(env, deps, code.user_code);
    const res = await callback(env, deps, stateOf(link));
    expect(res.status).toBe(403);
    expect(radios(await res.text())).toHaveLength(0);
    expect(await (await poll(env, deps, code.device_code)).json()).toEqual({ error: 'access_denied' });
  });

  it('a grant without pick_machine still shows the confirm step on its link', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issue(env, deps, { client_name: 'Grok Bot' });
    const page = await openLink(env, deps, code.user_code);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('>Authorize</button>');
  });
});

describe('POST /activate/machine approves the pick grant with the chosen machine (PAN-5800 FR-7, FR-8)', () => {
  it('Connect approves once, and the next poll carries the machine beside a valid token', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk'), machine('env-2', 'laptop', false)]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    const res = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-2' });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('Machine chosen');
    expect(page).toContain(escapeHtml(machineChosenMessage('laptop')));
    expect(await grantRow(env)).toMatchObject({ status: 'approved', target_environment_id: 'env-2', target_label: 'laptop', pick_token_hash: null });

    const poll1 = await poll(env, deps, code.device_code);
    expect(poll1.status).toBe(200);
    const body = (await poll1.json()) as { access_token: string; device_id: string; target_environment_id: string; target_label: string };
    expect(body).toMatchObject({ target_environment_id: 'env-2', target_label: 'laptop' });
    // PAN-5888: the environment is free, but a pick grant's device never takes the requester-named environment.
    expect(await verifyDeviceToken(makeRc({ env, deps }), body.access_token)).toMatchObject({ ok: true, deviceId: body.device_id, environmentId: '' });
  });

  it('a second post of the same form answers 400 expired and leaves the grant unchanged', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    expect((await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' })).status).toBe(200);
    const before = await grantRow(env);
    const again = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain(escapeHtml(PICK_EXPIRED_MESSAGE));
    expect(await grantRow(env)).toEqual(before);
  });

  it('a post without a same-origin Origin answers 403, and a malformed pick token answers 400', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    expect((await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' }, false)).status).toBe(403);
    const short = await choose(env, deps, { pick_token: pickToken.slice(1), environment_id: 'env-1' });
    expect(short.status).toBe(400);
    expect(await short.text()).toContain(escapeHtml(PICK_EXPIRED_MESSAGE));
    expect(await grantRow(env)).toMatchObject({ status: 'pending' });
  });

  it('a machine not in the directory answers 400 with the picker and its error; the grant stays pending', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    const res = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-9' });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain(escapeHtml(MACHINE_NOT_IN_ACCOUNT_MESSAGE));
    expect(page).toContain(`name="pick_token" value="${pickToken}"`);
    expect(await grantRow(env)).toMatchObject({ status: 'pending', target_environment_id: null });
  });

  it('an unreadable directory answers 503 with the picker and the unavailable message; the grant stays pending', async () => {
    const { env, deps } = setup();
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    const res = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' });
    expect(res.status).toBe(503);
    const page = await res.text();
    expect(page.split(escapeHtml(MACHINES_UNAVAILABLE_MESSAGE))).toHaveLength(2);
    expect(page).not.toContain('>Connect</button>');
    expect(await grantRow(env)).toMatchObject({ status: 'pending', target_environment_id: null });
  });

  it('Check again (no environment_id) renders the picker with the same pick token; the grant stays pending', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    const res = await choose(env, deps, { pick_token: pickToken });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain(`name="pick_token" value="${pickToken}"`);
    expect(radios(page)).toHaveLength(1);
    expect(await grantRow(env)).toMatchObject({ status: 'pending' });
  });

  it('after the grant expires a post answers 400 expired', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    deps.clock.advance(DEVICE_GRANT_TTL_MS);
    const res = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(escapeHtml(PICK_EXPIRED_MESSAGE));
  });

  it('a second GitHub leg replaces the pick token: the first picker answers 400, the second approves', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', 'desk')]) });
    const code = await issuePick(env, deps);
    const first = await pickViaLink(env, deps, code.user_code);
    const second = await pickViaLink(env, deps, code.user_code);
    expect(second.pickToken).not.toBe(first.pickToken);
    expect((await choose(env, deps, { pick_token: first.pickToken, environment_id: 'env-1' })).status).toBe(400);
    expect((await choose(env, deps, { pick_token: second.pickToken, environment_id: 'env-1' })).status).toBe(200);
  });

  it('a directory label with HTML is stored as given and escaped on the confirmation page', async () => {
    const { env, deps } = setup({ view: viewOf([machine('env-1', '<b>desk</b>')]) });
    const code = await issuePick(env, deps);
    const { pickToken } = await pickViaLink(env, deps, code.user_code);
    const res = await choose(env, deps, { pick_token: pickToken, environment_id: 'env-1' });
    const page = await res.text();
    expect(page).toContain('&lt;b&gt;desk&lt;/b&gt;');
    expect(page).not.toContain('<b>desk</b>');
    expect(await grantRow(env)).toMatchObject({ target_label: '<b>desk</b>' });
  });
});
