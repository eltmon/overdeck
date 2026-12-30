import { describe, expect, it } from 'vitest';
import type { DirectoryMachine, DirectoryView } from '../../../../services/account/src/directory-view.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { BILLING_MESSAGE, BROWSER_MACHINE_MARK, INVITE_ONLY_PAID_MESSAGE, REMOVE_NOTE } from '../../../../services/account/src/account-page/page.ts';
import {
  KEEP_APPS_MESSAGE,
  NOTHING_ATTACHED_MESSAGE,
  ONLINE_WARNING,
  UNKNOWN_ATTACHED_MESSAGE,
} from '../../../../services/account/src/account-page/remove-machine.ts';
import { relayHostnameFor } from '../../../../packages/contracts/src/mcp-relay.ts';
import {
  ADD_RELAY_BUTTON,
  ANNUAL_OPTION,
  CHECKOUT_PENDING_MESSAGE,
  FOUNDING_LOCKED_MESSAGE,
  FOUNDING_OPTION,
  lapsedGraceText,
  MANAGE_BILLING_BUTTON,
  MONTHLY_OPTION,
  PAST_DUE_MESSAGE,
  PLAN_LABEL_ANYWHERE,
  PLAN_LABEL_ANYWHERE_RELAY,
  PLAN_LABEL_FREE,
  RELAY_NOT_IN_PLAN_MESSAGE,
  RELAY_OPTION,
  REMOVE_RELAY_BUTTON,
  SUBSCRIBE_BUTTON,
} from '../../../../services/account/src/billing/page-sections.ts';
import { PLAN_NOT_YET_TEXT, PLAN_TODAY_TEXT, TAX_TEXT } from '../../../../services/account/src/billing/catalog.ts';
import { escapeHtml } from '../../../../services/account/src/pages.ts';
import { makeAccountClient, type AccountClient, type AccountUser } from './helpers/account.ts';
import { billingEnv, seedSubscription } from './helpers/billing.ts';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import { call, dbOf, fakeCtx, makeDeps, makeEnv, makeRc, TEST_BASE_URL } from './helpers/harness.ts';

const NOW = Date.UTC(2026, 10, 15, 12);
const TESS: AccountUser = { githubId: 500, login: 'tess' };
const CAP = 50_000_000_000;

interface DirectoryCall {
  name: string;
  path: string;
  method: string;
  body: string;
}

/** A fake DIRECTORY namespace: `answer` decides each response; every call is recorded. */
function fakeDirectory(answer: (path: string, req: Request) => Response | Promise<Response>) {
  const calls: DirectoryCall[] = [];
  const namespace = {
    idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
    get: (id: { name: string }) =>
      ({
        async fetch(input: RequestInfo, init?: RequestInit) {
          const req = new Request(input, init);
          const path = new URL(req.url).pathname;
          calls.push({ name: id.name, path, method: req.method, body: await req.text() });
          return answer(path, req);
        },
      }) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;
  return { namespace, calls };
}

function machine(n: number, online: boolean, label = `machine-${n}`): DirectoryMachine {
  return { environmentId: `env-${n}`, label, online, lastSeenAt: new Date(Date.UTC(2026, 10, n)).toISOString(), serverVersion: `0.7${n}.0`, deviceId: `d-${n}` };
}

function viewOf(machines: DirectoryMachine[], bytesUsed = 0): DirectoryView {
  return { machines, relay: { month: '2026-11', bytesUsed, capBytes: CAP, stopped: bytesUsed >= CAP } };
}

async function seedGrant(env: Env, who: AccountUser, entitlement: 'free' | 'tester', expiresAt: number | null = null) {
  await dbOf(env)
    .prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, expires_at, granted_via) VALUES (?, ?, ?, ?, ?, 'admin-add')")
    .bind(who.githubId, who.login, entitlement, 0, expiresAt)
    .run();
}

/** A signed-in user with a grant and, unless `view` is undefined, a DIRECTORY answering `view`. */
async function signedIn(opts: { entitlement?: 'free' | 'tester'; expiresAt?: number | null; view?: DirectoryView | 'throw' } = {}) {
  const directory = opts.view === undefined
    ? null
    : fakeDirectory(() => {
      if (opts.view === 'throw') throw new Error('directory down');
      return Response.json(opts.view);
    });
  const env = makeEnv(directory ? { DIRECTORY: directory.namespace } : {});
  const deps = makeDeps({ now: NOW });
  await seedGrant(env, TESS, opts.entitlement ?? 'tester', opts.expiresAt ?? null);
  const client = await makeAccountClient(env, deps, 'u-tess', TESS);
  return { env, deps, client, calls: directory?.calls ?? [] };
}

describe('account page (PAN-4959 WI-6)', () => {
  it('shows a tester their plan, relay use with the reset date, and both machines with status', async () => {
    const { client, calls } = await signedIn({ view: viewOf([machine(1, true, 'desk'), machine(2, false, 'laptop')], 12_300_000_000) });
    const res = await client.get();
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const text of [
      '<h1>Your Overdeck account</h1>',
      'Signed in as tess (GitHub id 500)',
      '<h2>Plan</h2>',
      'Tester',
      'Access: No expiry',
      'Paid plans are invite-only for now.',
      '<h2>Relay</h2>',
      '12.3 of 50 GB relay traffic this month',
      'Resets on 2026-12-01 (UTC).',
      '<h2>Machines</h2>',
      '2 machines',
      'desk',
      'laptop',
      'Online',
      'Offline',
      '2026-11-01 00:00 UTC',
      '0.71.0',
      'action="/account/machines/env-1/remove"',
      'Remove signs that machine out of overdeck.ai and frees its place. Sign in on it again to add it back.',
      '<h2 id="plans">Billing</h2>',
      '<h2>Delete account</h2>',
      'Deleting your account signs out every device at once. Then we cancel your plan and delete your connections, machines, phones, payment records, devices and account. This normally takes a moment, but takes longer if a step fails. A few records can stay, for example a record of the deletion for 30 days.',
      '<form method="post" action="/account/delete">',
    ]) {
      expect(body, text).toContain(text);
    }
    expect(body).not.toContain('Relay allowance used');
    expect(calls).toEqual([{ name: 'u-tess', path: '/account-view', method: 'GET', body: '' }]);
    // Sections appear in the FR order.
    const order = ['<h2>Plan</h2>', '<h2>Relay</h2>', '<h2>Machines</h2>', '<h2 id="plans">Billing</h2>', '<h2>Delete account</h2>'].map((h) => body.indexOf(h));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('shows a free account its machine count against the limit and no relay', async () => {
    const { client } = await signedIn({ entitlement: 'free', view: viewOf([machine(1, true)]) });
    const body = await (await client.get()).text();
    expect(body).toContain('Free account');
    expect(body).toContain('1 of 3 machines');
    expect(body).toContain('The relay is not included in the free account.');
    expect(body).not.toContain('relay traffic this month');
  });

  it('says the relay allowance is used when the relay is stopped', async () => {
    const { client } = await signedIn({ view: viewOf([], CAP) });
    const body = await (await client.get()).text();
    expect(body).toContain('50.0 of 50 GB relay traffic this month');
    expect(body).toContain('Relay allowance used; it resets on 2026-12-01.');
    expect(body).toContain('0 machines');
  });

  it('without DIRECTORY, or when the DO throws, says machines and relay are unavailable and shows no Remove form', async () => {
    for (const view of [undefined, 'throw'] as const) {
      const { client } = await signedIn({ view });
      const res = await client.get();
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body.split('Machines and relay use are unavailable right now.')).toHaveLength(3);
      expect(body).not.toContain('/account/machines/');
      expect(body).toContain('Tester');
    }
  });

  it('shows the billing sentence, no dollar sign anywhere, and escapes a hostile label', async () => {
    const { client } = await signedIn({ view: viewOf([machine(1, true, '<script>alert(1)</script>')]) });
    const body = await (await client.get()).text();
    expect(body).toContain('Billing is not available yet. Paid plans are invite-only for now.');
    expect(body).not.toContain('$');
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(body).not.toContain('<script>');
  });

  it('shows an expired free grant as the free plan with its expiry date', async () => {
    const { client } = await signedIn({ entitlement: 'free', expiresAt: Date.UTC(2026, 10, 1), view: viewOf([]) });
    const res = await client.get();
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Free account');
    expect(body).toContain('Expired on 2026-11-01');
  });

  it('shows a future expiry date and the owner as Tester with no expiry', async () => {
    const future = await signedIn({ expiresAt: Date.UTC(2027, 0, 31), view: viewOf([]) });
    expect(await (await future.client.get()).text()).toContain('Access: Expires on 2027-01-31');

    const env = makeEnv();
    const deps = makeDeps({ now: NOW });
    const owner = await makeAccountClient(env, deps, 'u-owner');
    const body = await (await owner.get()).text();
    expect(body).toContain('Tester');
    expect(body).toContain('Access: No expiry');
  });
});

describe('removing a machine from the account page (PAN-4959 WI-7)', () => {
  const REMOVE = (n: number) => `/account/machines/env-${n}/remove`;
  const CONFIRM = (n: number) => `${REMOVE(n)}/confirm`;

  /** The sentence the question carries to the confirm post. */
  async function shownOn(question: Response): Promise<string> {
    const value = /name="shown" value="([^"]*)"/.exec(await question.text())?.[1] ?? '';
    return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
  }

  /** Asks, then confirms what the question showed, as the two buttons do. */
  async function remove(client: AccountClient, n: number): Promise<Response> {
    const shown = await shownOn(await client.post(REMOVE(n)));
    return client.post(CONFIRM(n), { shown });
  }

  const attached = (n: number, online: boolean, extra: Partial<DirectoryMachine> = {}): DirectoryMachine => ({
    ...machine(n, online),
    addedAt: new Date(Date.UTC(2026, 9, n)).toISOString(),
    connections: [],
    webhooks: 0,
    ...extra,
  });

  /** A tester with machines 1 and 2 in the directory and an active devices row for each. */
  async function withMachines(
    opts: { machines?: DirectoryMachine[]; remove?: (req: Request) => Response; view?: () => Response; platforms?: string[] } = {},
  ) {
    const machines = opts.machines ?? [attached(1, true), attached(2, false)];
    const directory = fakeDirectory((path, req) => {
      if (path === '/remove-machine') return opts.remove ? opts.remove(req) : Response.json({ removed: true });
      return opts.view ? opts.view() : Response.json(viewOf(machines));
    });
    const env = makeEnv({ DIRECTORY: directory.namespace });
    const deps = makeDeps({ now: NOW });
    await seedGrant(env, TESS, 'tester');
    const client = await makeAccountClient(env, deps, 'u-tess', TESS);
    for (const n of [1, 2]) {
      await dbOf(env)
        .prepare('INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(`d-${n}`, 'u-tess', `hash-${n}`, opts.platforms?.[n - 1] ?? 'linux-x64', `machine-${n}`, `env-${n}`, 0)
        .run();
    }
    const revoked = async () =>
      (await dbOf(env).prepare('SELECT device_id, revoked_by FROM devices WHERE revoked_at IS NOT NULL ORDER BY device_id').all<{ device_id: string; revoked_by: string }>()).results;
    const removals = () => directory.calls.filter((c) => c.path === '/remove-machine');
    return { env, deps, client, calls: directory.calls, revoked, removals, machines };
  }

  it('the first post shows the question and revokes nothing', async () => {
    const { client, revoked, removals } = await withMachines();
    const res = await client.post(REMOVE(1));
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const text of [
      '<h1>Remove machine-1?</h1>',
      '<p>Linux, added 2026-10-01 00:00 UTC. Online. Last seen 2026-11-01 00:00 UTC.</p>',
      `<p class="muted">${REMOVE_NOTE}</p>`,
      `action="${CONFIRM(1)}"`,
      'Remove this machine',
      '<a href="/account">Cancel</a>',
    ]) {
      expect(body, text).toContain(text);
    }
    expect(body).not.toContain('<script');
    expect(await revoked()).toEqual([]);
    expect(removals()).toEqual([]);
  });

  it('confirm revokes the machine device, removes it from the directory and answers 303 to /account', async () => {
    const { client, revoked, removals } = await withMachines();
    const res = await remove(client, 1);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/account');
    expect(await revoked()).toEqual([{ device_id: 'd-1', revoked_by: 'user' }]);
    expect(removals()).toEqual([{ name: 'u-tess', path: '/remove-machine', method: 'POST', body: '{"environmentId":"env-1"}' }]);
  });

  it('names every connection, the webhook addresses and the Public MCP address', async () => {
    const connections = [
      { provider: 'linear', name: 'Acme' },
      { provider: 'slack', name: 'Acme' },
      { provider: 'google-chat', name: 'Ann Example' },
      { provider: 'jira', name: 'acme.atlassian.net' },
    ];
    const { env, client } = await withMachines({ machines: [attached(1, false, { connections, webhooks: 2 })] });
    await dbOf(env).prepare('INSERT INTO mcp_hostnames (label, user_id, device_id, created_at) VALUES (?, ?, ?, ?)').bind('abc123', 'u-tess', 'd-1', 0).run();
    const body = await (await client.post(REMOVE(1))).text();
    expect(body).toContain(
      `This also disconnects: Linear (workspace Acme), Slack (Acme), Google Chat (Ann Example), Jira (acme.atlassian.net), 2 webhook addresses, the Public MCP address ${relayHostnameFor('abc123')}.`,
    );
    expect(body).toContain(KEEP_APPS_MESSAGE);
    expect(body).not.toContain(NOTHING_ATTACHED_MESSAGE);
  });

  it('counts one webhook address and offers no way to move Jira', async () => {
    const { client } = await withMachines({ machines: [attached(1, false, { connections: [{ provider: 'jira', name: 'a.atlassian.net' }], webhooks: 1 })] });
    const body = await (await client.post(REMOVE(1))).text();
    expect(body).toContain('This also disconnects: Jira (a.atlassian.net), 1 webhook address.');
    expect(body).not.toContain(KEEP_APPS_MESSAGE);
  });

  it('says that nothing else is connected', async () => {
    const { client } = await withMachines();
    const body = await (await client.post(REMOVE(2))).text();
    expect(body).toContain(`<p>${NOTHING_ATTACHED_MESSAGE}</p>`);
    expect(body).not.toContain('This also disconnects');
  });

  it('an older connect Worker: says that it could not read the list', async () => {
    const { client, revoked } = await withMachines({ machines: [machine(1, false)] });
    const body = await (await client.post(REMOVE(1))).text();
    expect(body).toContain(UNKNOWN_ATTACHED_MESSAGE);
    expect(body).not.toContain(NOTHING_ATTACHED_MESSAGE);
    expect((await remove(client, 1)).status).toBe(303);
    expect(await revoked()).toEqual([{ device_id: 'd-1', revoked_by: 'user' }]);
  });

  it('warns for an online machine only', async () => {
    const { client } = await withMachines();
    expect(await (await client.post(REMOVE(1))).text()).toContain(`<p class="warn">${ONLINE_WARNING}</p>`);
    const offline = await (await client.post(REMOVE(2))).text();
    expect(offline).toContain('. Offline. Last seen ');
    expect(offline).not.toContain(ONLINE_WARNING);
  });

  it('a connection added after the question brings it back with 409', async () => {
    const connections: { provider: string; name: string }[] = [];
    const { client, revoked, removals } = await withMachines({ machines: [attached(1, false, { connections })] });
    const shown = await shownOn(await client.post(REMOVE(1)));
    connections.push({ provider: 'slack', name: 'Acme' });
    const res = await client.post(CONFIRM(1), { shown });
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain('What is connected to this machine changed. Check it again.');
    expect(body).toContain('This also disconnects: Slack (Acme).');
    // A post without the field, as a forged or half-loaded form would send it, is asked again too.
    expect((await client.post(CONFIRM(1))).status).toBe(409);
    expect(await revoked()).toEqual([]);
    expect(removals()).toEqual([]);
  });

  it('removes when only the status and the last-seen time changed', async () => {
    const { client, machines, revoked } = await withMachines();
    const shown = await shownOn(await client.post(REMOVE(1)));
    Object.assign(machines[0]!, { online: false, lastSeenAt: new Date(NOW).toISOString() });
    expect((await client.post(CONFIRM(1), { shown })).status).toBe(303);
    expect(await revoked()).toEqual([{ device_id: 'd-1', revoked_by: 'user' }]);
  });

  it('escapes a hostile label and workspace name, and still removes', async () => {
    const hostile = '<script>alert("x")</script>';
    const { client } = await withMachines({ machines: [attached(1, false, { label: hostile, connections: [{ provider: '<b>', name: `${hostile}\nAcme` }] })] });
    const body = await (await client.post(REMOVE(1))).text();
    expect(body).not.toContain('<script');
    expect(body).not.toContain('<b>');
    expect(body).toContain(`<h1>Remove ${escapeHtml(hostile)}?</h1>`);
    expect(body).toContain(escapeHtml(`This also disconnects: <b> (${hostile} Acme).`));
    expect((await remove(client, 1)).status).toBe(303);
  });

  it('two machines with one label show their system and time, a signed-out one too', async () => {
    const { env, client } = await withMachines({
      machines: [attached(1, true, { label: 'desk' }), attached(2, false, { label: 'desk' })],
      platforms: ['linux-x64', 'darwin-arm64'],
    });
    await dbOf(env).prepare("UPDATE devices SET revoked_at = 1, revoked_by = 'user' WHERE device_id = 'd-2'").run();
    const body = await (await client.get()).text();
    expect(body).toContain('<td>desk<br><span class="muted">Linux, added 2026-10-01 00:00 UTC</span></td>');
    expect(body).toContain('<td>desk<br><span class="muted">macOS, added 2026-10-02 00:00 UTC</span></td>');
    expect(await (await client.post(REMOVE(2))).text()).toContain('<p>macOS, added 2026-10-02 00:00 UTC. Offline.');
  });

  it('leaves out an unknown system or time', async () => {
    const { client } = await withMachines({ machines: [attached(1, true), machine(2, false), attached(3, false)], platforms: ['web', 'win32-x64'] });
    const body = await (await client.get()).text();
    expect(body).toContain('<td>machine-1<br><span class="muted">Added 2026-10-01 00:00 UTC</span></td>');
    expect(body).toContain('<td>machine-2<br><span class="muted">Windows</span></td>');
    expect(body).toContain('<td>machine-3<br><span class="muted">Added 2026-10-03 00:00 UTC</span></td>');
    expect(await (await client.post(REMOVE(3))).text()).toContain('<p>Added 2026-10-03 00:00 UTC. Offline.');
  });

  it("marks this browser's machine in the table and on the question", async () => {
    const own = '11111111-2222-4333-8444-555555555555';
    const absent = '99999999-2222-4333-8444-555555555555';
    const mark = `<br>${escapeHtml(BROWSER_MACHINE_MARK)}</td>`;
    const { client } = await withMachines({ machines: [attached(1, false, { environmentId: own }), attached(2, false)] });

    const table = await (await client.get(`/account?machine=${own}`)).text();
    expect(table.split(mark)).toHaveLength(2);
    expect(table).toContain(`<td>machine-1<br><span class="muted">Linux, added 2026-10-01 00:00 UTC</span>${mark}`);
    expect(table).toContain(`<input type="hidden" name="machine" value="${own}">`);

    const path = `/account/machines/${own}/remove`;
    const question = await (await client.post(path, { machine: own })).text();
    expect(question).toContain(`<p>${escapeHtml(BROWSER_MACHINE_MARK)}</p>`);
    expect(question).toContain(`<input type="hidden" name="machine" value="${own}">`);
    expect(question).toContain(`<a href="/account?machine=${own}">Cancel</a>`);
    const confirmed = await client.post(`${path}/confirm`, { machine: own, shown: NOTHING_ATTACHED_MESSAGE });
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get('Location')).toBe(`/account?machine=${own}`);

    // An id of no listed machine, and a value that is no id, mark nothing.
    for (const value of [absent, 'env-1']) {
      const body = await (await client.get(`/account?machine=${value}`)).text();
      expect(body).not.toContain(escapeHtml(BROWSER_MACHINE_MARK));
      expect(await (await client.post(REMOVE(2), { machine: value })).text()).not.toContain(escapeHtml(BROWSER_MACHINE_MARK));
    }
  });

  it('treats a machine the DO already forgot as removed', async () => {
    const { client, revoked } = await withMachines({ remove: () => Response.json({ error: 'unknown_machine' }, { status: 404 }) });
    expect((await remove(client, 2)).status).toBe(303);
    expect(await revoked()).toEqual([{ device_id: 'd-2', revoked_by: 'user' }]);
  });

  it('refuses a post without csrf or from another origin with 403 and revokes nothing, on both routes', async () => {
    const { client, calls, revoked } = await withMachines();
    for (const path of [REMOVE(1), CONFIRM(1)]) {
      const shown = { shown: NOTHING_ATTACHED_MESSAGE };
      expect((await client.post(path, shown, { csrf: null })).status).toBe(403);
      expect((await client.post(path, shown, { csrf: 'ff'.repeat(16) })).status).toBe(403);
      const foreign = await client.post(path, shown, { origin: 'https://evil.example' });
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).toContain('Request rejected.');
    }
    expect(await revoked()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('answers 404 with the page when the machine is not in the directory', async () => {
    const { client, revoked } = await withMachines();
    for (const path of [REMOVE(9), CONFIRM(9)]) {
      const res = await client.post(path);
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).toContain('That machine is no longer in the directory.');
      expect(body).toContain('<h2>Machines</h2>');
    }
    expect(await revoked()).toEqual([]);
  });

  it('answers 503 with the unavailable sentence when the directory throws, revoking nothing', async () => {
    const { client, revoked } = await withMachines({
      view: () => {
        throw new Error('directory down');
      },
    });
    for (const path of [REMOVE(1), CONFIRM(1)]) {
      const res = await client.post(path);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain('Machines and relay use are unavailable right now.');
    }
    expect(await revoked()).toEqual([]);
  });

  it('answers 503 when the directory lists the machine but cannot remove it', async () => {
    const { client } = await withMachines({ remove: () => new Response(null, { status: 500 }) });
    const res = await remove(client, 1);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Machines and relay use are unavailable right now.');
  });
});

describe('revoking a device from the account page (PAN-5888)', () => {
  /** A tester with a machine, a phone and another user's device; tokens are real so a bearer can be tried. */
  async function withDevices() {
    const env = makeEnv();
    const deps = makeDeps({ now: NOW });
    await seedGrant(env, TESS, 'tester');
    const client = await makeAccountClient(env, deps, 'u-tess', TESS);
    const rc = makeRc({ env, deps });
    const desk = await mintDevice(rc, 'u-tess', 'linux-x64', '11111111-2222-4333-8444-555555555555');
    const phone = await mintDevice(rc, 'u-tess', 'ios-arm64', '66666666-7777-4888-9999-aaaaaaaaaaaa');
    await dbOf(env).prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-other', 777, 'other', NOW).run();
    const other = await mintDevice(rc, 'u-other', 'linux-x64', '11111111-2222-4333-8444-555555555555');
    if (!desk.ok || !phone.ok || !other.ok) throw new Error('mint failed');
    const revoked = async () =>
      (await dbOf(env).prepare('SELECT device_id FROM devices WHERE revoked_at IS NOT NULL ORDER BY device_id').all<{ device_id: string }>()).results.map((r) => r.device_id);
    return { env, deps, client, desk, phone, other, revoked };
  }

  it('lists every active device with a Revoke form carrying the csrf field', async () => {
    const { client, desk, phone } = await withDevices();
    const body = await (await client.get()).text();
    expect(body).toContain('<h2>Devices</h2>');
    for (const d of [desk, phone]) {
      expect(body).toContain(`action="/account/devices/${d.deviceId}/revoke"><input type="hidden" name="csrf" value="${client.csrf}">`);
    }
    expect(body).toContain('<td>iPhone</td>');
  });

  it('revokes another device of the user through the session and answers 303 to /account', async () => {
    const { client, phone, revoked } = await withDevices();
    const res = await client.post(`/account/devices/${phone.deviceId}/revoke`);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/account');
    expect(await revoked()).toEqual([phone.deviceId]);
    expect(await (await client.get()).text()).not.toContain(`/account/devices/${phone.deviceId}/revoke`);
  });

  it('refuses a post without csrf, with a wrong csrf or from another origin, revoking nothing', async () => {
    const { client, phone, revoked } = await withDevices();
    expect((await client.post(`/account/devices/${phone.deviceId}/revoke`, {}, { csrf: null })).status).toBe(403);
    expect((await client.post(`/account/devices/${phone.deviceId}/revoke`, {}, { csrf: 'ff'.repeat(16) })).status).toBe(403);
    expect((await client.post(`/account/devices/${phone.deviceId}/revoke`, {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect(await revoked()).toEqual([]);
  });

  it('refuses a device bearer token on the session route, revoking nothing', async () => {
    const { env, deps, desk, phone, revoked } = await withDevices();
    const res = await call('POST', `/account/devices/${phone.deviceId}/revoke`, {
      env,
      deps,
      headers: { Authorization: `Bearer ${desk.token}`, Origin: TEST_BASE_URL, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(res.status).not.toBe(303);
    expect(await res.text()).toContain('Sign in with GitHub');
    expect(await revoked()).toEqual([]);
  });

  it('answers 404 with the page for another user\'s device or one already revoked', async () => {
    const { client, other, phone, revoked } = await withDevices();
    const foreign = await client.post(`/account/devices/${other.deviceId}/revoke`);
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toContain('That device is already signed out.');
    expect(await revoked()).toEqual([]);
    expect((await client.post(`/account/devices/${phone.deviceId}/revoke`)).status).toBe(303);
    expect((await client.post(`/account/devices/${phone.deviceId}/revoke`)).status).toBe(404);
  });
});

describe('deleting the account from the page (PAN-4959 WI-8)', () => {
  /** A vault holder that fails keeps the deletion job open, so the users row (and deleted_at) stays readable. */
  async function deleting(vaultFails = false) {
    const env = makeEnv(vaultFails ? { VAULT: { deleteAccountData: async () => { throw new Error('vault down'); } } } : {});
    const deps = makeDeps({ now: NOW });
    await seedGrant(env, TESS, 'tester');
    const client = await makeAccountClient(env, deps, 'u-tess', TESS);
    const deletedAt = () => dbOf(env).prepare('SELECT deleted_at FROM users WHERE user_id = ?').bind('u-tess').first<number | null>('deleted_at');
    const sessions = () => dbOf(env).prepare("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = 'u-tess'").first<number>('n');
    return { env, deps, client, deletedAt, sessions };
  }

  it('POST /account/delete shows the confirm page and deletes nothing', async () => {
    const { client, deletedAt } = await deleting();
    const res = await client.post('/account/delete');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Deleting your account signs out every device at once. Then we cancel your plan and delete your connections, machines, phones, payment records, devices and account. This normally takes a moment, but takes longer if a step fails. A few records can stay, for example a record of the deletion for 30 days.');
    expect(body).toContain('<form method="post" action="/account/delete/confirm">');
    expect(body).toContain('name="confirm"');
    expect(body).toContain(`<input type="hidden" name="csrf" value="${client.csrf}">`);
    expect(body).toContain('Delete my account');
    expect(body).toContain('<a href="/account">Cancel</a>');
    expect(await deletedAt()).toBeNull();
  });

  it('refuses POST /account/delete and /account/delete/confirm without csrf', async () => {
    const { client, deletedAt } = await deleting();
    expect((await client.post('/account/delete', {}, { csrf: null })).status).toBe(403);
    expect((await client.post('/account/delete/confirm', { confirm: 'tess' }, { csrf: null })).status).toBe(403);
    expect(await deletedAt()).toBeNull();
  });

  it('a login that does not match answers 400 with the confirm page and deletes nothing', async () => {
    const { client, deletedAt, sessions } = await deleting();
    const res = await client.post('/account/delete/confirm', { confirm: 'someone-else' });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('Type your GitHub login to confirm.');
    expect(body).toContain('<form method="post" action="/account/delete/confirm">');
    expect(await deletedAt()).toBeNull();
    expect(await sessions()).toBe(1);
  });

  it('the login in another letter case starts deletion, ends every web session and clears the cookie', async () => {
    const { env, deps, client, deletedAt, sessions } = await deleting(true);
    await dbOf(env)
      .prepare('INSERT INTO user_sessions (session_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind('second-session', 'u-tess', 'x', deps.now(), deps.now() + 1000)
      .run();
    const ctx = fakeCtx();
    const res = await client.post('/account/delete/confirm', { confirm: 'TESS' }, { ctx });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Your account is being deleted.');
    expect(res.headers.get('Set-Cookie')).toMatch(/^__Host-od_account=;/);
    expect(await sessions()).toBe(0);
    expect(ctx.pending).toHaveLength(1);
    await ctx.drain();
    // The job ran with the request; the failing vault keeps it open, so the users row is still there.
    expect(await deletedAt()).toBe(NOW);
    expect(await dbOf(env).prepare('SELECT requested_at, completed_at, last_error FROM deletion_jobs WHERE user_id = ?').bind('u-tess').first()).toEqual({ requested_at: NOW, completed_at: null, last_error: 'vault down' });
    // The old cookie no longer opens the page.
    expect(await (await client.get()).text()).toContain('Sign in with GitHub');
  });
});

describe('account page billing states (PAN-4294 WI-6)', () => {
  const DAY = 86_400_000;
  const PAID_THROUGH = Date.UTC(2027, 0, 2);

  async function billed(opts: { entitlement?: 'free' | 'tester'; billing?: boolean; vault?: boolean } = {}) {
    const directory = fakeDirectory(() => Response.json(viewOf([machine(1, true), machine(2, true), machine(3, true), machine(4, false)], 1_000_000_000)));
    const env = makeEnv({ DIRECTORY: directory.namespace, ...(opts.billing === false ? {} : billingEnv()), ...(opts.vault ? { VAULT: { deleteAccountData: async () => {} } } : {}) });
    const deps = makeDeps({ now: NOW });
    await seedGrant(env, TESS, opts.entitlement ?? 'free');
    const client = await makeAccountClient(env, deps, 'u-tess', TESS);
    return { env, deps, client };
  }

  function billingPart(body: string): string {
    return body.slice(body.indexOf('<h2 id="plans">Billing</h2>'), body.indexOf('<h2>Delete account</h2>'));
  }

  function planPart(body: string): string {
    return body.slice(body.indexOf('<h2>Plan</h2>'), body.indexOf('<h2>Relay</h2>'));
  }

  it('billing unconfigured: the Billing section is BILLING_MESSAGE with no billing form', async () => {
    const { client } = await billed({ billing: false });
    const body = await (await client.get()).text();
    expect(billingPart(body)).toBe(`<h2 id="plans">Billing</h2>\n<p>${BILLING_MESSAGE}</p>\n`);
    expect(body).not.toContain('/account/billing/');
    expect(planPart(body)).toContain(INVITE_ONLY_PAID_MESSAGE);
  });

  it('never subscribed: the subscribe form with every option, the founding places and no invite-only line', async () => {
    const { client } = await billed();
    const body = await (await client.get()).text();
    const billing = billingPart(body);
    for (const text of [
      '<form method="post" action="/account/billing/checkout">',
      'name="csrf" value="01010101010101010101010101010101"',
      `value="monthly"> ${escapeHtml(MONTHLY_OPTION)}`,
      `value="annual" checked> ${escapeHtml(ANNUAL_OPTION)}`,
      `value="founding"> ${escapeHtml(FOUNDING_OPTION)}`,
      '500 founding places left',
      `name="relay" value="1"> ${escapeHtml(RELAY_OPTION)}`,
      `<button type="submit">${SUBSCRIBE_BUTTON}</button>`,
    ]) {
      expect(billing, text).toContain(text);
    }
    expect(planPart(body)).not.toContain(INVITE_ONLY_PAID_MESSAGE);
    expect(billing).not.toContain(MANAGE_BILLING_BUTTON);
  });

  it('one founding place left: the singular', async () => {
    const { client, env } = await billed();
    for (let i = 0; i < 499; i++) await seedSubscription(env, { subscriptionId: `sub_${i}`, userId: `other${i}`, productKey: 'founding_annual', founding: 1, paidThrough: PAID_THROUGH });
    expect(billingPart(await (await client.get()).text())).toContain('1 founding place left');
  });

  it('founding sold out: the founding option is gone', async () => {
    const { client, env } = await billed();
    for (let i = 0; i < 500; i++) await seedSubscription(env, { subscriptionId: `sub_${i}`, userId: `other${i}`, productKey: 'founding_annual', founding: 1, paidThrough: PAID_THROUGH });
    const billing = billingPart(await (await client.get()).text());
    expect(billing).not.toContain('value="founding"');
    expect(billing).not.toContain('founding places left');
    expect(billing).toContain(MONTHLY_OPTION);
  });

  it('checkout=done before Creem confirms: the payment-received line above the form', async () => {
    const { client } = await billed();
    const billing = billingPart(await (await client.get('/account?checkout=done')).text());
    expect(billing).toContain(CHECKOUT_PENDING_MESSAGE);
    expect(billing.indexOf(CHECKOUT_PENDING_MESSAGE)).toBeLessThan(billing.indexOf('/account/billing/checkout'));
  });

  it('paid without the relay: Anywhere, paid-through date, Add the relay, Manage billing, and unlimited machines', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', productKey: 'anywhere_annual', paidThrough: PAID_THROUGH });
    const body = await (await client.get('/account?checkout=done')).text();
    expect(body).toContain(`<h2>Plan</h2>\n<p>${PLAN_LABEL_ANYWHERE}</p>\n<p>Paid through 2027-01-02</p>`);
    expect(body).toContain(RELAY_NOT_IN_PLAN_MESSAGE);
    expect(body).toContain('4 machines');
    const billing = billingPart(body);
    expect(billing).toContain(escapeHtml('Anywhere, annual, $96 a year'));
    expect(billing).toContain(`<input type="hidden" name="action" value="add"><button type="submit">${ADD_RELAY_BUTTON}</button>`);
    expect(billing).toContain(`action="/account/billing/portal"`);
    expect(billing).toContain(escapeHtml(MANAGE_BILLING_BUTTON));
    expect(billing).not.toContain(CHECKOUT_PENDING_MESSAGE);
    expect(billing).not.toContain('/account/billing/checkout');
    expect(planPart(body)).not.toContain(INVITE_ONLY_PAID_MESSAGE);
  });

  it('paid with the relay: Anywhere with the relay, relay traffic and Remove the relay', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', productKey: 'anywhere_monthly_relay', paidThrough: PAID_THROUGH });
    const body = await (await client.get()).text();
    expect(body).toContain(`<p>${PLAN_LABEL_ANYWHERE_RELAY}</p>`);
    expect(body).toContain('1.0 of 50 GB relay traffic this month');
    const billing = billingPart(body);
    expect(billing).toContain(escapeHtml('Anywhere with the relay, monthly, $13 a month with the relay'));
    expect(billing).toContain(`value="remove"><button type="submit">${REMOVE_RELAY_BUTTON}</button>`);
  });

  it('founding: the locked-price line and the founding product', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', productKey: 'founding_annual', founding: 1, paidThrough: PAID_THROUGH });
    const body = await (await client.get()).text();
    expect(body).toContain(FOUNDING_LOCKED_MESSAGE);
    expect(billingPart(body)).toContain(escapeHtml('Anywhere, founding price, $60 a year (founding price)'));
  });

  it('cancelled but still paid: the end date and no relay button', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'canceled', paidThrough: PAID_THROUGH });
    const billing = billingPart(await (await client.get()).text());
    expect(billing).toContain('Cancelled. Ends on 2027-01-02.');
    expect(billing).not.toContain('You can resume it');
    expect(billing).not.toContain('/account/billing/relay');
    // PAN-8156: Creem cannot resume it, so a new plan is offered at once.
    expect(billing).toContain('A new plan starts and is charged today. The days left on the cancelled plan are not added.');
    expect(billing).toContain('action="/account/billing/checkout"');
    expect(billing).toContain('value="founding"');
    expect(billingPart(await (await client.get('/account?checkout=done')).text())).toContain(CHECKOUT_PENDING_MESSAGE);
    expect(billing).toContain(escapeHtml(MANAGE_BILLING_BUTTON));
  });

  it('cancelled at the end of the period: the end date, how to resume, no relay button and no plan choices (PAN-8156)', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'scheduled_cancel', paidThrough: PAID_THROUGH });
    const billing = billingPart(await (await client.get()).text());
    expect(billing).toContain('Cancelled. Ends on 2027-01-02. You can resume it in Manage billing.');
    expect(billing).toContain(escapeHtml(MANAGE_BILLING_BUTTON));
    expect(billing).not.toContain('/account/billing/relay');
    expect(billing).not.toContain('/account/billing/checkout');
  });

  it('says above the plan choices what the plan has today, what it does not have yet, and the tax (PAN-8156)', async () => {
    const { client } = await billed();
    const billing = billingPart(await (await client.get()).text());
    const at = [PLAN_TODAY_TEXT, PLAN_NOT_YET_TEXT, TAX_TEXT, '/account/billing/checkout'].map((text) => billing.indexOf(text));
    expect(at[0]).toBeGreaterThan(0);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(PLAN_NOT_YET_TEXT).toContain('Not available yet: the 100 GB hosted vault and hosted agents.');
  });

  it.each([true, false])('has one element with id="plans" (billing configured: %s) (PAN-8156)', async (billing) => {
    const { client } = await billed({ billing });
    expect((await (await client.get()).text()).match(/id="plans"/g)).toHaveLength(1);
  });

  it.each([10, 40, 61])('%i days after the end no text names hosted data or the vault while there is none (PAN-8156)', async (days) => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'expired', paidThrough: NOW - days * DAY });
    const billing = billingPart(await (await client.get()).text());
    const ended = new Date(NOW - days * DAY).toISOString().slice(0, 10);
    expect(billing).toContain(`<p class="warn">Your Anywhere plan ended on ${ended}. You can subscribe again at any time.</p>`);
    expect(billing).not.toContain('hosted data');
    expect(billing).not.toContain('Hosted vault data');
    expect(billing).not.toContain('pan vault');
    expect(billing).toContain('/account/billing/checkout');
  });

  it('past due: the failed-payment warning while access lasts', async () => {
    const { client, env } = await billed();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'past_due', paidThrough: NOW - DAY });
    const body = await (await client.get()).text();
    expect(body).toContain(`<p>${PLAN_LABEL_ANYWHERE}</p>`);
    expect(billingPart(body)).toContain(escapeHtml(PAST_DUE_MESSAGE));
  });

  it('with a hosted vault, lapsed, in the grace period: the ended line with both dates, the subscribe form and Manage billing', async () => {
    const { client, env } = await billed({ vault: true });
    const lapsedAt = NOW - 10 * DAY;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'canceled', paidThrough: lapsedAt });
    const body = await (await client.get()).text();
    expect(body).toContain(`<p>${PLAN_LABEL_FREE}</p>`);
    const billing = billingPart(body);
    expect(billing).toContain(escapeHtml(lapsedGraceText(lapsedAt, lapsedAt + 30 * DAY)));
    expect(billing).toContain('Your Anywhere plan ended on 2026-11-05. Until 2026-12-05 your hosted data stays readable and subscribing again restores everything.');
    expect(billing).toContain('/account/billing/checkout');
    expect(billing).toContain(escapeHtml(MANAGE_BILLING_BUTTON));
  });

  it('with a hosted vault, lapsed, in the export window: the deletion warning with its date', async () => {
    const { client, env } = await billed({ vault: true });
    const lapsedAt = NOW - 40 * DAY;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'expired', paidThrough: lapsedAt });
    const billing = billingPart(await (await client.get()).text());
    expect(billing).toContain('Hosted vault data above the free 1 GB will be deleted on 2026-12-05. Export it now with pan vault migrate, or subscribe again.');
    expect(billing).toContain('/account/billing/checkout');
  });

  it('with a hosted vault, lapsed, after the deletion date: the deleted line', async () => {
    const { client, env } = await billed({ vault: true });
    const lapsedAt = NOW - 61 * DAY;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-tess', status: 'expired', paidThrough: lapsedAt });
    const billing = billingPart(await (await client.get()).text());
    expect(billing).toContain(`Hosted vault data above the free 1 GB was deleted on ${new Date(lapsedAt + 60 * DAY).toISOString().slice(0, 10)}.`);
    expect(billing).toContain('/account/billing/checkout');
  });
});
