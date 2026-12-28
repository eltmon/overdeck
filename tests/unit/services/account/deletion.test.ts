import { describe, expect, it, vi } from 'vitest';
import { boundHolders, requestDeletion, runDeletionJob, type DeletionJobRow } from '../../../../services/account/src/deletion.ts';
import { mintDevice, verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import type { AccountDataHolder, Env } from '../../../../services/account/src/env.ts';
import { createOrg } from '../../../../services/account/src/factory-teams.ts';
import { addGrant, getActiveGrant, getPendingAttempt, recordPendingAttempt } from '../../../../services/account/src/grants.ts';
import { runMaintenance } from '../../../../services/account/src/maintenance.ts';
import { claimHostname } from '../../../../services/account/src/mcp-hostnames.ts';
import { makeAccountClient } from './helpers/account.ts';
import { billingEnv, fakeCreem, seedSubscription } from './helpers/billing.ts';
import { call, dbOf, fakeCtx, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
const ENV_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';

async function setup(vault?: AccountDataHolder, extra: Partial<Env> = {}) {
  const env = makeEnv({ ...(vault ? { VAULT: vault } : {}), ...extra });
  const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12) });
  const ctx = fakeCtx();
  const rc = makeRc({ env, deps, ctx });
  await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
    .bind('u-alice', 100, 'alice', deps.now(), 'u-bob', 200, 'bob', deps.now())
    .run();
  await addGrant(rc, 100, 'alice', {}, 'admin-add');
  await addGrant(rc, 200, 'bob', {}, 'admin-add');
  await recordPendingAttempt(rc, 100, 'alice', 'pkce');
  const alice = await mintDevice(rc, 'u-alice', 'linux-x64', ENV_A);
  const alice2 = await mintDevice(rc, 'u-alice', 'linux-x64', ENV_B);
  const bob = await mintDevice(rc, 'u-bob', 'linux-x64', ENV_A);
  return { env, deps, ctx, rc, alice, alice2, bob };
}

const ALICE = { userId: 'u-alice', githubId: 100, login: 'alice' };

/** Deletes through the account page (web session, csrf, Origin): the only way to delete an account (PAN-5888). */
async function del(env: Env, deps: TestDeps, ctx: ReturnType<typeof fakeCtx>, who = ALICE) {
  const client = await makeAccountClient(env, deps, who.userId, { githubId: who.githubId, login: who.login });
  return client.post('/account/delete/confirm', { confirm: who.login }, { ctx });
}

async function job(env: Env, userId: string) {
  return dbOf(env).prepare('SELECT * FROM deletion_jobs WHERE user_id = ?').bind(userId).first<DeletionJobRow>();
}

async function count(env: Env, table: string, where = '1=1') {
  return dbOf(env).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<number>('n');
}

describe('account deletion (PAN-4293 account-deletion)', () => {
  it('with no VAULT bound: deletion starts, and once the job has run the user and device rows are gone and the job is completed', async () => {
    const { env, deps, ctx, rc, alice, bob } = await setup();
    expect(boundHolders(env)).toEqual([]);
    const res = await del(env, deps, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Your account is being deleted.');
    expect(ctx.pending.length + 1).toBeGreaterThan(0); // the job was handed to waitUntil
    await ctx.drain();

    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(0);
    expect(await count(env, 'devices', "user_id = 'u-alice'")).toBe(0);
    expect(await getActiveGrant(rc, 100)).toBeNull();
    expect(await getPendingAttempt(rc, 100)).toBeNull();
    expect(await job(env, 'u-alice')).toMatchObject({ requested_at: deps.now(), completed_at: deps.now(), holders_pending: '[]', attempts: 0, last_error: null });
    expect(await verifyDeviceToken(rc, alice.token)).toEqual({ ok: false, error: 'invalid_token' });

    // Bob is untouched.
    expect(await verifyDeviceToken(rc, bob.token)).toMatchObject({ ok: true });
    expect(await getActiveGrant(rc, 200)).not.toBeNull();
  });

  it('deleting also ends every web session of the user and keeps other users\' (PAN-4959)', async () => {
    const { env, deps, ctx, alice } = await setup();
    const insert = (hash: string, userId: string) =>
      dbOf(env).prepare('INSERT INTO user_sessions (session_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(hash, userId, 'x', 0, deps.now() + 1000).run();
    await insert('s-alice-1', 'u-alice');
    await insert('s-alice-2', 'u-alice');
    await insert('s-bob', 'u-bob');
    expect((await del(env, deps, ctx)).status).toBe(200);
    expect(await count(env, 'user_sessions', "user_id = 'u-alice'")).toBe(0);
    expect(await count(env, 'user_sessions', "user_id = 'u-bob'")).toBe(1);
  });

  it('deleting removes the user\'s mcp.overdeck.ai gateway codes and keeps other users\' (PAN-6242)', async () => {
    const { env, deps, rc } = await setup();
    const insert = (hash: string, userId: string) =>
      dbOf(env)
        .prepare('INSERT INTO gateway_codes (code_hash, user_id, github_login, email, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(hash, userId, 'l', 'a@b.test', 'c', 'r', deps.now() + 1000)
        .run();
    await insert('g-alice-1', 'u-alice');
    await insert('g-alice-2', 'u-alice');
    await insert('g-bob', 'u-bob');
    await requestDeletion(rc, 'u-alice');
    expect((await dbOf(env).prepare('SELECT code_hash FROM gateway_codes').all()).results).toEqual([{ code_hash: 'g-bob' }]);
  });

  it('requestDeletion deletes only the deleted user\'s connect codes (PAN-6957)', async () => {
    const { env, deps, rc } = await setup();
    const insert = (hash: string, userId: string) =>
      dbOf(env)
        .prepare('INSERT INTO connect_codes (code_hash, user_id, github_login, client_state, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(hash, userId, 'l', 's', 'c', 'r', deps.now() + 1000)
        .run();
    await insert('c-alice-1', 'u-alice');
    await insert('c-alice-2', 'u-alice');
    await insert('c-bob', 'u-bob');
    await requestDeletion(rc, 'u-alice');
    expect((await dbOf(env).prepare('SELECT code_hash FROM connect_codes').all()).results).toEqual([{ code_hash: 'c-bob' }]);
  });

  /** A fake DIRECTORY namespace answering `/delete-account` with `status`; records each call (PAN-4959 WI-9). */
  function fakeDirectory(status: number) {
    const calls: Array<{ name: string; path: string; method: string }> = [];
    const namespace = {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: (id: { name: string }) =>
        ({
          async fetch(input: RequestInfo, init?: RequestInit) {
            const req = new Request(input, init);
            calls.push({ name: id.name, path: new URL(req.url).pathname, method: req.method });
            return Response.json(status === 200 ? { deleted: true } : { error: 'boom' }, { status });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;
    return { namespace, calls };
  }

  it('lists the holders bound in this deployment, vault before directory', async () => {
    const vault: AccountDataHolder = { deleteAccountData: async () => ({ deleted: true }) };
    const directory = fakeDirectory(200).namespace;
    expect(boundHolders(makeEnv({ DIRECTORY: directory }))).toEqual(['directory']);
    expect(boundHolders(makeEnv({ VAULT: vault, DIRECTORY: directory }))).toEqual(['vault', 'directory']);
  });

  it('a bound DIRECTORY holder empties the account DO before the job completes', async () => {
    const directory = fakeDirectory(200);
    const { env, deps, ctx, alice } = await setup(undefined, { DIRECTORY: directory.namespace });
    expect((await del(env, deps, ctx)).status).toBe(200);
    await ctx.drain();
    expect(directory.calls).toEqual([{ name: 'u-alice', path: '/delete-account', method: 'POST' }]);
    expect(await job(env, 'u-alice')).toMatchObject({ completed_at: deps.now(), holders_pending: '[]', attempts: 0, last_error: null });
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(0);
  });

  it('a DIRECTORY answering 500 keeps the job open with attempts 1 and the HTTP status in last_error', async () => {
    const directory = fakeDirectory(500);
    const { env, deps, ctx, alice } = await setup(undefined, { DIRECTORY: directory.namespace });
    expect((await del(env, deps, ctx)).status).toBe(200);
    await ctx.drain();
    expect(await job(env, 'u-alice')).toMatchObject({
      holders_pending: '["directory"]',
      attempts: 1,
      last_error: 'directory delete failed: HTTP 500',
      completed_at: null,
    });
    expect(await count(env, 'users', "user_id = 'u-alice' AND deleted_at IS NOT NULL")).toBe(1);
  });

  it('a succeeding VAULT holder receives the userId and the job completes', async () => {
    const vault: AccountDataHolder = { deleteAccountData: vi.fn(async () => ({ deleted: true as const })) };
    const { env, deps, ctx, alice } = await setup(vault);
    expect(boundHolders(env)).toEqual(['vault']);
    expect((await del(env, deps, ctx)).status).toBe(200);
    await ctx.drain();
    expect(vault.deleteAccountData).toHaveBeenCalledTimes(1);
    expect(vault.deleteAccountData).toHaveBeenCalledWith('u-alice');
    expect(await job(env, 'u-alice')).toMatchObject({ completed_at: deps.now(), holders_pending: '[]', attempts: 0 });
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(0);
  });

  it('a failing VAULT holder leaves devices revoked, the user row present, attempts = 1 and last_error set; a retry completes it', async () => {
    let fail = true;
    const vault: AccountDataHolder = {
      async deleteAccountData() {
        if (fail) throw new Error('vault unavailable: ' + 'x'.repeat(300));
        return { deleted: true };
      },
    };
    const { env, deps, ctx, rc, alice } = await setup(vault);
    expect((await del(env, deps, ctx)).status).toBe(200);
    await ctx.drain();
    const pending = await job(env, 'u-alice');
    expect(pending).toMatchObject({ holders_pending: '["vault"]', attempts: 1, completed_at: null });
    expect(pending?.last_error).toMatch(/^vault unavailable: x+$/);
    expect(pending?.last_error).toHaveLength(200);
    expect(await count(env, 'users', "user_id = 'u-alice' AND deleted_at IS NOT NULL")).toBe(1);
    expect(await count(env, 'devices', "user_id = 'u-alice' AND revoked_by = 'account-deletion'")).toBe(2);
    expect(await count(env, 'devices', "user_id = 'u-alice' AND revoked_at IS NULL")).toBe(0);
    expect(await getActiveGrant(rc, 100)).toBeNull();
    expect(await getPendingAttempt(rc, 100)).toBeNull();
    expect(await verifyDeviceToken(rc, alice.token)).toEqual({ ok: false, error: 'account_deleted' });

    fail = false;
    deps.clock.advance(3_600_000);
    const done = await runDeletionJob(rc, 'u-alice');
    expect(done).toMatchObject({ completed_at: deps.now(), holders_pending: '[]', attempts: 1 });
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(0);
    expect(await runDeletionJob(rc, 'u-alice')).toMatchObject({ completed_at: deps.now() });
  });

  it('a holder named in the job but not bound in this deployment stays pending with last_error', async () => {
    const { env, deps, rc } = await setup();
    await env.DB.prepare('INSERT INTO deletion_jobs (user_id, requested_at, holders_pending) VALUES (?, ?, ?)').bind('u-alice', deps.now(), '["vault"]').run();
    expect(await runDeletionJob(rc, 'u-alice')).toMatchObject({ holders_pending: '["vault"]', attempts: 0, last_error: 'holder vault not bound', completed_at: null });
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(1);
    expect(await runDeletionJob(rc, 'nobody')).toBeNull();
  });

  it('a repeated request returns the original timestamp and an expired grant may still delete', async () => {
    const vault: AccountDataHolder = {
      async deleteAccountData() {
        throw new Error('still down');
      },
    };
    const { env, deps, ctx, rc, alice2 } = await setup(vault);
    const t0 = deps.now();
    expect((await del(env, deps, ctx)).status).toBe(200);
    await ctx.drain();
    deps.clock.advance(60_000);
    // Every device token of a deleting account is refused as account_deleted...
    expect(await verifyDeviceToken(rc, alice2.token)).toEqual({ ok: false, error: 'account_deleted' });
    // ...and requestDeletion itself is idempotent: the original timestamp is kept.
    expect(await requestDeletion(rc, 'u-alice')).toBe(t0);
    expect(await rc.env.DB.prepare('SELECT deleted_at FROM users WHERE user_id = ?').bind('u-alice').first<number>('deleted_at')).toBe(t0);
    await runDeletionJob(rc, 'u-alice');
    expect(await job(env, 'u-alice')).toMatchObject({ requested_at: t0, attempts: 2, last_error: 'still down' });

    const expiredEnv = makeEnv();
    const expiredRc = makeRc({ env: expiredEnv, deps, ctx });
    await expiredEnv.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-old', 300, 'old', deps.now()).run();
    await addGrant(expiredRc, 300, 'old', { expiresAt: deps.now() - 1 }, 'admin-add');
    const old = await mintDevice(expiredRc, 'u-old', 'linux-x64', ENV_A);
    expect((await call('GET', '/v1/devices', { env: expiredEnv, deps, headers: { Authorization: `Bearer ${old.token}` } })).status).toBe(403);
    expect((await del(expiredEnv, deps, ctx, { userId: 'u-old', githubId: 300, login: 'old' })).status).toBe(200);
    expect(await job(expiredEnv, 'u-old')).not.toBeNull();
  });

  it('DELETE /v1/account with a device token answers 403 and deletes nothing (PAN-5888)', async () => {
    const { env, deps, ctx, rc, alice, alice2 } = await setup();
    const res = await call('DELETE', '/v1/account', { env, deps, ctx, headers: { Authorization: `Bearer ${alice.token}` } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    await ctx.drain();
    expect(await count(env, 'deletion_jobs')).toBe(0);
    expect(await rc.env.DB.prepare('SELECT deleted_at FROM users WHERE user_id = ?').bind('u-alice').first<number | null>('deleted_at')).toBeNull();
    for (const d of [alice, alice2]) expect(await verifyDeviceToken(rc, d.token)).toMatchObject({ ok: true });
    expect(await getActiveGrant(rc, 100)).not.toBeNull();
  });

  it('unauthenticated DELETE /v1/account is 401', async () => {
    const { env, deps, ctx } = await setup();
    expect((await call('DELETE', '/v1/account', { env, deps, ctx })).status).toBe(401);
    expect(await count(env, 'deletion_jobs')).toBe(0);
  });
});

describe('billing holder (PAN-4294 cancel-on-delete-revoke)', () => {
  async function billingSetup(cancelStatus: () => number) {
    const creem = fakeCreem({
      'POST /v1/subscriptions/sub_live/cancel': () => ({ status: cancelStatus(), body: {} }),
      'POST /v1/subscriptions/sub_due/cancel': () => ({ status: cancelStatus(), body: {} }),
    });
    const env = makeEnv(billingEnv());
    const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12), fetch: creem.fetch });
    const ctx = fakeCtx();
    const rc = makeRc({ env, deps, ctx });
    await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-alice', 100, 'alice', deps.now()).run();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    const alice = await mintDevice(rc, 'u-alice', 'linux-x64', ENV_A);
    await seedSubscription(env, { subscriptionId: 'sub_live', userId: 'u-alice', paidThrough: deps.now() + 86_400_000 });
    await seedSubscription(env, { subscriptionId: 'sub_due', userId: 'u-alice', status: 'past_due', paidThrough: deps.now() });
    await seedSubscription(env, { subscriptionId: 'sub_ended', userId: 'u-alice', status: 'expired', paidThrough: 1 });
    await env.DB.prepare('INSERT INTO checkouts (checkout_id, user_id, product_key, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind('co_1', 'u-alice', 'anywhere_annual', 1, 2).run();
    return { env, deps, ctx, rc, creem, alice };
  }

  it('billing is the first holder when configured and absent otherwise', () => {
    expect(boundHolders(makeEnv(billingEnv()))).toEqual(['billing']);
    expect(boundHolders(makeEnv())).toEqual([]);
  });

  it('deleting a paying account cancels each live subscription once, then removes its billing rows and completes', async () => {
    const { env, deps, ctx, creem, alice } = await billingSetup(() => 200);
    expect((await del(env, deps, ctx)).status).toBe(200);
    expect(await job(env, 'u-alice')).toMatchObject({ holders_pending: '["billing"]' });
    await ctx.drain();
    expect(creem.requests.map((r) => [r.path, r.body])).toEqual([
      ['/v1/subscriptions/sub_live/cancel', { mode: 'immediate' }],
      ['/v1/subscriptions/sub_due/cancel', { mode: 'immediate' }],
    ]);
    expect(await count(env, 'subscriptions')).toBe(0);
    expect(await count(env, 'checkouts')).toBe(0);
    expect(await job(env, 'u-alice')).toMatchObject({ completed_at: deps.now(), holders_pending: '[]', last_error: null });
  });

  it('a Creem 500 keeps billing pending with its error; the next maintenance run completes the job', async () => {
    let status = 500;
    const { env, deps, ctx, creem, alice } = await billingSetup(() => status);
    await del(env, deps, ctx);
    await ctx.drain();
    expect(await job(env, 'u-alice')).toMatchObject({ holders_pending: '["billing"]', attempts: 1, last_error: 'billing cancel pending', completed_at: null });
    expect(await dbOf(env).prepare("SELECT cancel_attempts, cancel_error FROM subscriptions WHERE subscription_id = 'sub_live'").first()).toEqual({
      cancel_attempts: 1,
      cancel_error: '500 {}',
    });
    expect(await count(env, 'users')).toBe(1);

    status = 404;
    deps.clock.advance(3_600_000);
    await runMaintenance(env, deps);
    expect(await job(env, 'u-alice')).toMatchObject({ holders_pending: '[]', completed_at: deps.now() });
    expect(await count(env, 'subscriptions')).toBe(0);
    expect(await count(env, 'users')).toBe(0);
    expect(creem.requests.filter((r) => r.path.endsWith('/sub_ended/cancel'))).toEqual([]);
  });

  it('a failing holder does not delay the clean-up', async () => {
    const vault: AccountDataHolder = {
      async deleteAccountData() {
        throw new Error('down');
      },
    };
    const { env, rc, alice } = await setup(vault);
    const { org } = await createOrg(rc, { userId: 'u-alice' }, { name: 'T', project: { name: 'p', repo: null } });
    await dbOf(env).prepare("INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, 'u-bob', 'admin', 1)").bind(org.org_id).run();
    await claimHostname(rc, 'u-alice', alice.deviceId);
    await requestDeletion(rc, 'u-alice');

    expect(await runDeletionJob(rc, 'u-alice')).toMatchObject({ completed_at: null, last_error: 'down' });
    expect(await count(env, 'org_events', "actor_id = 'u-alice' OR subject_id = 'u-alice'")).toBe(0);
    expect(await count(env, 'orgs', "created_by = 'u-alice'")).toBe(0);
    expect(await count(env, 'mcp_hostnames', "user_id = 'u-alice'")).toBe(0);
    expect(await count(env, 'mcp_hostnames', "user_id = 'deleted-account'")).toBe(1);
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(1);
    expect(await count(env, 'devices', "user_id = 'u-alice'")).toBe(2);
  });

  it('a failing clean-up keeps the job open and completes on the next run', async () => {
    let asked = 0;
    const vault: AccountDataHolder = {
      async deleteAccountData() {
        asked += 1;
        return { deleted: true };
      },
    };
    const { env, rc, deps, alice } = await setup(vault);
    await claimHostname(rc, 'u-alice', alice.deviceId);
    await requestDeletion(rc, 'u-alice');
    await dbOf(env)
      .prepare("CREATE TRIGGER fail_forget BEFORE UPDATE ON mcp_hostnames WHEN NEW.user_id = 'deleted-account' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
      .run();

    const failed = await runDeletionJob(rc, 'u-alice');
    expect(failed).toMatchObject({ completed_at: null, holders_pending: '[]', attempts: 1 });
    expect(failed?.last_error).toMatch(/^forget rows: .*disk full/);
    expect(asked).toBe(1);
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(1);

    await dbOf(env).prepare('DROP TRIGGER fail_forget').run();
    expect(await runDeletionJob(rc, 'u-alice')).toMatchObject({ completed_at: deps.now() });
    expect(asked).toBe(1);
    expect(await count(env, 'users', "user_id = 'u-alice'")).toBe(0);
  });
});
