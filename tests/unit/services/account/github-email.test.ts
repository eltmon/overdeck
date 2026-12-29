import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '../../../../services/account/src/env.ts';
import {
  authorizeUrl,
  fetchPrimaryVerifiedEmail,
  GITHUB_EMAILS_TIMEOUT_MS,
  GITHUB_GATEWAY_SCOPE,
  isUsableEmail,
  noreplyEmail,
  type EmailResult,
} from '../../../../services/account/src/github.ts';
import { defaultHandlers, handleCallback, type GitHubSession, type PurposeHandlers } from '../../../../services/account/src/github-callback.ts';
import { json } from '../../../../services/account/src/http.ts';
import { startGitHubLeg, STATE_COOKIE } from '../../../../services/account/src/sign-in.ts';
import { githubMock, MOCK_ACCESS_TOKEN, type GitHubMockOptions } from './helpers/github-mock.ts';
import { makeDeps, makeEnv, makeRc, TEST_BASE_URL } from './helpers/harness.ts';

const EMAILS_URL = 'https://api.github.com/user/emails';
const ignore = () => undefined;

function failed(reason: string, status: number | null) {
  return { ok: false, step: 'email', reason, status, githubError: null, retryAfterS: null };
}

function setup(mock: GitHubMockOptions = {}) {
  const gh = githubMock(mock);
  const deps = makeDeps({ now: Date.UTC(2026, 11, 7, 12), fetch: gh.fetch });
  const rc = makeRc({ env: makeEnv(), deps });
  return { gh, rc };
}

function emailCalls(gh: ReturnType<typeof githubMock>) {
  return gh.calls.filter((c) => c.url === EMAILS_URL);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GitHub email read for the mcp-gateway purpose (PAN-6242)', () => {
  it('authorizeUrl keeps scope=read:user by default and asks for user:email with the gateway scope', () => {
    const { rc } = setup();
    expect(new URL(authorizeUrl(rc.config, 's')).searchParams.get('scope')).toBe('read:user');
    expect(new URL(authorizeUrl(rc.config, 's', GITHUB_GATEWAY_SCOPE)).searchParams.get('scope')).toBe('read:user user:email');
  });

  it('returns the primary verified address from a list of three and sends the bearer token', async () => {
    const { gh, rc } = setup({
      emails: {
        status: 200,
        body: [
          { email: 'other@example.test', primary: false, verified: true },
          { email: 'me@example.test', primary: true, verified: true },
          { email: 'old@example.test', primary: false, verified: false },
        ],
      },
    });
    expect(await fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore)).toEqual({ ok: true, email: 'me@example.test' });
    const calls = emailCalls(gh);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${MOCK_ACCESS_TOKEN}`);
  });

  it('returns email null when the primary address is unverified', async () => {
    const { rc } = setup({ emails: { status: 200, body: [{ email: 'x@example.test', primary: true, verified: false }] } });
    expect(await fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore)).toEqual({ ok: true, email: null });
  });

  it('returns email null when the primary address has 255 characters', async () => {
    const long = `${'a'.repeat(255 - '@example.test'.length)}@example.test`;
    expect(long).toHaveLength(255);
    const { rc } = setup({ emails: { status: 200, body: [{ email: long, primary: true, verified: true }] } });
    expect(await fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore)).toEqual({ ok: true, email: null });
  });

  it.each([
    ['401', { status: 401, body: { message: 'Bad credentials' } }, 'http', 401],
    ['500', { status: 500, body: { message: 'boom' } }, 'http', 500],
    ['a non-array body', { status: 200, body: { email: 'me@example.test' } }, 'unreadable', 200],
  ])('fails after one call on %s', async (_label, emails, reason, status) => {
    const { gh, rc } = setup({ emails });
    expect(await fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore)).toEqual(failed(reason, status));
    expect(emailCalls(gh)).toHaveLength(1);
  });

  it('repeats a limited read 300 ms later (PAN-7903)', async () => {
    vi.useFakeTimers();
    const address = { email: 'me@example.test', primary: true, verified: true };
    const { gh, rc } = setup({ emailAnswers: [{ status: 429, body: '{}' }, { status: 200, body: JSON.stringify([address]) }] });
    const pending = fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore);
    await vi.advanceTimersByTimeAsync(299);
    expect(emailCalls(gh)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(emailCalls(gh)).toHaveLength(2);
    expect(await pending).toEqual({ ok: true, email: 'me@example.test' });
  });

  it('gives up after 10 s without an answer and does not repeat (fake timers)', async () => {
    vi.useFakeTimers();
    const { gh, rc } = setup({ emails: 'hang' });
    let settled: EmailResult | undefined;
    const pending = fetchPrimaryVerifiedEmail(rc, MOCK_ACCESS_TOKEN, ignore).then((r) => {
      settled = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(GITHUB_EMAILS_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual(failed('no_answer', null));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(emailCalls(gh)).toHaveLength(1);
  });

  it('isUsableEmail refuses short, whitespace, control-character and @-less values', () => {
    expect(isUsableEmail('a@b')).toBe(true);
    expect(isUsableEmail('ab')).toBe(false);
    expect(isUsableEmail('abc')).toBe(false);
    expect(isUsableEmail('a b@c')).toBe(false);
    expect(isUsableEmail('a\u0001@c')).toBe(false);
  });

  it('noreplyEmail builds GitHub\'s private address', () => {
    expect(noreplyEmail({ githubId: 42, login: 'octo' })).toBe('42+octo@users.noreply.github.com');
  });

  it('handleCallback hands the handler a GitHubSession whose primaryEmail() calls /user/emails once with the bearer token', async () => {
    const { gh, rc } = setup({ emails: { status: 200, body: [{ email: 'me@example.test', primary: true, verified: true }] } });
    let result: EmailResult | undefined;
    const handlers: PurposeHandlers = {
      ...defaultHandlers,
      pkce: {
        async onIdentity(_rc: RequestContext, _payload, _identity, github: GitHubSession) {
          result = await github.primaryEmail();
          return json({ handled: true }, 200);
        },
        async onDenied() {
          return json({ denied: true }, 200);
        },
      },
    };
    const start = await startGitHubLeg(rc, 'pkce', {});
    const state = /__Host-od_state=([0-9a-f]+);/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
    expect(emailCalls(gh)).toHaveLength(0);

    const url = new URL(`${TEST_BASE_URL}/auth/github/callback`);
    url.searchParams.set('state', state);
    url.searchParams.set('code', 'gh-code');
    const res = await handleCallback(new Request(url, { headers: { Cookie: `${STATE_COOKIE}=${state}` } }), rc, handlers);

    expect(res.status).toBe(200);
    expect(result).toEqual({ ok: true, email: 'me@example.test' });
    const calls = emailCalls(gh);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${MOCK_ACCESS_TOKEN}`);
  });

  it('a failed email read is logged with step email, without an address or a token (PAN-7903)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { rc } = setup({ emails: { status: 200, body: { email: 'me@example.test' } } });
    const handlers: PurposeHandlers = {
      ...defaultHandlers,
      pkce: {
        async onIdentity(_rc: RequestContext, _payload, _identity, github: GitHubSession) {
          const result = await github.primaryEmail();
          return result.ok ? json({ handled: true }, 200) : github.failedPage(result);
        },
        async onDenied() {
          return json({ denied: true }, 200);
        },
      },
    };
    const start = await startGitHubLeg(rc, 'pkce', {});
    const state = /__Host-od_state=([0-9a-f]+);/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
    const url = new URL(`${TEST_BASE_URL}/auth/github/callback`);
    url.searchParams.set('state', state);
    url.searchParams.set('code', 'gh-code');
    const res = await handleCallback(new Request(url, { headers: { Cookie: `${STATE_COOKIE}=${state}` } }), rc, handlers);

    expect(res.status).toBe(502);
    expect(res.headers.getSetCookie()).toHaveLength(1);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toStrictEqual([
      { frame: 'github-callback', purpose: 'pkce', step: 'email', reason: 'unreadable', status: 200, retryAfterS: null, githubError: null, attempt: 1 },
    ]);
    const all = log.mock.calls.flat().join('\n');
    for (const secret of ['@', MOCK_ACCESS_TOKEN, state, 'gh-code']) expect(all).not.toContain(secret);
  });
});
