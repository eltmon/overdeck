import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { RequestContext } from '../../../../services/account/src/env.ts';
import {
  exchangeCode,
  fetchUser,
  GITHUB_EXCHANGE_TIMEOUT_MS,
  GITHUB_USER_TIMEOUT_MS,
  lookupUserByLogin,
  type GitHubFailure,
  type GitHubIdentity,
} from '../../../../services/account/src/github.ts';
import { defaultHandlers, EXPIRED_LINK_MESSAGE, handleCallback, type PurposeHandlers } from '../../../../services/account/src/github-callback.ts';
import { addGrant, getPendingAttempt } from '../../../../services/account/src/grants.ts';
import { json } from '../../../../services/account/src/http.ts';
import { AUTH_REQUEST_TTL_MS, resolveSignIn, startGitHubLeg, STATE_COOKIE, type Payload, type Purpose } from '../../../../services/account/src/sign-in.ts';
import { eventually } from '../../../helpers/eventually.ts';
import { dumpAllTables } from './helpers/d1.ts';
import { githubMock, MOCK_ACCESS_TOKEN, type GitHubAnswer, type GitHubMockOptions } from './helpers/github-mock.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, TEST_BASE_URL, TEST_OWNER_GITHUB_ID } from './helpers/harness.ts';

interface Seen {
  identity?: { purpose: string; payload: Payload; identity: GitHubIdentity };
  denied?: { purpose: string; payload: Payload };
}

function recordingHandlers(seen: Seen): PurposeHandlers {
  const make = (purpose: string) => ({
    async onIdentity(_rc: RequestContext, payload: Payload, identity: GitHubIdentity) {
      seen.identity = { purpose, payload, identity };
      return json({ handled: purpose }, 200);
    },
    async onDenied(_rc: RequestContext, payload: Payload) {
      seen.denied = { purpose, payload };
      return json({ denied: purpose }, 200);
    },
  });
  return { pkce: make('pkce'), device: make('device'), admin: make('admin'), account: make('account'), 'mcp-gateway': make('mcp-gateway'), 'connect-install': make('connect-install') };
}

function setup(mock: GitHubMockOptions = {}) {
  const env = makeEnv();
  const gh = githubMock(mock);
  const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12), fetch: gh.fetch });
  const rc = makeRc({ env, deps });
  const seen: Seen = {};
  return { env, deps, rc, gh, seen, handlers: recordingHandlers(seen) };
}

/** Starts a leg and returns the state (from the cookie) plus a callback request builder. */
async function startLeg(rc: RequestContext, purpose: Purpose, payload: Payload) {
  const res = await startGitHubLeg(rc, purpose, payload);
  const cookie = res.headers.get('Set-Cookie') ?? '';
  const state = /__Host-od_state=([0-9a-f]+);/.exec(cookie)?.[1] ?? '';
  const location = new URL(res.headers.get('Location') ?? '');
  const callback = (query: Record<string, string>, cookieState: string | null = state) => {
    const url = new URL(`${TEST_BASE_URL}/auth/github/callback`);
    url.searchParams.set('state', state);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const headers: Record<string, string> = {};
    if (cookieState !== null) headers.Cookie = `${STATE_COOKIE}=${cookieState}`;
    return new Request(url, { headers });
  };
  return { res, cookie, state, location, callback };
}

describe('GitHub leg (PAN-4293 account-github-leg)', () => {
  it('the authorize redirect carries scope=read:user, the callback URL and a state equal to the cookie', async () => {
    const { rc } = setup();
    const { res, cookie, state, location } = await startLeg(rc, 'pkce', { clientState: 'abc' });
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('scope')).toBe('read:user');
    expect(location.searchParams.get('client_id')).toBe('test-client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(`${TEST_BASE_URL}/auth/github/callback`);
    expect(location.searchParams.get('allow_signup')).toBe('true');
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(location.searchParams.get('state')).toBe(state);
    expect(cookie).toBe(`__Host-od_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`);
    expect(dumpAllTables(dbOf(rc.env))).not.toContain(state);
  });

  it('missing cookie, mismatched cookie, expired row or replay → 400 page and the cookie is cleared', async () => {
    const { rc, deps, handlers, seen } = setup();
    const { callback } = await startLeg(rc, 'pkce', {});

    for (const req of [callback({ code: 'c' }, null), callback({ code: 'c' }, 'f'.repeat(64)), callback({ code: 'c' }, '')]) {
      const res = await handleCallback(req, rc, handlers);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(EXPIRED_LINK_MESSAGE);
      expect(res.headers.get('Set-Cookie')).toContain('__Host-od_state=; ');
      expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    }
    const noState = await handleCallback(new Request(`${TEST_BASE_URL}/auth/github/callback?code=c`), rc, handlers);
    expect(noState.status).toBe(400);

    deps.clock.advance(AUTH_REQUEST_TTL_MS);
    const expired = await handleCallback(callback({ code: 'c' }), rc, handlers);
    expect(expired.status).toBe(400);
    expect(seen.identity).toBeUndefined();

    const second = await startLeg(rc, 'device', { deviceCodeHash: 'h' });
    const ok = await handleCallback(second.callback({ code: 'c' }), rc, handlers);
    expect(ok.status).toBe(200);
    const replay = await handleCallback(second.callback({ code: 'c' }), rc, handlers);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain(EXPIRED_LINK_MESSAGE);
  });

  it('success exchanges the code, reads /user and hands {githubId, login} plus the payload to the purpose handler', async () => {
    const { rc, gh, handlers, seen } = setup({ identity: { githubId: 583231, login: 'octocat' } });
    const { callback } = await startLeg(rc, 'pkce', { clientState: 'xyz', redirectUri: 'http://127.0.0.1:4567/cb' });
    const res = await handleCallback(callback({ code: 'the-code' }), rc, handlers);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ handled: 'pkce' });
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect(seen.identity).toEqual({ purpose: 'pkce', payload: { clientState: 'xyz', redirectUri: 'http://127.0.0.1:4567/cb' }, identity: { githubId: 583231, login: 'octocat' } });

    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://github.com/login/oauth/access_token', 'GET https://api.github.com/user']);
    const exchange = gh.calls[0]!;
    expect(exchange.headers.accept).toBe('application/json');
    expect(new URLSearchParams(exchange.body ?? '').get('code')).toBe('the-code');
    expect(new URLSearchParams(exchange.body ?? '').get('client_secret')).toBe('test-client-secret');
    expect(new URLSearchParams(exchange.body ?? '').get('redirect_uri')).toBe(`${TEST_BASE_URL}/auth/github/callback`);
    expect(gh.calls[1]!.headers.authorization).toBe(`Bearer ${MOCK_ACCESS_TOKEN}`);
    expect(gh.calls[1]!.headers['user-agent']).toBe('overdeck-account');

    const dump = dumpAllTables(dbOf(rc.env));
    expect(dump).not.toContain(MOCK_ACCESS_TOKEN);
    expect(dump).not.toContain('gho_');
  });

  it('GitHub error=access_denied dispatches to onDenied without calling GitHub', async () => {
    const { rc, gh, handlers, seen } = setup();
    const { callback } = await startLeg(rc, 'admin', {});
    const res = await handleCallback(callback({ error: 'access_denied', error_description: 'The user has denied your application access.' }), rc, handlers);
    expect(await res.json()).toEqual({ denied: 'admin' });
    expect(seen.denied).toEqual({ purpose: 'admin', payload: {} });
    expect(gh.calls).toHaveLength(0);
  });

  it('token-exchange failure, a missing code or a bad /user answer → 502 page', async () => {
    for (const mock of [{ tokenStatus: 401 }, { userStatus: 401 }, { identity: null }] as GitHubMockOptions[]) {
      const { rc, handlers, seen } = setup(mock);
      const { callback } = await startLeg(rc, 'pkce', {});
      const res = await handleCallback(callback({ code: 'c' }), rc, handlers);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('GitHub refused the sign-in');
      expect(seen.identity).toBeUndefined();
    }
    const { rc, handlers } = setup();
    const { callback } = await startLeg(rc, 'pkce', {});
    expect((await handleCallback(callback({}), rc, handlers)).status).toBe(502);
  });

  it('the route table reaches the dispatcher: a cold GET /auth/github/callback is the 400 page', async () => {
    const res = await call('GET', '/auth/github/callback?code=c&state=s');
    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
  });
});

const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';
const OK_TOKEN = { status: 200, body: JSON.stringify({ access_token: MOCK_ACCESS_TOKEN }) };
const HTTP_DATE = 'Wed, 21 Oct 2026 07:28:00 GMT';
const limited = (headers: Record<string, string> = {}, status = 429) => ({ status, body: '{}', headers });

/** Records the fake time of each call; the suite starts the fake clock at 0. */
function timedSetup(mock: GitHubMockOptions) {
  const gh = githubMock(mock);
  const at: number[] = [];
  const signals: AbortSignal[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    at.push(Date.now());
    if (init?.signal) signals.push(init.signal);
    return gh.fetch(input, init);
  };
  const rc = makeRc({ env: makeEnv(), deps: makeDeps({ fetch }) });
  const failures: Array<[GitHubFailure, number]> = [];
  const onFailed = (failure: GitHubFailure, attempt: number) => failures.push([failure, attempt]);
  return { gh, at, signals, rc, failures, onFailed };
}

/** The value of `pending` and whether it has one yet. */
function watch<T>(pending: Promise<T>) {
  const seen: { value?: T } = {};
  void pending.then((value) => {
    seen.value = value;
  });
  return seen;
}

describe('GitHub calls of the sign-in: time limits and repeats (PAN-7872)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a network error is repeated once, 300 ms later', async () => {
    const { rc, at, failures, onFailed } = timedSetup({ tokenAnswers: ['network', OK_TOKEN] });
    const seen = watch(exchangeCode(rc, 'c', onFailed));
    await vi.advanceTimersByTimeAsync(299);
    expect(at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([0, 300]);
    expect(seen.value).toEqual({ ok: true, token: MOCK_ACCESS_TOKEN });
    expect(failures).toEqual([[{ ok: false, step: 'exchange', reason: 'no_answer', status: null, githubError: null, retryAfterS: null }, 1]]);
  });

  it('two exchange calls without an answer end with no_answer after 8000 + 300 + 8000 ms', async () => {
    const { rc, at, signals, onFailed } = timedSetup({ tokenAnswers: ['hang', 'hang'] });
    const seen = watch(exchangeCode(rc, 'c', onFailed));
    await vi.advanceTimersByTimeAsync(GITHUB_EXCHANGE_TIMEOUT_MS + 300 + GITHUB_EXCHANGE_TIMEOUT_MS - 1);
    expect(seen.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.value).toEqual({ ok: false, step: 'exchange', reason: 'no_answer', status: null, githubError: null, retryAfterS: null });
    expect(at).toEqual([0, 8_300]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it('an exchange body that never ends is given up after 8 s and not repeated', async () => {
    const { rc, at, signals, onFailed } = timedSetup({ tokenAnswers: ['stall'] });
    const seen = watch(exchangeCode(rc, 'c', onFailed));
    await vi.advanceTimersByTimeAsync(GITHUB_EXCHANGE_TIMEOUT_MS - 1);
    expect(seen.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.value).toEqual({ ok: false, step: 'exchange', reason: 'no_answer', status: 200, githubError: null, retryAfterS: null });
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0]);
  });

  it.each([
    ['200 with bad_verification_code', 200, '{"error":"bad_verification_code","error_description":"secret words"}', 'refused', 'bad_verification_code'],
    ['200 with an error word of another shape', 200, '{"error":"Bad Word!"}', 'refused', 'other'],
    ['200 with an error that is not a string', 200, '{"error":{"code":1},"access_token":"x"}', 'refused', 'other'],
    ['503 with an HTML body', 503, '<html>Unicorn</html>', 'http', null],
    ['200 with a body that is not JSON', 200, '<html>ok</html>', 'unreadable', null],
    ['200 without a token', 200, '{"access_token":""}', 'unreadable', null],
    ['200 with a JSON null', 200, 'null', 'unreadable', null],
  ])('an answered exchange is not repeated: %s', async (_label, status, body, reason, githubError) => {
    const { rc, at, onFailed } = timedSetup({ tokenAnswers: [{ status, body }] });
    const seen = watch(exchangeCode(rc, 'c', onFailed));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.value).toEqual({ ok: false, step: 'exchange', reason, status, githubError, retryAfterS: null });
    expect(at).toEqual([0]);
  });

  it('a user read that answers 502 every time makes three calls with pauses of 300 and 900 ms', async () => {
    const bad = { status: 502, body: 'Bad gateway' };
    const { rc, at, failures, onFailed } = timedSetup({ userAnswers: [bad, bad, bad] });
    const seen = watch(fetchUser(rc, MOCK_ACCESS_TOKEN, onFailed));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 300, 1_200]);
    expect(seen.value).toEqual({ ok: false, step: 'user', reason: 'http', status: 502, githubError: null, retryAfterS: null });
    expect(failures.map(([, attempt]) => attempt)).toEqual([1, 2, 3]);
  });

  it('a user body that stalls is given up after 5 s and the read repeated', async () => {
    const { rc, at, failures, onFailed } = timedSetup({ userAnswers: ['stall'] });
    const seen = watch(fetchUser(rc, MOCK_ACCESS_TOKEN, onFailed));
    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS + 300);
    expect(at).toEqual([0, 5_300]);
    expect(seen.value).toEqual({ ok: true, identity: { githubId: 1, login: 'owner' } });
    expect(failures).toEqual([[{ ok: false, step: 'user', reason: 'no_answer', status: 200, githubError: null, retryAfterS: null }, 1]]);
  });

  it.each([401, 403])('a user read that answers %i is not repeated', async (status) => {
    const { rc, at, onFailed } = timedSetup({ userAnswers: [{ status, body: '{}' }] });
    const seen = watch(fetchUser(rc, MOCK_ACCESS_TOKEN, onFailed));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.value).toEqual({ ok: false, step: 'user', reason: 'http', status, githubError: null, retryAfterS: null });
    expect(at).toEqual([0]);
  });
});

describe('GitHub calls of the sign-in: a rate limit (PAN-7903)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** One of the two calls, with its scripted answers. */
  function run(step: 'exchange' | 'user', answers: GitHubAnswer[]) {
    const timed = timedSetup(step === 'exchange' ? { tokenAnswers: answers } : { userAnswers: answers });
    const pending: Promise<{ ok: boolean }> =
      step === 'exchange' ? exchangeCode(timed.rc, 'c', timed.onFailed) : fetchUser(timed.rc, MOCK_ACCESS_TOKEN, timed.onFailed);
    return { ...timed, seen: watch(pending) };
  }

  const NORMAL_PAUSES = [0, 300, 900, 2_100];

  it('a limited exchange is repeated 300 ms later, however long retry-after asks', async () => {
    const { at, seen, failures } = run('exchange', [limited({ 'retry-after': '300' }), OK_TOKEN]);
    await vi.advanceTimersByTimeAsync(299);
    expect(at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([0, 300]);
    expect(seen.value).toEqual({ ok: true, token: MOCK_ACCESS_TOKEN });
    expect(failures).toEqual([[{ ok: false, step: 'exchange', reason: 'limited', status: 429, githubError: null, retryAfterS: 300 }, 1]]);
  });

  it.each(['exchange', 'user'] as const)('a %s call that stays 429 ends as limited after four calls', async (step) => {
    const { at, seen, failures } = run(step, [limited(), limited(), limited(), limited()]);
    await vi.advanceTimersByTimeAsync(2_099);
    expect(seen.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual(NORMAL_PAUSES);
    expect(seen.value).toEqual({ ok: false, step, reason: 'limited', status: 429, githubError: null, retryAfterS: null });
    expect(failures.map(([, attempt]) => attempt)).toEqual([1, 2, 3, 4]);
  });

  it.each(['exchange', 'user'] as const)('a %s call with retry-after 2 waits 2 s before each repeat', async (step) => {
    const two = limited({ 'retry-after': '2' });
    const { at, seen } = run(step, [two, two, two, two]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 2_000, 4_000, 6_000]);
    expect(seen.value).toMatchObject({ reason: 'limited', retryAfterS: 2 });
  });

  it.each([
    ['1', 1, [0, 1_000, 2_000, 3_200]],
    ['3', 3, NORMAL_PAUSES],
    [HTTP_DATE, null, NORMAL_PAUSES],
    ['-1', null, NORMAL_PAUSES],
    ['1234567', null, NORMAL_PAUSES],
  ] as Array<[string, number | null, number[]]>)('retry-after %s is read as %s seconds', async (header, seconds, pauses) => {
    const answer = limited({ 'retry-after': header });
    const { at, seen } = run('exchange', [answer, answer, answer, answer]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual(pauses);
    expect(seen.value).toMatchObject({ reason: 'limited', retryAfterS: seconds });
  });

  it.each([
    ['a retry-after in seconds', { 'retry-after': '300' }, 300],
    ['a retry-after date', { 'retry-after': HTTP_DATE }, null],
    ['no requests left', { 'x-ratelimit-remaining': '0' }, null],
  ] as Array<[string, Record<string, string>, number | null]>)('a 403 with %s is repeated like a 429', async (_label, headers, retryAfterS) => {
    for (const step of ['exchange', 'user'] as const) {
      vi.setSystemTime(0);
      const { at, seen, failures } = run(step, [limited(headers, 403), ...(step === 'exchange' ? [OK_TOKEN] : [])]);
      await vi.advanceTimersByTimeAsync(300);
      expect(at).toEqual([0, 300]);
      expect(seen.value).toMatchObject({ ok: true });
      expect(failures).toEqual([[{ ok: false, step, reason: 'limited', status: 403, githubError: null, retryAfterS }, 1]]);
    }
  });

  it.each([
    ['no limit header', {}],
    ['requests left', { 'x-ratelimit-remaining': '5' }],
  ] as Array<[string, Record<string, string>]>)('a 403 with %s makes one call and is an http failure', async (_label, headers) => {
    for (const step of ['exchange', 'user'] as const) {
      vi.setSystemTime(0);
      const { at, seen } = run(step, [limited(headers, 403)]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(at).toEqual([0]);
      expect(seen.value).toEqual({ ok: false, step, reason: 'http', status: 403, githubError: null, retryAfterS: null });
    }
  });

  it.each([
    ['429, then a network error', [limited(), 'network', OK_TOKEN]],
    ['a network error, then 429', ['network', limited(), OK_TOKEN]],
  ] as Array<[string, GitHubAnswer[]]>)('counts each kind of failure by itself: %s', async (_label, answers) => {
    const { at, seen } = run('exchange', answers);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 300, 600]);
    expect(seen.value).toEqual({ ok: true, token: MOCK_ACCESS_TOKEN });
  });

  it('a 429 that used the code up ends as refused after two calls', async () => {
    const used = { status: 200, body: '{"error":"bad_verification_code"}' };
    const { at, seen } = run('exchange', [limited(), used]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 300]);
    expect(seen.value).toEqual({ ok: false, step: 'exchange', reason: 'refused', status: 200, githubError: 'bad_verification_code', retryAfterS: null });
  });
});

describe('GitHub callback: repeats and the sign-in log (PAN-7872)', () => {
  let log: MockInstance<typeof console.log>;
  beforeEach(() => {
    vi.useFakeTimers();
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    log.mockRestore();
    vi.useRealTimers();
  });

  const lines = () => log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

  /** A whole callback: `eventually` moves the fake clock over the pauses. */
  async function runCallback(mock: GitHubMockOptions, query: Record<string, string> = { code: 'the-secret-code' }) {
    const ctx = setup(mock);
    const leg = await startLeg(ctx.rc, 'pkce', { clientState: 'xyz' });
    const seen = watch(handleCallback(leg.callback(query), ctx.rc, ctx.handlers));
    const res = await eventually(() => {
      expect(seen.value).toBeDefined();
      return seen.value as Response;
    });
    const count = (url: string) => ctx.gh.calls.filter((c) => c.url === url).length;
    return { ...ctx, ...leg, res, tokenCalls: count(TOKEN_URL), userCalls: count(USER_URL) };
  }

  it('signs in after a network error on the first exchange call', async () => {
    const { res, seen, tokenCalls } = await runCallback({ tokenAnswers: ['network', OK_TOKEN] });
    expect(res.status).toBe(200);
    expect(seen.identity?.payload).toEqual({ clientState: 'xyz' });
    expect(tokenCalls).toBe(2);
    expect(lines()).toEqual([
      { frame: 'github-callback', purpose: 'pkce', step: 'exchange', reason: 'no_answer', status: null, githubError: null, retryAfterS: null, attempt: 1 },
    ]);
  });

  it.each([
    ['answers 502 once', { status: 502, body: 'Bad gateway' }],
    ['stalls its body', 'stall' as const],
    ['is limited once', limited()],
  ])('signs in with one exchange call when the user read %s', async (_label, first) => {
    const { res, tokenCalls, userCalls } = await runCallback({ userAnswers: [first] });
    expect(res.status).toBe(200);
    expect(tokenCalls).toBe(1);
    expect(userCalls).toBe(2);
  });

  it('logs exactly the eight fields and nothing that names the person', async () => {
    const refused = { status: 200, body: '{"error":"bad_verification_code","error_description":"the-secret-description"}' };
    const first = await runCallback({ tokenAnswers: [refused] });
    expect(first.res.status).toBe(502);
    expect(lines()).toEqual([
      { frame: 'github-callback', purpose: 'pkce', step: 'exchange', reason: 'refused', status: 200, githubError: 'bad_verification_code', retryAfterS: null, attempt: 1 },
    ]);
    const bad = { status: 502, body: 'Bad gateway' };
    // The second answer holds the login but no id, so it is logged as unreadable.
    const second = await runCallback({ userAnswers: [bad, { status: 200, body: '{"login":"the-secret-login"}' }] });
    expect(second.res.status).toBe(502);
    expect(lines().map((line) => [line.step, line.reason, line.status, line.attempt])).toEqual([
      ['exchange', 'refused', 200, 1],
      ['user', 'http', 502, 1],
      ['user', 'unreadable', 200, 2],
    ]);
    const all = log.mock.calls.flat().join('\n');
    for (const secret of ['the-secret-code', first.state, second.state, MOCK_ACCESS_TOKEN, 'the-secret-login', 'the-secret-description']) {
      expect(all).not.toContain(secret);
    }
  });

  it('signs in after a limited exchange and logs the seconds, never the header text', async () => {
    const answers = [limited({ 'retry-after': '300' }), limited({ 'retry-after': HTTP_DATE }), OK_TOKEN];
    const { res, seen, tokenCalls } = await runCallback({ tokenAnswers: answers });
    expect(res.status).toBe(200);
    expect(seen.identity?.payload).toEqual({ clientState: 'xyz' });
    expect(tokenCalls).toBe(3);
    const line = { frame: 'github-callback', purpose: 'pkce', step: 'exchange', reason: 'limited', status: 429, githubError: null };
    expect(lines()).toEqual([
      { ...line, retryAfterS: 300, attempt: 1 },
      { ...line, retryAfterS: null, attempt: 2 },
    ]);
    expect(log.mock.calls.flat().join('\n')).not.toContain('2026');
  });

  it('creates no session, code, device or user when the repeat finds the code used up', async () => {
    const used = { status: 200, body: '{"error":"bad_verification_code"}' };
    const { rc, gh } = setup({ tokenAnswers: [limited(), used] });
    const { callback } = await startLeg(rc, 'account', {});
    const seen = watch(handleCallback(callback({ code: 'c' }), rc, defaultHandlers));
    const res = await eventually(() => {
      expect(seen.value).toBeDefined();
      return seen.value as Response;
    });
    expect(res.status).toBe(502);
    expect(gh.calls.map((c) => c.url)).toEqual([TOKEN_URL, TOKEN_URL]);
    const tables = ['users', 'user_sessions', 'admin_sessions', 'auth_codes', 'devices', 'device_grants', 'sign_in_confirmations', 'gateway_codes', 'connect_codes', 'pending_attempts'];
    for (const table of tables) {
      expect([table, await dbOf(rc.env).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n')]).toEqual([table, 0]);
    }
  });

  it('a callback without code and error calls nobody and logs one line with attempt 0', async () => {
    const { res, gh } = await runCallback({}, {});
    expect(res.status).toBe(502);
    expect(gh.calls).toHaveLength(0);
    expect(lines()).toEqual([
      { frame: 'github-callback', purpose: 'pkce', step: 'exchange', reason: 'refused', status: null, githubError: null, retryAfterS: null, attempt: 0 },
    ]);
  });
});

/** The browser coming back from GitHub with the state of a failure page. */
function callbackFor(state: string, query: Record<string, string> = { code: 'second-code' }) {
  const url = new URL(`${TEST_BASE_URL}/auth/github/callback`);
  url.searchParams.set('state', state);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return new Request(url, { headers: { Cookie: `${STATE_COOKIE}=${state}` } });
}

/** The retry link of a failure page, and the state its cookie holds. */
function retryOf(page: string, res: Response) {
  const href = /<a class="button" href="([^"]+)">Try again<\/a>/.exec(page)?.[1] ?? '';
  const link = new URL(href.replaceAll('&amp;', '&'));
  const cookies = res.headers.getSetCookie();
  const state = /^__Host-od_state=([0-9a-f]{64});/.exec(cookies[0] ?? '')?.[1] ?? '';
  return { link, cookies, state };
}

describe('GitHub callback: the page with the button (PAN-7872)', () => {
  const refused = { status: 200, body: '{"error":"bad_verification_code","error_description":"the-secret-description"}' };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['pkce', { clientState: 'xyz', startedAt: 5 }, 'read:user'],
    ['device', { deviceCodeHash: 'h' }, 'read:user'],
    ['admin', {}, 'read:user'],
    ['account', {}, 'read:user'],
    ['mcp-gateway', { redirectUri: 'https://mcp.test/cb', clientState: 's', codeChallenge: 'c' }, 'read:user user:email'],
    ['connect-install', { redirectUri: 'https://connect.test/i/linear/owner', clientState: 's', codeChallenge: 'c' }, 'read:user'],
  ] as Array<[Purpose, Payload, string]>)('a failed %s sign-in continues with the button', async (purpose, payload, scope) => {
    const { rc, handlers, seen, deps } = setup({ tokenAnswers: [refused] });
    const { callback, state: oldState } = await startLeg(rc, purpose, payload);
    deps.clock.advance(1_000);

    const res = await handleCallback(callback({ code: 'the-secret-code' }), rc, handlers);
    const page = await res.text();
    expect(res.status).toBe(502);
    expect(page).toContain('<h1>GitHub refused the sign-in</h1>');
    expect(page).toContain('Nothing was changed. Press the button to try again.');
    const retry = retryOf(page, res);
    expect(retry.cookies).toHaveLength(1);
    expect(retry.cookies[0]).toBe(`__Host-od_state=${retry.state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`);
    expect(retry.link.origin + retry.link.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(retry.link.searchParams.get('scope')).toBe(scope);
    expect(retry.link.searchParams.get('state')).toBe(retry.state);
    expect(retry.state).not.toBe(oldState);
    for (const secret of ['the-secret-code', oldState, MOCK_ACCESS_TOKEN, 'the-secret-description']) {
      expect(page).not.toContain(secret);
    }

    const replay = await handleCallback(callback({ code: 'the-secret-code' }), rc, handlers);
    expect(replay.status).toBe(400);

    const again = await handleCallback(callbackFor(retry.state), rc, handlers);
    expect(again.status).toBe(200);
    expect(seen.identity?.purpose).toBe(purpose);
    expect(seen.identity?.payload).toEqual(payload);
  });

  it('a failed user read keeps the token off the page', async () => {
    const { rc, handlers } = setup({ userStatus: 401 });
    const { callback } = await startLeg(rc, 'pkce', {});
    const page = await (await handleCallback(callback({ code: 'c' }), rc, handlers)).text();
    expect(page).toContain('GitHub refused the sign-in');
    expect(page).not.toContain(MOCK_ACCESS_TOKEN);
  });

  it.each([
    ['an exchange without an answer', { tokenAnswers: ['network', 'network'] }],
    ['a user read that stays 502', { userStatus: 502 }],
  ] as Array<[string, GitHubMockOptions]>)('says GitHub did not answer after %s', async (_label, mock) => {
    vi.useFakeTimers();
    try {
      const { rc, handlers } = setup(mock);
      const { callback } = await startLeg(rc, 'pkce', {});
      const seen = watch(handleCallback(callback({ code: 'c' }), rc, handlers));
      const res = await eventually(() => {
        expect(seen.value).toBeDefined();
        return seen.value as Response;
      });
      const page = await res.text();
      expect(res.status).toBe(502);
      expect(page).toContain('<h1>GitHub did not answer</h1>');
      expect(retryOf(page, res).cookies).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GitHub callback: the page that continues by itself (PAN-7903)', () => {
  const LIMITED_HEADING = '<h1>GitHub is limiting requests right now</h1>';
  const AUTO_TEXT = 'This page tries again by itself in 5 seconds.';
  /** As many limited answers as one call uses before it gives up. */
  const limitedCall: GitHubAnswer[] = [limited(), limited(), limited(), limited()];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A whole callback with its page; `eventually` moves the fake clock over the pauses. */
  async function answer(request: Request, ctx: ReturnType<typeof setup>) {
    const seen = watch(handleCallback(request, ctx.rc, ctx.handlers));
    const res = await eventually(() => {
      expect(seen.value).toBeDefined();
      return seen.value as Response;
    });
    const page = await res.text();
    const refresh = /<meta http-equiv="refresh" content="5; url=([^"]+)">/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? null;
    return {
      res,
      page,
      refresh,
      /** Only a failure page has a button. */
      get retry() {
        return retryOf(page, res);
      },
    };
  }

  it.each([
    ['pkce', { clientState: 'xyz', startedAt: 5 }],
    ['device', { deviceCodeHash: 'h' }],
    ['admin', {}],
    ['account', {}],
    ['mcp-gateway', { redirectUri: 'https://mcp.test/cb', clientState: 's', codeChallenge: 'c' }],
    ['connect-install', { redirectUri: 'https://connect.test/i/linear/owner', clientState: 's', codeChallenge: 'c' }],
  ] as Array<[Purpose, Payload]>)('a limited %s sign-in continues by itself with the same payload', async (purpose, payload) => {
    const ctx = setup({ tokenAnswers: [...limitedCall] });
    const { callback, state: oldState } = await startLeg(ctx.rc, purpose, payload);

    const { res, page, refresh, retry } = await answer(callback({ code: 'the-secret-code' }), ctx);
    expect(res.status).toBe(502);
    expect(page).toContain(LIMITED_HEADING);
    expect(page).toContain('<p>Nothing was changed. Try again in a moment.</p>');
    expect(page).toContain(AUTO_TEXT);
    expect(page).not.toContain('GitHub refused the sign-in');
    expect(retry.cookies).toHaveLength(1);
    expect(retry.state).toMatch(/^[0-9a-f]{64}$/);
    expect(retry.state).not.toBe(oldState);
    expect(retry.link.searchParams.get('state')).toBe(retry.state);
    expect(refresh).toBe(retry.link.toString());
    for (const secret of ['the-secret-code', oldState]) expect(page).not.toContain(secret);

    const again = await answer(callbackFor(retry.state), ctx);
    expect(again.res.status).toBe(200);
    expect(ctx.seen.identity?.purpose).toBe(purpose);
    expect(ctx.seen.identity?.payload).toStrictEqual(payload);
  });

  it('continues by itself only once in one sign-in, also after other failures and the button', async () => {
    const refused = { status: 200, body: '{"error":"bad_verification_code"}' };
    const ctx = setup({ tokenAnswers: [...limitedCall, ...limitedCall, refused, ...limitedCall] });
    const { callback } = await startLeg(ctx.rc, 'pkce', { clientState: 'xyz' });

    let step = await answer(callback({ code: 'c' }), ctx);
    expect(step.refresh).not.toBeNull();
    const headings = [LIMITED_HEADING, '<h1>GitHub refused the sign-in</h1>', LIMITED_HEADING];
    for (const heading of headings) {
      step = await answer(callbackFor(step.retry.state), ctx);
      expect(step.page).toContain(heading);
      expect(step.refresh).toBeNull();
      expect(step.page).not.toContain(AUTO_TEXT);
      expect(step.retry.cookies).toHaveLength(1);
      expect(step.retry.link.searchParams.get('state')).toBe(step.retry.state);
    }

    const done = await answer(callbackFor(step.retry.state), ctx);
    expect(done.res.status).toBe(200);
    expect(ctx.seen.identity?.payload).toStrictEqual({ clientState: 'xyz' });
  });

  it('a cancel at GitHub after the automatic try hands over the original payload', async () => {
    const ctx = setup({ tokenAnswers: [...limitedCall] });
    const { callback } = await startLeg(ctx.rc, 'device', { deviceCodeHash: 'h' });
    const { retry } = await answer(callback({ code: 'c' }), ctx);

    const denied = await answer(callbackFor(retry.state, { error: 'access_denied' }), ctx);
    expect(denied.res.status).toBe(200);
    expect(ctx.seen.denied).toStrictEqual({ purpose: 'device', payload: { deviceCodeHash: 'h' } });
  });

  it('a user read that stays limited gives the same page', async () => {
    const ctx = setup({ userAnswers: [...limitedCall] });
    const { callback } = await startLeg(ctx.rc, 'pkce', {});
    const { res, page, refresh, retry } = await answer(callback({ code: 'c' }), ctx);
    expect(res.status).toBe(502);
    expect(page).toContain(LIMITED_HEADING);
    expect(refresh).toBe(retry.link.toString());
    expect(page).not.toContain(MOCK_ACCESS_TOKEN);
  });

  it.each([
    ['refused', { tokenStatus: 401 }],
    ['unanswered', { userStatus: 502 }],
  ] as Array<[string, GitHubMockOptions]>)('a %s sign-in does not continue by itself', async (_label, mock) => {
    const ctx = setup(mock);
    const { callback } = await startLeg(ctx.rc, 'pkce', {});
    const { page, refresh } = await answer(callback({ code: 'c' }), ctx);
    expect(refresh).toBeNull();
    expect(page).not.toContain(AUTO_TEXT);
    expect(page).toContain('Nothing was changed. Press the button to try again.');
  });
});

describe('resolveSignIn (D-11 gate)', () => {
  it('records a pending attempt and creates no users row for a non-allowlisted id', async () => {
    const { rc } = setup();
    expect(await resolveSignIn(rc, { githubId: 777, login: 'stranger' }, 'pkce')).toEqual({ allowed: false, reason: 'invite_only' });
    expect(await getPendingAttempt(rc, 777)).toMatchObject({ github_login: 'stranger', attempts: 1, last_flow: 'pkce' });
    expect(await dbOf(rc.env).prepare('SELECT COUNT(*) AS n FROM users').first<number>('n')).toBe(0);
  });

  it('creates the user on first sign-in, refreshes the login afterwards and keeps one row', async () => {
    const { rc, deps } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    const first = await resolveSignIn(rc, { githubId: 100, login: 'alice' }, 'device');
    expect(first).toMatchObject({ allowed: true });
    const second = await resolveSignIn(rc, { githubId: 100, login: 'alice-new' }, 'pkce');
    expect(second).toEqual(first);
    const rows = (await dbOf(rc.env).prepare('SELECT github_login, created_at FROM users').all()).results;
    expect(rows).toEqual([{ github_login: 'alice-new', created_at: deps.now() }]);
    expect(await getPendingAttempt(rc, 100)).toBeNull();
  });

  it('a non-owner whose deletion job is open is refused as account_deleting, not recorded as pending', async () => {
    const { rc, deps } = setup();
    await dbOf(rc.env).prepare('INSERT INTO users (user_id, github_id, github_login, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)').bind('u-gone', 555, 'gone', deps.now(), deps.now()).run();
    expect(await resolveSignIn(rc, { githubId: 555, login: 'gone' }, 'pkce')).toEqual({ allowed: false, reason: 'account_deleting' });
    expect(await getPendingAttempt(rc, 555)).toBeNull();
  });

  it('the owner is allowed without a grant, and a deleting account is refused', async () => {
    const { rc, deps } = setup();
    const owner = await resolveSignIn(rc, { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' }, 'pkce');
    expect(owner.allowed).toBe(true);
    await dbOf(rc.env).prepare('UPDATE users SET deleted_at = ? WHERE github_id = ?').bind(deps.now(), TEST_OWNER_GITHUB_ID).run();
    expect(await resolveSignIn(rc, { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' }, 'pkce')).toEqual({ allowed: false, reason: 'account_deleting' });
  });
});

describe('lookupUserByLogin (D-9)', () => {
  it('maps 200, 404 and 403/429 to the admin form outcomes', async () => {
    const { rc } = setup({ users: { octocat: { status: 200, body: { id: 583231, login: 'octocat' } }, limited: { status: 403 }, busy: { status: 429 }, broken: { status: 500 } } });
    expect(await lookupUserByLogin(rc, 'octocat')).toEqual({ ok: true, identity: { githubId: 583231, login: 'octocat' } });
    expect(await lookupUserByLogin(rc, 'nobody-here')).toEqual({ ok: false, error: 'not_found' });
    expect(await lookupUserByLogin(rc, 'limited')).toEqual({ ok: false, error: 'rate_limited' });
    expect(await lookupUserByLogin(rc, 'busy')).toEqual({ ok: false, error: 'rate_limited' });
    expect(await lookupUserByLogin(rc, 'broken')).toEqual({ ok: false, error: 'upstream' });
  });
});
