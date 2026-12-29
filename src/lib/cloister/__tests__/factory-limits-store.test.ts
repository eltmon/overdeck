/** PAN-6517: the hard-budget ledger (`factory-limits-store.ts`). */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDatabase } from '../../database/driver.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { insertCostEvent } from '../../overdeck/cost-sync.js';
import { type AttemptInput, bookScopeKey, runScopeKey, type ScopeLimits } from '../factory-limits.js';
import {
  budgetDatabase,
  getHold,
  LAUNCH_GRACE_MS,
  type LaunchScope,
  listOpenHolds,
  preflightRun,
  reserveRun,
  resolveHold,
} from '../factory-limits-store.js';

let testHome: string;
const savedHome = process.env.OVERDECK_HOME;
const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const BOOK = bookScopeKey('demo', 'book-1');
let costSeq = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  testHome = join(tmpdir(), `pan-6517-store-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(testHome, { recursive: true, force: true });
});

function db(): SqliteDatabase {
  return budgetDatabase(getOverdeckDatabase());
}

function cost(issueId: string, usd: number, at = Date.now()): void {
  costSeq += 1;
  insertCostEvent({
    ts: new Date(at).toISOString(), type: 'cost', agentId: `agent-${issueId.toLowerCase()}`, issueId, sessionType: 'implementation',
    provider: 'anthropic', model: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: usd, requestId: `req-${costSeq}`,
  });
}

function runScope(issueId: string, limits: ScopeLimits = {}): LaunchScope {
  return { kind: 'run', key: runScopeKey(issueId), limits: { ok: true, limits }, spend: { kind: 'issue', issueId } };
}

function bookScope(limits: ScopeLimits, issues = ['PAN-1', 'PAN-2']): LaunchScope {
  return { kind: 'book', key: BOOK, limits: { ok: true, limits }, spend: { kind: 'issues', issueIds: issues } };
}

function attempt(issueId: string): AttemptInput {
  return { runKey: runScopeKey(issueId), issueId, projectKey: 'demo', bookId: 'book-1', agentId: `agent-${issueId.toLowerCase()}`, model: null };
}

function count(table: string, where = '1 = 1'): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

describe('factory-limits-store', () => {
  it('creates the tables once per handle', () => {
    const handle = getOverdeckDatabase();
    const exec = vi.spyOn(handle, 'exec');
    budgetDatabase(handle);
    budgetDatabase(handle);
    expect(exec.mock.calls.filter(([sql]) => String(sql).includes('CREATE TABLE IF NOT EXISTS `budget_scopes`'))).toHaveLength(1);
  });

  it('allows a launch with no limits and no hold, writing nothing', () => {
    expect(reserveRun([runScope('PAN-1')], attempt('PAN-1'), 2, Date.now())).toEqual({ status: 'allowed' });
    expect(count('budget_attempts')).toBe(0);
    expect(count('budget_scopes')).toBe(0);
  });

  it('settles the run\'s open attempt at its recorded cost and inserts attempt 2', () => {
    const scopes = [runScope('PAN-1', { max_usd: 50 })];
    expect(reserveRun(scopes, attempt('PAN-1'), 2, Date.now())).toEqual({ status: 'reserved', attemptId: 'run:PAN-1#1' });
    vi.setSystemTime(T0 + 60_000);
    cost('PAN-1', 3);
    vi.setSystemTime(T0 + 120_000);
    expect(reserveRun(scopes, attempt('PAN-1'), 2, Date.now())).toEqual({ status: 'reserved', attemptId: 'run:PAN-1#2' });
    const rows = db().prepare('SELECT id, attempt_no, status, settled_usd FROM budget_attempts ORDER BY attempt_no').all();
    expect(rows).toEqual([
      { id: 'run:PAN-1#1', attempt_no: 1, status: 'settled', settled_usd: 3 },
      { id: 'run:PAN-1#2', attempt_no: 2, status: 'open', settled_usd: null },
    ]);
  });

  it('counts the Rally spend of the prefix, and of no other prefix (PAN-6605)', () => {
    const project: LaunchScope = {
      kind: 'project', key: 'project:shop:2026-12-14', limits: { ok: true, limits: { max_usd: 10 } }, spend: { kind: 'prefix', prefix: 'US' },
    };
    for (const [id, usd] of [['US100', 4], ['US102', 5], ['DE100', 100], ['USX-1', 100], ['PAN-1', 100]] as const) cost(id, usd);
    // settled 4 + 5, estimate 2 = 11 > 10
    expect(reserveRun([runScope('US101'), project], attempt('US101'), 2, Date.now()))
      .toMatchObject({ status: 'paused', reasons: ['spend-exhausted'], holds: [{ detail: { settled: 9, limit: 10 } }] });
  });

  it('counts only the tickets that belong to the project when others share its prefix (PAN-7807)', () => {
    const project: LaunchScope = {
      kind: 'project', key: 'project:shop:2026-12-14', limits: { ok: true, limits: { max_usd: 10 } },
      spend: { kind: 'prefix', prefix: 'ACME', counts: (issueId) => issueId === 'ACME-3' },
    };
    for (const [id, usd] of [['acme-3', 4], ['ACME-3', 5], ['ACME-6', 100], ['ACME-7', 100]] as const) cost(id, usd);
    expect(reserveRun([runScope('ACME-4'), project], attempt('ACME-4'), 2, Date.now()))
      .toMatchObject({ status: 'paused', reasons: ['spend-exhausted'], holds: [{ detail: { settled: 9, limit: 10 } }] });
  });

  it('keeps another run\'s young attempt in flight even when its agent says stopped, and settles it after the grace', () => {
    const readAgentStatus = () => 'stopped';
    const limits = { max_usd: 10 };
    expect(reserveRun([runScope('PAN-1'), bookScope(limits)], attempt('PAN-1'), 2, Date.now(), { readAgentStatus }).status).toBe('reserved');
    cost('PAN-2', 7);
    vi.setSystemTime(T0 + 60_000);
    // settled 7 + in flight 2 + estimate 2 = 11 > 10
    const paused = reserveRun([runScope('PAN-2'), bookScope(limits)], attempt('PAN-2'), 2, Date.now(), { readAgentStatus });
    expect(paused).toMatchObject({ status: 'paused', reasons: ['spend-exhausted'], holds: [{ detail: { settled: 7, inFlight: 2, limit: 10 } }] });
    expect(count('budget_attempts', "status = 'open'")).toBe(1);

    const resolved = resolveHold(paused.status === 'paused' ? paused.holds[0]!.holdId : '', [{ metric: 'usd', amount: 0.5 }], 'operator:cli', 'test', Date.now());
    expect(resolved.status).toBe('resolved');
    vi.setSystemTime(T0 + LAUNCH_GRACE_MS);
    // PAN-1's attempt is now past the grace and its agent stopped: settled at $0, so 7 + 0 + 2 ≤ 10.5
    expect(reserveRun([runScope('PAN-2'), bookScope(limits)], attempt('PAN-2'), 2, Date.now(), { readAgentStatus }).status).toBe('reserved');
    expect(db().prepare("SELECT status, settled_usd FROM budget_attempts WHERE id = 'run:PAN-1#1'").get()).toEqual({ status: 'settled', settled_usd: 0 });
  });

  it('never settles another run whose agent is running', () => {
    expect(reserveRun([runScope('PAN-1'), bookScope({ max_usd: 10 })], attempt('PAN-1'), 2, Date.now()).status).toBe('reserved');
    vi.setSystemTime(T0 + LAUNCH_GRACE_MS * 2);
    expect(reserveRun([runScope('PAN-2'), bookScope({ max_usd: 10 })], attempt('PAN-2'), 2, Date.now(), { readAgentStatus: () => 'running' }).status).toBe('reserved');
    expect(count('budget_attempts', "status = 'open'")).toBe(2);
  });

  it('records one hold and no attempt for three refused launches', () => {
    cost('PAN-1', 12);
    const scopes = [runScope('PAN-1'), { ...bookScope({ max_usd: 10 }), key: BOOK }];
    // the book anchor opens at the first reservation, so open it with PAN-2 first
    expect(reserveRun([runScope('PAN-2'), bookScope({ max_usd: 10 })], attempt('PAN-2'), 0, T0 - 60_000).status).toBe('reserved');
    for (let i = 0; i < 3; i += 1) expect(reserveRun(scopes, attempt('PAN-1'), 2, Date.now()).status).toBe('paused');
    expect(count('budget_holds', 'resolved_at IS NULL')).toBe(1);
    expect(count('budget_attempts', "run_key = 'run:PAN-1'")).toBe(0);
  });

  it('pauses every issue of a held scope with its own hold', () => {
    cost('PAN-1', 12);
    expect(reserveRun([runScope('PAN-2'), bookScope({ max_usd: 10 })], attempt('PAN-2'), 0, T0 - 60_000).status).toBe('reserved');
    expect(reserveRun([runScope('PAN-1'), bookScope({ max_usd: 10 })], attempt('PAN-1'), 0, Date.now()).status).toBe('paused');
    const second = reserveRun([runScope('PAN-2'), bookScope({ max_usd: 10 })], attempt('PAN-2'), 0, Date.now());
    expect(second).toMatchObject({ status: 'paused', reasons: ['spend-exhausted'] });
    expect(listOpenHolds().map((hold) => hold.issueId).sort()).toEqual(['PAN-1', 'PAN-2']);
  });

  it('rolls back every write when the transaction throws', () => {
    // An own-run open attempt and another run's old open attempt.
    expect(reserveRun([runScope('PAN-1', { max_usd: 50 }), bookScope({ max_usd: 50 })], attempt('PAN-1'), 2, T0 - LAUNCH_GRACE_MS * 2).status).toBe('reserved');
    expect(reserveRun([runScope('PAN-2', { max_usd: 50 }), bookScope({ max_usd: 50 })], attempt('PAN-2'), 2, T0 - LAUNCH_GRACE_MS * 2, { readAgentStatus: () => 'running' }).status).toBe('reserved');
    const before = db().prepare('SELECT * FROM budget_attempts ORDER BY id').all();
    const readAgentStatus = () => { throw new Error('state unreadable'); };
    expect(() => reserveRun([runScope('PAN-1', { max_usd: 50 }), bookScope({ max_usd: 50 })], attempt('PAN-1'), 2, Date.now(), { readAgentStatus }))
      .toThrow('state unreadable');
    expect(db().prepare('SELECT * FROM budget_attempts ORDER BY id').all()).toEqual(before);
    expect(db().prepare("SELECT status FROM budget_attempts WHERE id = 'run:PAN-1#1'").get()).toEqual({ status: 'open' });
    expect(count('budget_holds')).toBe(0);
  });

  it('rolls back the settlement already written when the attempt insert fails', () => {
    const scopes = [runScope('PAN-1', { max_usd: 50 })];
    expect(reserveRun(scopes, attempt('PAN-1'), 2, T0 - 60_000).status).toBe('reserved');
    const handle = db();
    const realPrepare = handle.prepare.bind(handle);
    const spy = vi.spyOn(handle, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO budget_attempts')) throw new Error('disk full');
      return realPrepare(sql);
    });
    expect(() => reserveRun(scopes, attempt('PAN-1'), 2, Date.now())).toThrow('disk full');
    expect(spy.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE budget_attempts'))).toBe(true);
    spy.mockRestore();
    expect(handle.prepare('SELECT id, status FROM budget_attempts').all()).toEqual([{ id: 'run:PAN-1#1', status: 'open' }]);
  });

  it('pauses an unpriced model under a spend limit unless an unpriced grant exists', () => {
    const scopes = [runScope('PAN-1', { max_usd: 50 })];
    const unpriced = { ...attempt('PAN-1'), model: 'mystery-model' };
    const result = reserveRun(scopes, unpriced, 0, Date.now(), { isPriced: () => false });
    expect(result).toMatchObject({ status: 'paused', reasons: ['pricing-unknown'], holds: [{ scopeKey: 'run:PAN-1', detail: { model: 'mystery-model' } }] });
    const holdId = result.status === 'paused' ? result.holds[0]!.holdId : '';
    expect(resolveHold(holdId, [{ metric: 'unpriced', amount: 1 }], 'operator:dashboard', 'ok', Date.now()).status).toBe('resolved');
    expect(reserveRun(scopes, unpriced, 0, Date.now(), { isPriced: () => false }).status).toBe('reserved');
    expect(reserveRun([runScope('PAN-3', { max_retries: 2 })], { ...attempt('PAN-3'), model: 'mystery-model' }, 0, Date.now(), { isPriced: () => false }).status).toBe('reserved');
  });

  it('finds prices for the big three providers and for custom-table models', () => {
    for (const [issue, model] of [['PAN-1', 'claude-opus-5-5'], ['PAN-2', 'glm-5.3'], ['PAN-3', 'kimi-code/k3']] as const) {
      expect(reserveRun([runScope(issue, { max_usd: 5 })], { ...attempt(issue), model }, 0, Date.now()).status).toBe('reserved');
    }
  });

  it('treats a model the provider table does not know as unpriced', () => {
    const result = reserveRun([runScope('PAN-1', { max_usd: 5 })], { ...attempt('PAN-1'), model: 'no-such-model-xyz' }, 0, Date.now());
    expect(result).toMatchObject({ status: 'paused', reasons: ['pricing-unknown'] });
  });

  it('pauses an unreadable scope with the field and keeps the stored limit when a field disappears', () => {
    const unreadable: LaunchScope = { ...runScope('PAN-1'), limits: { ok: false, field: 'max_usd' } };
    expect(reserveRun([unreadable], attempt('PAN-1'), 0, Date.now())).toMatchObject({ status: 'paused', reasons: ['limits-unreadable'], holds: [{ detail: { field: 'max_usd' } }] });

    expect(reserveRun([runScope('PAN-2', { max_retries: 0 })], attempt('PAN-2'), 0, Date.now()).status).toBe('reserved');
    // The plan file loses its limit: the stored max_retries 0 still binds the retry.
    expect(reserveRun([runScope('PAN-2')], attempt('PAN-2'), 0, Date.now())).toMatchObject({ status: 'paused', reasons: ['retries-exhausted'] });
  });

  it('stores a limit first set after the anchor, so removing it later does not loosen it', () => {
    expect(reserveRun([runScope('PAN-1', { max_minutes: 60 })], attempt('PAN-1'), 0, T0).status).toBe('reserved');
    // The plan gains max_retries 1 after the anchor; this retry is the first and fits.
    expect(reserveRun([runScope('PAN-1', { max_minutes: 60, max_retries: 1 })], attempt('PAN-1'), 0, T0 + 60_000).status).toBe('reserved');
    expect(JSON.parse((db().prepare("SELECT limits_json, opened_at FROM budget_scopes WHERE scope_key = 'run:PAN-1'").get() as { limits_json: string }).limits_json))
      .toEqual({ max_minutes: 60, max_retries: 1 });
    // The plan then drops both fields: the stored values still bind.
    expect(reserveRun([runScope('PAN-1')], attempt('PAN-1'), 0, T0 + 120_000)).toMatchObject({ status: 'paused', reasons: ['retries-exhausted'] });
    expect(db().prepare("SELECT opened_at FROM budget_scopes WHERE scope_key = 'run:PAN-1'").get()).toEqual({ opened_at: T0 });
  });

  it('preflight records holds but never an attempt or a settlement', () => {
    expect(reserveRun([runScope('PAN-1', { max_usd: 50 })], attempt('PAN-1'), 2, Date.now()).status).toBe('reserved');
    expect(preflightRun([runScope('PAN-1', { max_usd: 50 })], attempt('PAN-1'), 2, Date.now())).toEqual({ status: 'allowed' });
    expect(db().prepare('SELECT id, status FROM budget_attempts').all()).toEqual([{ id: 'run:PAN-1#1', status: 'open' }]);
    expect(preflightRun([runScope('PAN-1', { max_usd: 1 })], attempt('PAN-1'), 2, Date.now()).status).toBe('paused');
    expect(count('budget_holds')).toBe(1);
    expect(count('budget_attempts')).toBe(1);
  });

  it('resolveHold grants once and resolves every open hold of the scope key', () => {
    cost('PAN-1', 12);
    expect(reserveRun([runScope('PAN-3'), bookScope({ max_usd: 10 })], attempt('PAN-3'), 0, T0 - 60_000).status).toBe('reserved');
    const first = reserveRun([runScope('PAN-1'), bookScope({ max_usd: 10 })], attempt('PAN-1'), 0, Date.now());
    reserveRun([runScope('PAN-2'), bookScope({ max_usd: 10 })], attempt('PAN-2'), 0, Date.now());
    expect(count('budget_holds', 'resolved_at IS NULL')).toBe(2);
    const holdId = first.status === 'paused' ? first.holds[0]!.holdId : '';
    const resolved = resolveHold(holdId, [{ metric: 'usd', amount: 5 }], 'operator:cli', 'more budget', Date.now());
    expect(resolved).toMatchObject({ status: 'resolved', grants: [{ scopeKey: BOOK, metric: 'usd', amount: 5, grantedBy: 'operator:cli' }] });
    expect(resolved.status === 'resolved' && resolved.resolved).toHaveLength(2);
    expect(count('budget_grants')).toBe(1);
    expect(count('budget_holds', 'resolved_at IS NULL')).toBe(0);
    expect(getHold(holdId)?.resolvedBy).toBe('operator:cli');
    expect(resolveHold(holdId, [{ metric: 'usd', amount: 5 }], 'operator:cli', 'again', Date.now())).toEqual({ status: 'already-resolved' });
    expect(resolveHold('h-missing', [], 'operator:cli', 'x', Date.now())).toEqual({ status: 'not-found' });
    expect(count('budget_grants')).toBe(1);
    // 12 settled ≤ 15 after the grant, so the next launch reserves.
    expect(reserveRun([runScope('PAN-1'), bookScope({ max_usd: 10 })], attempt('PAN-1'), 0, Date.now()).status).toBe('reserved');
  });
});
