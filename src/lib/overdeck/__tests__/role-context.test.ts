import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import type { CostEvent } from '../../costs/events.js';
import { insertCostEvent } from '../cost-sync.js';
import { getOverdeckDatabase } from '../infra.js';
import { readRoleContext, ROLE_CONTEXT_SQL, ROLE_FIRST_REQUEST_SQL } from '../role-context.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;

let odb: OverdeckTestDb;
beforeEach(() => { odb = setupOverdeckTestDb(); });
afterEach(() => { teardownOverdeckTestDb(odb); });

/** One request `ageMs` before now. */
function request(sessionId: string, ageMs: number, contextTokens: number | undefined, over: Partial<CostEvent> = {}): void {
  insertCostEvent({
    ts: new Date(NOW - ageMs).toISOString(), type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionType: 'work', provider: 'anthropic',
    model: 'claude-opus-5-6', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01, sessionId, cacheWrite1h: 0,
    ...(contextTokens === undefined ? {} : { contextTokens }), ...over,
  });
}

const weeksOf = (role: string) => readRoleContext(NOW).roles.find((entry) => entry.role === role)?.weeks;

describe('readRoleContext', () => {
  it('gives per week the median of the first requests and the average of all, oldest week first', () => {
    request('a', 2 * HOUR, 10_000);
    request('a', HOUR, 50_000);
    request('b', 3 * HOUR, 20_000);
    request('c', 3 * HOUR, 40_000);
    request('d', 4 * WEEK + HOUR, 7_000);
    const weeks = weeksOf('work')!;
    expect(weeks.map((week) => week.start)).toEqual([5, 4, 3, 2, 1].map((age) => NOW - age * WEEK));
    expect(weeks[0]).toMatchObject({ sessions: 1, requests: 1, medianFirst: 7_000, averageContext: 7_000 });
    expect(weeks[1]).toMatchObject({ sessions: 0, requests: 0, medianFirst: null, averageContext: null });
    expect(weeks[4]).toMatchObject({ sessions: 3, requests: 4, medianFirst: 20_000, averageContext: 30_000 });
  });

  it('averages the two middle sessions of an even number', () => {
    request('a', HOUR, 10_000);
    request('b', HOUR, 30_000);
    expect(weeksOf('work')![4]!.medianFirst).toBe(20_000);
  });

  it('counts a session that crosses a week in the week it began, and one that began before the window in none', () => {
    request('crosses', WEEK + HOUR, 5_000);
    request('crosses', HOUR, 90_000);
    request('older', 5 * WEEK + HOUR, 3_000);
    request('older', 5 * WEEK - HOUR, 80_000);
    const weeks = weeksOf('work')!;
    expect(weeks[3]).toMatchObject({ sessions: 1, medianFirst: 5_000 });
    expect(weeks[4]).toMatchObject({ sessions: 0, medianFirst: null, averageContext: 90_000 });
    expect(weeks[0]).toMatchObject({ sessions: 0, medianFirst: null, averageContext: 80_000 });
  });

  it('leaves a session out of the median when an earlier request has no recorded context', () => {
    request('half', 2 * HOUR, undefined, { cacheWrite1h: undefined });
    request('half', HOUR, 60_000);
    expect(weeksOf('work')![4]).toMatchObject({ sessions: 0, medianFirst: null, requests: 1, averageContext: 60_000 });
  });

  it('is not misled by a subagent stored with an earlier time, or by requests of the same millisecond', () => {
    request('s', 2 * HOUR, undefined);
    request('s', HOUR, 11_000);
    request('s', HOUR, 70_000);
    expect(weeksOf('work')![4]).toMatchObject({ sessions: 1, medianFirst: 11_000 });
  });

  it('counts a request with an advisor call once, and lists the advisor calls apart', () => {
    request('a', HOUR, 30_000);
    request('a', HOUR, undefined, { sessionType: 'advisor', model: 'claude-fable-5-2', input: 900, output: 100, cost: 1.5 });
    request('x', HOUR, undefined, { sessionType: 'background' });
    request('x', HOUR, undefined, { sessionType: 'memory-extraction' });
    const answer = readRoleContext(NOW);
    expect(answer.roles.map((entry) => entry.role)).toEqual(['work']);
    expect(answer.roles[0]!.weeks[4]).toMatchObject({ requests: 1, averageContext: 30_000 });
    expect(answer.advisor).toHaveLength(5);
    expect(answer.advisor[4]).toEqual({ start: NOW - WEEK, calls: 1, tokens: 1_000, cost: 1.5 });
  });

  it('has no advisor call that was taken out again (PAN-7918)', () => {
    const call = { sessionType: 'advisor', model: 'claude-fable-5-2', input: 900, output: 100, cost: 1.5 };
    request('a', HOUR, undefined, { ...call, requestId: 'req_1#advisor-1' });
    request('a', HOUR, undefined, { ...call, requestId: 'req_1#advisor-1#removed', input: -900, output: -100, cost: -1.5 });
    expect(readRoleContext(NOW).advisor[4]).toEqual({ start: NOW - WEEK, calls: 0, tokens: 0, cost: 0 });
  });

  it('names the roles, most requests first', () => {
    request('p', HOUR, 1, { sessionType: 'planning', agentId: 'planning-pan-1' });
    request('p2', HOUR, 1, { sessionType: 'plan' });
    request('p3', HOUR, 1, { sessionType: 'plan' });
    request('c', HOUR, 1, { sessionType: 'implementation', agentId: 'conv-1' });
    request('c', HOUR, 1, { sessionType: 'implementation', agentId: 'conv-1' });
    request('o', HOUR, 1, { sessionType: 'implementation', agentId: 'unattributed' });
    request('r', HOUR, 1, { sessionType: 'review.security' });
    expect(readRoleContext(NOW).roles.map((entry) => entry.role)).toEqual(['plan', 'conversation', 'other', 'review.security']);
  });

  it('returns no role without a recorded context', () => {
    request('a', HOUR, undefined);
    expect(readRoleContext(NOW).roles).toEqual([]);
  });

  it.each([['ROLE_CONTEXT_SQL', ROLE_CONTEXT_SQL], ['ROLE_FIRST_REQUEST_SQL', ROLE_FIRST_REQUEST_SQL]])('%s reads the window through cost_ts_idx', (_name, sql) => {
    const plan = getOverdeckDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ start: 0, now: 1 }) as Array<{ detail: string }>;
    const details = plan.map((step) => step.detail).join('\n');
    expect(details).toMatch(/SEARCH cost_events USING INDEX cost_ts_idx \(ts>\? AND ts<\?\)/);
    expect(details).not.toMatch(/SCAN cost_events/);
    if (sql === ROLE_FIRST_REQUEST_SQL) expect(details).toMatch(/SEARCH earlier USING INDEX cost_session_id_idx/);
  });
});
