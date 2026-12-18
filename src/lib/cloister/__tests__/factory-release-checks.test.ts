import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjectConfig } from '../../projects.js';
import {
  RELEASE_CHECK_RUN_BUDGET_MS,
  classifyReleaseCheck,
  findEnvironment,
  resolveReleaseVerificationConfig,
  runReleaseChecks,
  type ReleaseCheckConfig,
  type ReleaseEnvironmentConfig,
} from '../factory-release-checks.js';

const SHA = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';

type ReleaseBlock = NonNullable<NonNullable<ProjectConfig['verification']>['release']>;

function project(release: ReleaseBlock | undefined, extra: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'web',
    path: '/repo/web',
    github_repo: 'acme/web',
    ...(release ? { verification: { release } } : {}),
    ...extra,
  } as ProjectConfig;
}

function check(overrides: Partial<ReleaseCheckConfig> = {}): ReleaseCheckConfig {
  return {
    id: 'health',
    url: 'https://app.example.com/healthz',
    method: 'GET',
    expectStatus: 200,
    expectBody: null,
    revisionHeader: null,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function environment(checks: ReleaseCheckConfig[], overrides: Partial<ReleaseEnvironmentConfig> = {}): ReleaseEnvironmentConfig {
  return { name: 'production', recoveryUrl: null, settleMs: 0, checks, invalid: null, ...overrides };
}

function response(status: number, body = '', headers: Record<string, string> = {}): Response {
  return new Response(status === 204 || status === 304 ? null : body, { status, headers });
}

describe('resolveReleaseVerificationConfig', () => {
  it('is off unless enabled is true, and for a missing project', () => {
    expect(resolveReleaseVerificationConfig(null)).toEqual({ enabled: false });
    expect(resolveReleaseVerificationConfig(project(undefined))).toEqual({ enabled: false });
    expect(resolveReleaseVerificationConfig(project({ enabled: false }))).toEqual({ enabled: false });
  });

  it('applies defaults and clamps', () => {
    const config = resolveReleaseVerificationConfig(
      project({
        enabled: true,
        environments: {
          production: {
            settle_seconds: 5000,
            checks: [
              { id: 'health', url: 'https://app.example.com/healthz' },
              { id: 'head', url: 'http://localhost:8080/up', method: 'head', timeout_seconds: 0 },
              { id: 'slow', url: 'http://[::1]:9000/', timeout_seconds: 500 },
            ],
          },
          staging: { settle_seconds: -3 },
        },
      }),
    );
    expect(config.enabled).toBe(true);
    if (!config.enabled) return;
    expect(config.hold).toBe(true);
    const production = config.environments[0];
    expect(production.invalid).toBeNull();
    expect(production.settleMs).toBe(600_000);
    expect(production.checks).toEqual([
      {
        id: 'health',
        url: 'https://app.example.com/healthz',
        method: 'GET',
        expectStatus: 200,
        expectBody: null,
        revisionHeader: null,
        timeoutMs: 10_000,
      },
      expect.objectContaining({ id: 'head', method: 'HEAD', timeoutMs: 1_000 }),
      expect.objectContaining({ id: 'slow', timeoutMs: 60_000 }),
    ]);
    expect(config.environments[1]).toEqual({ name: 'staging', recoveryUrl: null, settleMs: 0, checks: [], invalid: null });
  });

  it('reads hold: false and at most 10 environments and 10 checks', () => {
    const environments = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `env${i}`,
        { checks: Array.from({ length: 12 }, (_, j) => ({ id: `c${j}`, url: `https://app.example.com/${j}` })) },
      ]),
    );
    const config = resolveReleaseVerificationConfig(project({ enabled: true, hold: false, environments }));
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.hold).toBe(false);
    expect(config.environments).toHaveLength(10);
    expect(config.environments[0].checks).toHaveLength(10);
  });

  it.each([
    ['an ftp: URL', { id: 'health', url: 'ftp://app.example.com/healthz' }, 'check "health": url must use https (http only for localhost, 127.0.0.1 or [::1])'],
    ['a URL with a password', { id: 'health', url: 'https://user:hunter2@app.example.com/healthz' }, 'check "health": url must not contain a user name or password'],
    ['http to a public host', { id: 'health', url: 'http://example.com' }, 'check "health": url must use https (http only for localhost, 127.0.0.1 or [::1])'],
    ['HEAD with expect_body', { id: 'health', url: 'https://app.example.com/', method: 'HEAD', expect_body: 'ok' }, 'check "health": expect_body needs method GET'],
    ['an invalid method', { id: 'health', url: 'https://app.example.com/', method: 'POST' }, 'check "health": method must be GET or HEAD'],
    ['an out-of-range expect_status', { id: 'health', url: 'https://app.example.com/', expect_status: 700 }, 'check "health": expect_status must be an integer from 100 to 599'],
    ['an invalid id', { id: 'Health!', url: 'https://app.example.com/' }, expect.stringContaining('check "Health!": id must match')],
  ])('marks the environment invalid for %s', (_label, raw, message) => {
    const config = resolveReleaseVerificationConfig(
      project({ enabled: true, environments: { production: { checks: [raw] } } }),
    );
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.environments[0].name).toBe('production');
    expect(config.environments[0].invalid).toEqual(message);
  });

  it('marks a duplicate check id invalid and keeps the first error only', () => {
    const config = resolveReleaseVerificationConfig(
      project({
        enabled: true,
        environments: {
          production: {
            checks: [
              { id: 'health', url: 'https://app.example.com/a' },
              { id: 'health', url: 'https://app.example.com/b' },
              { id: 'other', url: 'ftp://app.example.com/c' },
            ],
          },
        },
      }),
    );
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.environments[0].invalid).toBe('check "health": duplicate check id');
  });

  it('never echoes a password into the error and requires an https recovery_url', () => {
    const config = resolveReleaseVerificationConfig(
      project({
        enabled: true,
        environments: {
          production: { recovery_url: 'http://localhost/runbook', checks: [{ id: 'a', url: 'https://u:secretpw@x.example.com/' }] },
        },
      }),
    );
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.environments[0].invalid).toBe('recovery_url: url must use https');
    expect(JSON.stringify(config)).not.toContain('secretpw');
  });

  it('returns unsupported-layout for a polyrepo project or one without github_repo', () => {
    const release: ReleaseBlock = { enabled: true, environments: { production: {} } };
    expect(
      resolveReleaseVerificationConfig(project(release, { workspace: { type: 'polyrepo' } } as Partial<ProjectConfig>)),
    ).toEqual({ enabled: false, reason: 'unsupported-layout' });
    expect(resolveReleaseVerificationConfig(project(release, { github_repo: undefined }))).toEqual({
      enabled: false,
      reason: 'unsupported-layout',
    });
  });

  it('finds an environment case-insensitively', () => {
    const config = resolveReleaseVerificationConfig(project({ enabled: true, environments: { Production: {} } }));
    expect(findEnvironment(config, 'production')?.name).toBe('Production');
    expect(findEnvironment(config, 'staging')).toBeNull();
    expect(findEnvironment({ enabled: false }, 'production')).toBeNull();
  });
});

describe('classifyReleaseCheck', () => {
  it('rule 1: an aborted request is unknown/timeout', () => {
    expect(classifyReleaseCheck(check(), SHA, { aborted: true, durationMs: 10 })).toEqual({
      outcome: 'unknown',
      reason: 'timeout',
      revision: null,
    });
  });

  it('rule 2: any other error is unknown/unreachable', () => {
    expect(classifyReleaseCheck(check(), SHA, { error: 'TypeError', durationMs: 1 })).toEqual({
      outcome: 'unknown',
      reason: 'unreachable',
      revision: null,
    });
  });

  it('rule 3: a missing revision header is unknown/revision-missing', () => {
    expect(
      classifyReleaseCheck(check({ revisionHeader: 'x-app-revision' }), SHA, { status: 200, headers: {}, body: '', durationMs: 1 }),
    ).toEqual({ outcome: 'unknown', reason: 'revision-missing', revision: null });
  });

  it('rule 3: a header naming another commit is unknown/revision-mismatch', () => {
    const other = 'ffffffffffffffffffffffffffffffffffffffff';
    expect(
      classifyReleaseCheck(check({ revisionHeader: 'x-app-revision' }), SHA, {
        status: 200,
        headers: { 'x-app-revision': other },
        body: 'ok',
        durationMs: 1,
      }),
    ).toEqual({ outcome: 'unknown', reason: 'revision-mismatch', revision: other });
    expect(
      classifyReleaseCheck(check({ revisionHeader: 'x-app-revision' }), SHA, {
        status: 200,
        headers: { 'x-app-revision': 'v1.2' },
        durationMs: 1,
      }).reason,
    ).toBe('revision-mismatch');
  });

  it('rule 3: a short matching revision in any header case passes', () => {
    expect(
      classifyReleaseCheck(check({ revisionHeader: 'X-App-Revision' }), SHA, {
        status: 200,
        headers: { 'X-APP-REVISION': ' 1A2B3C4 ' },
        durationMs: 1,
      }),
    ).toEqual({ outcome: 'pass', revision: '1a2b3c4' });
  });

  it('rule 4: another status is fail/status-mismatch, a redirect included', () => {
    expect(classifyReleaseCheck(check(), SHA, { status: 302, headers: { location: 'https://evil.example/' }, durationMs: 1 })).toEqual({
      outcome: 'fail',
      reason: 'status-mismatch',
      revision: null,
    });
  });

  it('rule 5: a missing expected body is fail/body-mismatch', () => {
    expect(classifyReleaseCheck(check({ expectBody: '"ok"' }), SHA, { status: 200, body: '{"status":"down"}', durationMs: 1 })).toEqual({
      outcome: 'fail',
      reason: 'body-mismatch',
      revision: null,
    });
  });

  it('rule 6: otherwise pass', () => {
    expect(classifyReleaseCheck(check({ expectBody: '"ok"' }), SHA, { status: 200, body: '{"status":"ok"}', durationMs: 1 })).toEqual({
      outcome: 'pass',
      revision: null,
    });
  });
});

describe('runReleaseChecks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records unknown/timeout when the fetch never answers', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
    const run = runReleaseChecks(environment([check({ timeoutMs: 5_000 })]), SHA, { fetch: fetchMock as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(5_001);
    const result = await run;
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toBe('timeout');
    expect(result.results).toEqual([expect.objectContaining({ id: 'health', outcome: 'unknown', reason: 'timeout', status: null })]);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.signal as AbortSignal).aborted).toBe(true);
  });

  it('sends a read-only request and never follows a redirect', async () => {
    const fetchMock = vi.fn(async () => response(302, '', { location: 'https://elsewhere.example.com/' }));
    const result = await runReleaseChecks(environment([check()]), SHA, { fetch: fetchMock as unknown as typeof fetch });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.example.com/healthz');
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'user-agent': 'overdeck-release-check' },
    });
    expect(init.body).toBeUndefined();
    expect(result).toEqual({
      outcome: 'failed',
      reason: 'status-mismatch',
      results: [expect.objectContaining({ outcome: 'fail', reason: 'status-mismatch', status: 302 })],
    });
  });

  it('verifies a matching revision and body, and reads no body for HEAD', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'HEAD' ? response(200) : response(200, '{"status":"ok"}', { 'x-app-revision': SHA }),
    );
    const result = await runReleaseChecks(
      environment([
        check({ expectBody: '"ok"', revisionHeader: 'x-app-revision' }),
        check({ id: 'head', method: 'HEAD' }),
      ]),
      SHA,
      { fetch: fetchMock as unknown as typeof fetch },
    );
    expect(result.outcome).toBe('verified');
    expect(result.reason).toBeUndefined();
    expect(result.results[0]).toMatchObject({ outcome: 'pass', revision: SHA, bodyExcerpt: '{"status":"ok"}' });
    expect(result.results[1]).toMatchObject({ id: 'head', method: 'HEAD', outcome: 'pass', bodyExcerpt: '' });
  });

  it('records unknown/unreachable when fetch throws', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed: getaddrinfo ENOTFOUND app.example.com');
    });
    const result = await runReleaseChecks(environment([check()]), SHA, { fetch: fetchMock as unknown as typeof fetch });
    expect(result).toMatchObject({ outcome: 'unknown', reason: 'unreachable' });
  });

  it('marks the run unknown when a response comes from another revision', async () => {
    const fetchMock = vi.fn(async () => response(200, 'ok', { 'x-app-revision': 'deadbeef' }));
    const result = await runReleaseChecks(environment([check({ revisionHeader: 'x-app-revision' })]), SHA, {
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ outcome: 'unknown', reason: 'revision-mismatch' });
  });

  it('turns the remaining checks into budget-exhausted without a fetch once the budget is spent', async () => {
    let clock = 1_000;
    const fetchMock = vi.fn(async () => {
      clock += RELEASE_CHECK_RUN_BUDGET_MS;
      return response(200, 'ok');
    });
    const result = await runReleaseChecks(
      environment([check({ id: 'one' }), check({ id: 'two' }), check({ id: 'three' })]),
      SHA,
      { fetch: fetchMock as unknown as typeof fetch, now: () => clock },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.results.map((r) => [r.id, r.outcome, r.reason])).toEqual([
      ['one', 'pass', undefined],
      ['two', 'unknown', 'budget-exhausted'],
      ['three', 'unknown', 'budget-exhausted'],
    ]);
    expect(result).toMatchObject({ outcome: 'unknown', reason: 'budget-exhausted' });
  });

  it('waits settle_seconds before the first check', async () => {
    const fetchMock = vi.fn(async () => response(200, 'ok'));
    const run = runReleaseChecks(environment([check()], { settleMs: 30_000 }), SHA, { fetch: fetchMock as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await run).outcome).toBe('verified');
  });

  it('runs no probe for an invalid environment or one without checks', async () => {
    const fetchMock = vi.fn(async () => response(200, 'ok'));
    const deps = { fetch: fetchMock as unknown as typeof fetch };
    expect(await runReleaseChecks(environment([check()], { invalid: 'bad' }), SHA, deps)).toEqual({
      outcome: 'unknown',
      reason: 'invalid-config',
      results: [],
    });
    expect(await runReleaseChecks(environment([]), SHA, deps)).toEqual({ outcome: 'unknown', reason: 'no-checks', results: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts a secret-looking token in the body excerpt and the stored URL', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const fetchMock = vi.fn(async () => response(500, `{"error":"boom","key":"${token}"}`));
    const result = await runReleaseChecks(environment([check({ url: 'https://app.example.com/healthz?token=abc123def456' })]), SHA, {
      fetch: fetchMock as unknown as typeof fetch,
    });
    const [only] = result.results;
    expect(only.outcome).toBe('fail');
    expect(only.bodyExcerpt).not.toContain(token);
    expect(only.bodyExcerpt).toContain('[REDACTED');
    expect(only.url).not.toContain('abc123def456');
  });

  it('caps the body read at 64 KiB and the excerpt at 2,000 characters', async () => {
    const fetchMock = vi.fn(async () => response(200, `${'x'.repeat(70 * 1024)}ok`));
    const result = await runReleaseChecks(environment([check({ expectBody: 'ok' })]), SHA, {
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.results[0]).toMatchObject({ outcome: 'fail', reason: 'body-mismatch' });
    expect(result.results[0].bodyExcerpt).toHaveLength(2_000);
  });
});
