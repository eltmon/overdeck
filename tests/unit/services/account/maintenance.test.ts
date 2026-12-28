import { describe, expect, it, vi } from 'vitest';
import { requestDeletion } from '../../../../services/account/src/deletion.ts';
import type { AccountDataHolder } from '../../../../services/account/src/env.ts';
import { RETENTION, runMaintenance } from '../../../../services/account/src/maintenance.ts';
import { dbOf, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('hourly maintenance (PAN-4293 account-maintenance)', () => {
  it('completes a pending deletion job once its holder succeeds', async () => {
    let fail = true;
    const vault: AccountDataHolder = {
      async deleteAccountData() {
        if (fail) throw new Error('down');
        return { deleted: true };
      },
    };
    const env = makeEnv({ VAULT: vault });
    const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12) });
    const rc = makeRc({ env, deps });
    await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u1', 100, 'alice', deps.now()).run();
    await requestDeletion(rc, 'u1');

    const first = await runMaintenance(env, deps);
    expect(first.deletionJobsRun).toBe(1);
    expect(await dbOf(env).prepare('SELECT attempts, completed_at FROM deletion_jobs WHERE user_id = ?').bind('u1').first()).toEqual({ attempts: 1, completed_at: null });

    fail = false;
    deps.clock.advance(HOUR);
    const second = await runMaintenance(env, deps);
    expect(second.deletionJobsRun).toBe(1);
    expect(await dbOf(env).prepare('SELECT completed_at FROM deletion_jobs WHERE user_id = ?').bind('u1').first<number>('completed_at')).toBe(deps.now());
    expect(await dbOf(env).prepare('SELECT COUNT(*) AS n FROM users').first<number>('n')).toBe(0);

    deps.clock.advance(HOUR);
    expect((await runMaintenance(env, deps)).deletionJobsRun).toBe(0);
  });

  it('a job that throws does not stop the next job or the purges', async () => {
    const env = makeEnv();
    const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12) });
    const rc = makeRc({ env, deps });
    const db = dbOf(env);
    await db.prepare("INSERT INTO users (user_id, github_id, github_login, created_at) VALUES ('u1', 100, 'alice', 1), ('u2', 200, 'bob', 1)").run();
    await requestDeletion(rc, 'u1');
    deps.clock.advance(HOUR);
    await requestDeletion(rc, 'u2');
    await db.prepare("CREATE TRIGGER fail_u1 BEFORE DELETE ON users WHEN OLD.user_id = 'u1' BEGIN SELECT RAISE(ABORT, 'broken'); END").run();
    await db.prepare("INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES ('retired-bucket', 'old', 0, 1)").run();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const report = await runMaintenance(env, deps);

    expect(report.deletionJobsRun).toBe(2);
    expect((await db.prepare('SELECT user_id FROM users').all()).results).toEqual([{ user_id: 'u1' }]);
    expect((await db.prepare('SELECT user_id FROM deletion_jobs WHERE completed_at IS NULL').all()).results).toEqual([{ user_id: 'u1' }]);
    expect(report.purged.rate_limits).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('keeps a signup window for 24 hours and purges it after (PAN-5455)', async () => {
    const env = makeEnv();
    const now = Date.UTC(2026, 9, 1, 12);
    const deps = makeDeps({ now });
    const db = dbOf(env);
    const rows = [
      ['signup', 'kept', now - 2 * HOUR],
      ['signup-global', 'global', now - 2 * HOUR],
      ['signup', 'old', now - DAY - 1],
      ['signup-global', 'old', now - DAY - 1],
      ['token', 'old', now - 2 * HOUR],
      ['retired-bucket', 'old', now - HOUR - 1],
      ['retired-bucket', 'new', now - HOUR],
    ] as const;
    for (const [bucket, client, start] of rows) {
      await db.prepare('INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES (?, ?, ?, 1)').bind(bucket, client, start).run();
    }

    const report = await runMaintenance(env, deps);
    expect(report.purged.rate_limits).toBe(4);
    const left = (await db.prepare('SELECT bucket, client_hash FROM rate_limits ORDER BY bucket, client_hash').all()).results;
    expect(left).toEqual([
      { bucket: 'retired-bucket', client_hash: 'new' },
      { bucket: 'signup', client_hash: 'kept' },
      { bucket: 'signup-global', client_hash: 'global' },
    ]);
  });

  it('purges rows past each retention boundary and keeps rows inside it', async () => {
    const env = makeEnv();
    const now = Date.UTC(2026, 9, 1, 12);
    const deps = makeDeps({ now });
    const db = dbOf(env);
    const ins = (sql: string, ...v: Array<string | number | null>) => db.prepare(sql).bind(...v).run();

    // Expiry-bounded tables: expires_at < now goes, expires_at >= now stays.
    await ins('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)', 'old', 'pkce', '{}', 0, now - 1, 'new', 'pkce', '{}', 0, now);
    await ins('INSERT INTO auth_codes (code_hash, user_id, code_challenge, redirect_uri, platform, environment_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)', 'old', 'u', 'c', 'r', 'p', 'e', now - 1, 'new', 'u', 'c', 'r', 'p', 'e', now + 1);
    await ins('INSERT INTO sign_in_confirmations (confirm_token_hash, user_id, redirect_uri, client_state, code_challenge, platform, environment_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)', 'old', 'u', 'r', 's', 'c', 'p', 'e', 0, now - 1, 'new', 'u', 'r', 's', 'c', 'p', 'e', 0, now);
    await ins(
      'INSERT INTO gateway_codes (code_hash, user_id, github_login, email, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
      'old', 'u', 'l', 'a@b.test', 'c', 'r', now - 1, 'new', 'u', 'l', 'a@b.test', 'c', 'r', now + 1,
    );
    await ins(
      'INSERT INTO connect_codes (code_hash, user_id, github_login, client_state, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
      'old', 'u', 'l', 's', 'c', 'r', now - 1, 'new', 'u', 'l', 's', 'c', 'r', now + 1,
    );
    await ins('INSERT INTO admin_sessions (session_hash, github_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)', 'old', 1, 'x', 0, now - 1, 'new', 1, 'x', 0, now + 1);
    await ins('INSERT INTO user_sessions (session_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)', 'old', 'u', 'x', 0, now - 1, 'new', 'u', 'x', 0, now + 1);
    // device_grants: one hour of grace after expiry.
    await ins(
      "INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?), (?, ?, ?, ?, 'pending', ?, ?)",
      'old', 'uo', 'p', 'e', 0, now - RETENTION.deviceGrantsAfterExpiryMs - 1, 'new', 'un', 'p', 'e', 0, now - RETENTION.deviceGrantsAfterExpiryMs,
    );
    // pending_attempts: 30 days after last_seen_at.
    await ins("INSERT INTO pending_attempts (github_id, github_login, first_seen_at, last_seen_at, last_flow) VALUES (?, ?, ?, ?, 'pkce'), (?, ?, ?, ?, 'pkce')", 1, 'old', 0, now - 30 * DAY - 1, 2, 'new', 0, now - 30 * DAY);
    // devices: revoked 90 days ago go; revoked more recently or still active stay.
    await ins('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)', 'u', 7, 'u', 0);
    await ins(
      "INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at, revoked_at, revoked_by) VALUES ('old', 'u', 'h1', 'p', 'l', 'e1', 0, ?, 'user'), ('new', 'u', 'h2', 'p', 'l', 'e2', 0, ?, 'user'), ('active', 'u', 'h3', 'p', 'l', 'e3', 0, NULL, NULL)",
      now - 90 * DAY - 1, now - 90 * DAY,
    );
    // rate_limits: one hour after window_start.
    await ins('INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES (?, ?, ?, 1), (?, ?, ?, 1)', 'token', 'old', now - HOUR - 1, 'token', 'new', now - HOUR);
    // deletion_jobs: completed 30 days ago go; open or recent stay.
    await ins(
      "INSERT INTO deletion_jobs (user_id, requested_at, holders_pending, completed_at) VALUES ('old', 0, '[]', ?), ('new', 0, '[]', ?), ('open', 0, '[]', NULL)",
      now - 30 * DAY - 1, now - 30 * DAY,
    );

    const report = await runMaintenance(env, deps);
    expect(report.purged).toEqual({
      auth_requests: 1, auth_codes: 1, sign_in_confirmations: 1, gateway_codes: 1, connect_codes: 1, admin_sessions: 1, user_sessions: 1, device_grants: 1, pending_attempts: 1, devices: 1, rate_limits: 1, deletion_jobs: 1,
      billing_events: 0, billing_unresolved: 0, checkouts: 0, subscriptions: 0,
    });
    // The open job was retried and, with no holders pending, completed; the user row it referenced ('open') never existed.
    expect(report.deletionJobsRun).toBe(1);

    const survivors = async (table: string, key: string) => (await db.prepare(`SELECT ${key} AS k FROM ${table} ORDER BY k`).all<{ k: string | number }>()).results.map((r) => r.k);
    expect(await survivors('auth_requests', 'state_hash')).toEqual(['new']);
    expect(await survivors('auth_codes', 'code_hash')).toEqual(['new']);
    expect(await survivors('sign_in_confirmations', 'confirm_token_hash')).toEqual(['new']);
    expect(await survivors('gateway_codes', 'code_hash')).toEqual(['new']);
    expect(await survivors('connect_codes', 'code_hash')).toEqual(['new']);
    expect(await survivors('admin_sessions', 'session_hash')).toEqual(['new']);
    expect(await survivors('user_sessions', 'session_hash')).toEqual(['new']);
    expect(await survivors('device_grants', 'device_code_hash')).toEqual(['new']);
    expect(await survivors('pending_attempts', 'github_id')).toEqual([2]);
    expect(await survivors('devices', 'device_id')).toEqual(['active', 'new']);
    expect(await survivors('rate_limits', 'client_hash')).toEqual(['new']);
    expect(await survivors('deletion_jobs', 'user_id')).toEqual(['new', 'open']);

    // One millisecond later every 'new' row that sat exactly on its boundary crosses it, except the five with expires_at = now + 1.
    deps.clock.advance(1);
    expect((await runMaintenance(env, deps)).purged).toEqual({
      auth_requests: 1, auth_codes: 0, sign_in_confirmations: 1, gateway_codes: 0, connect_codes: 0, admin_sessions: 0, user_sessions: 0, device_grants: 1, pending_attempts: 1, devices: 1, rate_limits: 1, deletion_jobs: 1,
      billing_events: 0, billing_unresolved: 0, checkouts: 0, subscriptions: 0,
    });
  });

  it('purges billing events and unmatched events after 30 days and abandoned checkouts 7 days after expiry (PAN-4294)', async () => {
    const env = makeEnv();
    const now = Date.UTC(2026, 9, 1, 12);
    const deps = makeDeps({ now });
    const db = dbOf(env);
    const ins = (sql: string, ...v: Array<string | number | null>) => db.prepare(sql).bind(...v).run();
    await ins('INSERT INTO billing_events (event_id, event_type, received_at) VALUES (?, ?, ?), (?, ?, ?)', 'evt_old', 't', now - 31 * DAY, 'evt_new', 't', now - 29 * DAY);
    await ins(
      'INSERT INTO billing_unresolved (event_id, event_type, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
      'evt_old', 't', 0, now - 31 * DAY, 'evt_new', 't', 0, now - 29 * DAY,
    );
    await ins(
      `INSERT INTO checkouts (checkout_id, user_id, product_key, created_at, expires_at, completed_at) VALUES
       ('old', 'u', 'anywhere_annual', 0, ?, NULL), ('recent', 'u', 'anywhere_annual', 0, ?, NULL), ('paid', 'u', 'anywhere_annual', 0, ?, 5)`,
      now - 8 * DAY, now - 6 * DAY, now - 8 * DAY,
    );
    const report = await runMaintenance(env, deps);
    expect(report.purged).toMatchObject({ billing_events: 1, billing_unresolved: 1, checkouts: 1 });
    const keys = async (table: string, key: string) => (await db.prepare(`SELECT ${key} AS k FROM ${table} ORDER BY k`).all<{ k: string }>()).results.map((r) => r.k);
    expect(await keys('billing_events', 'event_id')).toEqual(['evt_new']);
    expect(await keys('billing_unresolved', 'event_id')).toEqual(['evt_new']);
    expect(await keys('checkouts', 'checkout_id')).toEqual(['paid', 'recent']);
  });
});
