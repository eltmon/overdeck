/**
 * PAN-4264 Work Item 14: the rate-limit sampler writes one sample line per
 * bucket and pool, and only when somebody asks for limits no call showed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { aggregateLedger, appendLedgerEntry, flushLedgerWrites, readLedgerWindow } from '../../../../src/lib/github-quota/ledger.js';
import { activeGitHubPause, recordGitHubRefusal } from '../../../../src/lib/github-quota/pause-gate.js';
import { recordRestResponse } from '../../../../src/lib/github-quota/rest-meter.js';
import { resetGhLoginForTests, type GhLoginOptions } from '../../../../src/lib/github-quota/gh-login.js';
import { isGitHubLoginUnknown, LOGIN_RETRY_MS, getGitHubLogin, resetGitHubLoginForTests } from '../../../../src/lib/github-quota/identity.js';
import {
  refreshStaleRateLimits,
  resetStaleRateLimitsForTests,
  sampleGitHubRateLimits,
  STALE_LIMITS_RETRY_MS,
} from '../../../../src/lib/github-quota/sampler.js';

const RESET_SEC = Math.floor(Date.UTC(2026, 8, 27, 16, 0) / 1000);
const RESET_ISO = new Date(RESET_SEC * 1000).toISOString();
const RATE_LIMIT_FIXTURE = JSON.stringify({
  resources: {
    core: { limit: 5000, used: 10, remaining: 4990, reset: RESET_SEC },
    graphql: { limit: 5000, used: 44, remaining: 4956, reset: RESET_SEC },
    search: { limit: 30, used: 0, remaining: 30, reset: RESET_SEC },
  },
});
const GRAPHQL_RATE_LIMIT_FIXTURE = JSON.stringify({
  data: { rateLimit: { limit: 5000, remaining: 2576, resetAt: RESET_ISO } },
});

const USER = JSON.stringify({ login: 'octo-login', id: 1 });
const as = (exec: GhLoginOptions['exec']) => ({ exec, userToken: async () => 'gho_test' });

/** Answers `gh api rate_limit` and `gh api graphql -f query=…rateLimit…` with their own fixtures. */
function dualExec() {
  return vi.fn(async (args: string[]) => ({
    stdout: args[1] === 'graphql' ? GRAPHQL_RATE_LIMIT_FIXTURE : RATE_LIMIT_FIXTURE,
  }));
}

describe('GitHub quota sampler (PAN-4264)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 27, 15, 0));
    home = mkdtempSync(join(tmpdir(), 'pan-quota-sampler-'));
    process.env.OVERDECK_HOME = home;
    resetGitHubLoginForTests();
    resetGhLoginForTests();
    resetStaleRateLimitsForTests();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('writes a user graphql sample from GraphQL rateLimit and a rest sample from REST', async () => {
    const exec = dualExec();

    await sampleGitHubRateLimits({ exec, isAppConfigured: () => false });
    await flushLedgerWrites();

    expect(exec).toHaveBeenCalledWith(['api', 'rate_limit'], expect.any(Object));
    expect(exec).toHaveBeenCalledWith(['api', 'graphql', '-f', expect.stringContaining('rateLimit')], expect.any(Object));
    const entries = readLedgerWindow(Date.now());
    const samples = entries.filter((e) => e.kind === 'sample');
    // The REST and GraphQL samples come from two concurrently-run sources, so
    // their ledger-write order is not guaranteed: assert membership, not order.
    expect(samples).toHaveLength(2);
    expect(samples).toContainEqual(expect.objectContaining({ pool: 'user', bucket: 'rest', remaining: 4990, limit: 5000, resetAt: RESET_ISO }));
    expect(samples).toContainEqual(expect.objectContaining({ pool: 'user', bucket: 'graphql', remaining: 2576, limit: 5000, resetAt: RESET_ISO }));
    const calls = entries.filter((e) => e.kind === 'call');
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(expect.objectContaining({ caller: 'quota-sampler', bucket: 'rest', cost: 0, estimated: false }));
    expect(calls).toContainEqual(expect.objectContaining({ caller: 'quota-sampler', bucket: 'graphql', cost: 0, estimated: false }));
  });

  it('writes no user graphql sample and keeps the rest sample when the GraphQL rateLimit call rejects', async () => {
    const exec = vi.fn(async (args: string[]) => {
      if (args[1] === 'graphql') throw Object.assign(new Error('gh: connection reset'), { stderr: 'connection reset' });
      return { stdout: RATE_LIMIT_FIXTURE };
    });

    await expect(sampleGitHubRateLimits({ exec, isAppConfigured: () => false })).resolves.toBeUndefined();
    await flushLedgerWrites();

    const samples = readLedgerWindow(Date.now()).filter((e) => e.kind === 'sample' && e.pool === 'user');
    expect(samples).toEqual([
      expect.objectContaining({ pool: 'user', bucket: 'rest', remaining: 4990, limit: 5000 }),
    ]);
  });

  it('lifts an active primary user/graphql pause once a healthy GraphQL rateLimit sample lands (PAN-4291 AC4)', async () => {
    await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
    });
    expect(activeGitHubPause('user', 'graphql')).toBeDefined();

    const exec = dualExec();
    await sampleGitHubRateLimits({ exec, isAppConfigured: () => false });

    expect(activeGitHubPause('user', 'graphql')).toBeUndefined();
  });

  it('also samples the app pool when the App is configured', async () => {
    const exec = dualExec();
    const readAppRateLimit = vi.fn().mockResolvedValue({
      resources: { core: { limit: 15000, remaining: 14000, reset: RESET_SEC }, graphql: { limit: 12500, remaining: 12000, reset: RESET_SEC } },
    });

    await sampleGitHubRateLimits({ exec, isAppConfigured: () => true, readAppRateLimit });

    const appSamples = readLedgerWindow(Date.now()).filter((e) => e.kind === 'sample' && e.pool === 'app');
    expect(appSamples.map((e) => [e.bucket, e.remaining, e.limit])).toEqual([['graphql', 12000, 12500], ['rest', 14000, 15000]]);
  });

  it('asks only for what the last hour did not show, and not again within a minute', async () => {
    const exec = dualExec();
    const refresh = () => refreshStaleRateLimits({ exec, isAppConfigured: () => false });
    await Promise.all([refresh(), refresh()]);
    expect(exec).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    await refresh();
    expect(exec).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    exec.mockRejectedValue(new Error('offline'));
    await refresh();
    await refresh();
    expect(exec).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(STALE_LIMITS_RETRY_MS);
    await refresh();
    expect(exec).toHaveBeenCalledTimes(6);
  });

  it('reads the limits off the headers of ordinary calls, but not those of another limit', async () => {
    const answered = (bucket: 'rest' | 'graphql', resource: string, remaining: number) => appendLedgerEntry({
      kind: 'call', caller: 'github-state', pool: 'user', bucket, cost: 1, estimated: false, outcome: 'ok', remaining, limit: 5000, resource,
    });
    await answered('rest', 'core', 4000);
    await answered('rest', 'search', 29);
    await answered('graphql', 'graphql', 3000);
    const { samples, byPool } = aggregateLedger(readLedgerWindow(Date.now()));
    expect(samples.user).toMatchObject({ rest: { remaining: 4000 }, graphql: { remaining: 3000 } });
    expect(byPool.user.rest.calls).toBe(2);
    const exec = dualExec();
    await refreshStaleRateLimits({ exec, isAppConfigured: () => false });
    expect(exec).not.toHaveBeenCalled();
  });

  it('asks again when a primary pause is newer than the reading, and the answer ends the pause', async () => {
    await appendLedgerEntry({
      kind: 'call', caller: 'merge', pool: 'user', bucket: 'graphql', cost: 1, estimated: false, outcome: 'ok', remaining: 3000, limit: 5000, resource: 'graphql',
    });
    const exec = dualExec();
    await sampleGitHubRateLimits({ exec, isAppConfigured: () => false });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' } });
    exec.mockClear();
    await refreshStaleRateLimits({ exec, isAppConfigured: () => false });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(activeGitHubPause('user', 'graphql')).toBeUndefined();
  });

  it('an answer with budget left ends a primary pause of the user, not of the App', async () => {
    for (const pool of ['user', 'app'] as const) {
      await recordGitHubRefusal({ pool, bucket: 'rest', caller: 'merge', refusal: { kind: 'primary' } });
      const headers = new Headers({ 'x-ratelimit-remaining': '4000', 'x-ratelimit-limit': '5000', 'x-ratelimit-resource': 'core' });
      await recordRestResponse({ caller: 'merge', pool, response: { ok: true, status: 200, headers }, path: 'repos/o/r' });
    }
    expect(activeGitHubPause('user', 'rest')).toBeUndefined();
    expect(activeGitHubPause('app', 'rest')).toBeDefined();
  });

  it('still samples during a pause (quota-sampler is essential)', async () => {
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' } });
    await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'primary' } });
    const exec = dualExec();
    await sampleGitHubRateLimits({ exec, isAppConfigured: () => false });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('never throws when gh fails', async () => {
    const exec = vi.fn().mockRejectedValue(Object.assign(new Error('gh: not logged in'), { stderr: 'not logged in' }));
    await expect(sampleGitHubRateLimits({ exec, isAppConfigured: () => false })).resolves.toBeUndefined();
  });

  it('knows that a login without an answer is unknown, not signed out', async () => {
    const offline = vi.fn().mockRejectedValue(Object.assign(new Error('gh failed'), { code: 'ENOTFOUND' }));
    await expect(getGitHubLogin(as(offline))).resolves.toBeNull();
    expect(isGitHubLoginUnknown()).toBe(true);
    await vi.advanceTimersByTimeAsync(LOGIN_RETRY_MS);
    await expect(getGitHubLogin(as(vi.fn().mockResolvedValue({ stdout: USER })))).resolves.toBe('octo-login');
    expect(isGitHubLoginUnknown()).toBe(false);
  });

  it('memoizes the login, and retries a failure only after 10 minutes', async () => {
    const failing = vi.fn().mockRejectedValue(Object.assign(new Error('offline'), { stderr: 'offline' }));
    await expect(getGitHubLogin(as(failing))).resolves.toBeNull();
    await expect(getGitHubLogin(as(failing))).resolves.toBeNull();
    expect(failing).toHaveBeenCalledTimes(1);

    const exec = vi.fn().mockResolvedValue({ stdout: USER });
    await vi.advanceTimersByTimeAsync(LOGIN_RETRY_MS - 1_000);
    await expect(getGitHubLogin(as(exec))).resolves.toBeNull();
    expect(exec).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(getGitHubLogin(as(exec))).resolves.toBe('octo-login');
    await expect(getGitHubLogin(as(exec))).resolves.toBe('octo-login');
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
