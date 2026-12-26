import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostReachability, resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { networkCall, NetworkPausedError, resetNetworkCallsForTests, SILENT_AFTER_MS } from '../../network/network-call.js';
import { GITHUB_API_HOST } from '../github-door.js';
import { githubGraphqlPartial, GRAPHQL_TIMEOUT_MS } from '../graphql-partial.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { isNoAnswer } from '../no-answer.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError, readActivePause } from '../pause-gate.js';

const QUERY = 'query($o: String!) { rateLimit { cost } a: repository(owner: $o, name: "x") { id } b: repository(owner: $o, name: "y") { id } }';
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'graphql-partial-'));
  vi.stubEnv('OVERDECK_HOME', home);
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
});
afterEach(async () => {
  vi.useRealTimers();
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function ask(answer: () => Promise<Response>, signal?: AbortSignal, query = QUERY) {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const result = githubGraphqlPartial<{ a: { id: string } | null; b: { id: string } | null }>(
    query, { o: 'me' }, { caller: 'github-state', signal }, { fetchImpl: fetchImpl as unknown as typeof fetch, userToken: async () => 'token' },
  );
  return { result, fetchImpl };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => async () => new Response(JSON.stringify(body), { status, headers });
async function lines() {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now());
}

describe('githubGraphqlPartial (PAN-7396)', () => {
  it('returns data and errors together, and records the real cost', async () => {
    const errors = [{ type: 'NOT_FOUND', path: ['b'], message: 'Could not resolve to a Repository' }];
    const { result, fetchImpl } = ask(json({ data: { rateLimit: { cost: 3 }, a: { id: 'A' }, b: null }, errors }, 200, { 'x-ratelimit-remaining': '4990' }));
    expect(await result).toEqual({ data: { rateLimit: { cost: 3 }, a: { id: 'A' }, b: null }, errors });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ query: QUERY, variables: { o: 'me' } });
    expect(await lines()).toMatchObject([{ caller: 'github-state', pool: 'user', bucket: 'graphql', cost: 3, estimated: false, outcome: 'ok', remaining: 4990 }]);
  });

  it('answers an empty list of errors when everything was read', async () => {
    expect((await ask(json({ data: { a: null, b: null } })).result).errors).toEqual([]);
  });

  it('throws when there is no data, and never as "no answer"', async () => {
    const error = await ask(json({ errors: [{ message: 'Parse error' }] })).result.catch((e: unknown) => e);
    expect(String(error)).toContain('Parse error');
    expect(isNoAnswer(error)).toBe(false);
    await expect(ask(async () => new Response('<html>', { status: 504 })).result).rejects.toThrow('HTTP 504');
    expect((await lines()).map((line) => line.outcome)).toEqual(['error', 'error']);
  });

  it('a rate limit in a 200 pauses the user GraphQL bucket, also when some data came with it', async () => {
    const limited = json({ data: { a: { id: 'A' }, b: null }, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user' }] });
    await expect(ask(limited).result).rejects.toBeInstanceOf(GitHubRateLimitedError);
    expect(readActivePause()).toMatchObject([{ pool: 'user', bucket: 'graphql' }]);
    const next = ask(json({ data: {} }));
    await expect(next.result).rejects.toBeInstanceOf(GitHubQuotaPausedError);
    expect(next.fetchImpl).not.toHaveBeenCalled();
  });

  it('records a request without an answer as unreachable at cost 0', async () => {
    const error = await ask(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }).result.catch((e: unknown) => e);
    expect(isNoAnswer(error)).toBe(true);
    expect(await lines()).toMatchObject([{ outcome: 'unreachable', cost: 0, estimated: false }]);
  });

  it('writes no line for a call that was not sent', async () => {
    const { result, fetchImpl } = ask(json({ data: {} }), AbortSignal.abort(new Error('gave up')));
    await expect(result).rejects.toThrow('gave up');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await lines()).toEqual([]);
  });

  it('is sent in low-data mode, because the pulse is', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'test' });
    await expect(ask(json({ data: { a: null, b: null } })).result).resolves.toBeDefined();
  });

  it('refuses to send a mutation', async () => {
    const { result, fetchImpl } = ask(json({ data: {} }), undefined, 'fragment F on X { id }\nmutation { closeIssue { id } }');
    await expect(result).rejects.toThrow('only reads');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('three answers that never come open the breaker', async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) {
      const refused = expect(ask(() => new Promise(() => undefined)).result).rejects.toSatisfy(isNoAnswer);
      await vi.advanceTimersByTimeAsync(GRAPHQL_TIMEOUT_MS);
      await refused;
    }
    expect(hostReachability(GITHUB_API_HOST)).toBe('offline');
    await expect(ask(json({ data: {} })).result).rejects.toBeInstanceOf(NetworkPausedError);
  });
});

describe('a time limit given to networkCall as its signal', () => {
  const callWithLimit = async (ms: number) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException('too slow', 'TimeoutError')), ms); // wall-clock-ok: fake timers
    const refused = expect(networkCall({ host: 'h', lane: 'foreground', signal: limit.signal }, () => new Promise((_, reject) => {
      limit.signal.addEventListener('abort', () => reject(limit.signal.reason as Error));
    }))).rejects.toThrow('too slow');
    await vi.advanceTimersByTimeAsync(ms);
    await refused;
  };

  it('counts as no answer after a while in flight, not at once', async () => {
    vi.useFakeTimers();
    await callWithLimit(SILENT_AFTER_MS - 1);
    expect(hostReachability('h')).toBe('online');
    await callWithLimit(SILENT_AFTER_MS);
    expect(hostReachability('h')).toBe('degraded');
  });
});
