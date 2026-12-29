/**
 * PAN-4264 Work Item 3: runGh meters every gh exec, records rate-limit
 * refusals as pauses, and skips non-essential callers during a pause.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { withGitHubCaller } from '../../../../src/lib/github-quota/caller-context.js';
import * as ghApiFetch from '../../../../src/lib/github-quota/gh-api-fetch.js';
import * as ghJsonRead from '../../../../src/lib/github-quota/gh-json-read.js';
import { flushLedgerWrites, getGitHubQuotaDir, readLedgerWindow } from '../../../../src/lib/github-quota/ledger.js';
import {
  GitHubQuotaPausedError,
  GitHubRateLimitedError,
  readActivePause,
  recordGitHubRefusal,
} from '../../../../src/lib/github-quota/pause-gate.js';
import { answerGhApiReadsInProcess, classifyGhInvocation, isGhRead, runGh } from '../../../../src/lib/github-quota/run-gh.js';
import { NO_SIGN_IN } from '../../../../src/lib/user-access.js';
import { readGraphqlRateLimit, runGitHubGraphql } from '../../../../src/lib/github-graphql-run.js';

describe('runGh (PAN-4264)', () => {
  let home: string;
  const originalHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-run-gh-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(async () => {
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('execs gh and appends an ok ledger line for the resolved caller and bucket', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '[]' });
    const result = await runGh(['pr', 'list', '--json', 'number'], { caller: 'pr-cache', cwd: '/repo', timeout: 20_000, exec });

    expect(result).toEqual({ stdout: '[]' });
    expect(exec).toHaveBeenCalledWith(['pr', 'list', '--json', 'number'], { cwd: '/repo', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    await flushLedgerWrites();
    const [entry] = readLedgerWindow(Date.now());
    expect(entry).toMatchObject({
      kind: 'call', caller: 'pr-cache', pool: 'user', bucket: 'graphql', cost: 1, estimated: true, outcome: 'ok',
    });
  });

  it('refuses in a home without a sign-in before gh starts, and takes a token of its caller (PAN-7850)', async () => {
    vi.stubEnv('GH_TOKEN', NO_SIGN_IN);
    try {
      const exec = vi.fn().mockResolvedValue({ stdout: '[]' });
      await expect(runGh(['pr', 'list'], { caller: 'cli', exec })).rejects.toThrow(
        `gh is not signed in for this Overdeck home. Put GITHUB_TOKEN into ${join(home, '.overdeck.env')}, or add gh to user_access in ${join(home, 'config.yaml')}.`,
      );
      expect(exec).not.toHaveBeenCalled();
      await runGh(['pr', 'list'], { caller: 'cli', exec, env: { GH_TOKEN: 'app-token' } });
      expect(exec).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('meters a read the process answers itself like one gh answered (PAN-5972)', async () => {
    const stub = vi.spyOn(ghApiFetch, 'fetchGhApi').mockResolvedValue('{"id":1}');
    answerGhApiReadsInProcess();
    try {
      expect(await runGh(['api', 'repos/o/r'], { caller: 'ci-repair' })).toEqual({ stdout: '{"id":1}' });
      expect(stub).toHaveBeenCalledWith(['api', 'repos/o/r'], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, caller: 'ci-repair', onHeaders: expect.any(Function), limit: { pool: 'user', bucket: 'rest', family: 'core' }, patience: {} });
      stub.mockRejectedValueOnce(Object.assign(new Error('gh'), { code: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)\n' }));
      await expect(runGh(['api', 'repos/o/r'], { caller: 'merge' })).rejects.toBeInstanceOf(GitHubRateLimitedError);
      stub.mockClear();
      const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
      await runGh(['api', 'repos/o/r'], { caller: 'merge', exec });
      expect(stub).not.toHaveBeenCalled();
    } finally {
      answerGhApiReadsInProcess(false);
      stub.mockRestore();
    }
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())[0]).toMatchObject({ kind: 'call', caller: 'ci-repair', pool: 'user', bucket: 'rest', cost: 1, outcome: 'ok' });
  });

  it('answers a --json read itself, and gives pick the JSON of either way (PAN-7439)', async () => {
    const stub = vi.spyOn(ghJsonRead, 'readGhJson').mockResolvedValue('{"state":"OPEN"}\n');
    const args = ['issue', 'view', '5', '--repo', 'o/r', '--json', 'state'];
    const pick = (json: unknown) => (json as { state: string }).state;
    const exec = vi.fn().mockResolvedValue({ stdout: '{"state":"CLOSED"}\n' });
    answerGhApiReadsInProcess();
    try {
      // `gh` may run without a limit; a request of this process may not.
      expect(await runGh(args, { caller: 'lifecycle', timeout: 0, pick })).toEqual({ stdout: 'OPEN' });
      expect(stub).toHaveBeenCalledWith(args, expect.objectContaining({ timeout: 120_000, caller: 'lifecycle' }));
      expect(await runGh(args, { caller: 'lifecycle', timeout: 0, pick, exec })).toEqual({ stdout: 'CLOSED' });
      expect(exec).toHaveBeenCalledWith(args, expect.objectContaining({ timeout: 0 }));
      await expect(runGh(args, { caller: 'lifecycle', exec: vi.fn().mockResolvedValue({ stdout: '{}' }), pick: () => { throw new TypeError('no labels'); } })).rejects.toThrow('no labels');
    } finally {
      answerGhApiReadsInProcess(false);
      stub.mockRestore();
    }
  });

  it.each<[boolean, string[]]>([
    [true, ['pr', 'view', '1', '--json', 'number']],
    [true, ['issue', 'list']],
    [true, ['api', 'repos/o/r/pulls/1/reviews', '--paginate', '--jq', '.[].id']],
    [true, ['api', 'graphql', '-f', 'query=query { viewer { login } }']],
    [true, ['api', 'graphql', '-f', 'query=query($ids:[ID!]!){nodes(ids:$ids){id}}', '-f', 'ids[]=a', '-F', 'number=1']],
    [false, ['api', 'graphql', '-f', 'query=mutation { x }']],
    [false, ['api', 'graphql', '-f', 'query=query A { x } mutation B { y }']],
    [false, ['api', 'graphql', '-f', 'query={ x }', '-f', 'query=mutation { y }']],
    [false, ['api', 'graphql', '-f', 'query={ x }', '--input', 'body.json']],
    [false, ['api', 'graphql', '-f', 'query={ x }', '-Fquery=@file']],
    [false, ['api', 'graphql', '-F', 'query=@file']],
    [false, ['api', 'repos/o/r/issues', '-f', 'title=x']],
    [false, ['api', '-XPATCH', 'repos/o/r/issues/1']],
    [false, ['api', 'repos/o/r/issues/1', '--method=DELETE']],
    [false, ['pr', 'merge', '1']],
    [false, ['issue', 'edit', '1', '--add-label', 'x']],
    [false, ['label', 'create', 'x']],
    [false, []],
  ])('isGhRead is %s for gh %j: only a read may run twice (PAN-7253)', (read, args) => {
    expect(isGhRead(args)).toBe(read);
  });

  it('takes the caller from the option, else the context, else the fallback (PAN-6698)', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
    await withGitHubCaller('ci-repair', () => runGh(['api', 'repos/o/r/actions/runs'], { exec }));
    await withGitHubCaller('ci-repair', () => runGh(['api', 'repos/o/r'], { caller: 'merge', exec }));
    await withGitHubCaller('close-out', () => runGh(['api', 'repos/o/r'], { fallbackCaller: 'lifecycle', exec }));
    await runGh(['api', 'user', '--jq', '.login'], { fallbackCaller: 'lifecycle', exec });
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now()).map((e) => [e.caller, e.bucket, e.estimated])).toEqual([
      ['ci-repair', 'rest', false],
      ['merge', 'rest', false],
      ['close-out', 'rest', false],
      ['lifecycle', 'rest', false],
    ]);
  });

  it('throws under a test runner for a call nobody named, and records other in production (PAN-6698 FR-3)', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
    await expect(runGh(['api', 'user'], { exec })).rejects.toThrow('runGh: no GitHub caller');
    expect(exec).not.toHaveBeenCalled();

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', '');
    try {
      await runGh(['api', 'user'], { exec });
    } finally {
      vi.unstubAllEnvs();
    }
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now()).map((e) => e.caller)).toEqual(['other']);
  });

  it('records the app pool when the caller hands gh an App token, and the user pool otherwise (PAN-6698)', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
    await runGh(['api', 'repos/o/r/pulls/5/reviews'], { caller: 'review', env: { GH_TOKEN: 'ghs_app' }, exec });
    await runGh(['api', 'repos/o/r/pulls/5/reviews'], { caller: 'review', env: { OVERDECK_PAN_GIT_OP: '1' }, exec });
    await runGh(['api', 'repos/o/r/pulls/5/reviews'], { caller: 'review', pool: 'app', exec });

    expect(exec.mock.calls[0]![1]).toMatchObject({ env: { GH_TOKEN: 'ghs_app' } });
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now()).map((e) => e.pool)).toEqual(['app', 'user', 'app']);
  });

  it('passes killSignal to the exec only when the caller sets one', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
    await runGh(['api', 'repos/o/r/issues/5/comments'], { caller: 'review', timeout: 5_000, killSignal: 'SIGKILL', exec });
    await runGh(['api', 'repos/o/r/issues/5/comments'], { caller: 'review', timeout: 5_000, exec });

    expect(exec.mock.calls[0]![1]).toEqual({ timeout: 5_000, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' });
    expect(exec.mock.calls[1]![1]).toEqual({ timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
  });

  it('prices a gh pr list call by the GraphQL pages it walked (PAN-4291 AC4)', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ number: i }));
    const exec = vi.fn().mockResolvedValue({ stdout: JSON.stringify(rows) });
    const fields = 'number,url,title,state,mergedAt,mergeable,headRefName,headRefOid,baseRefName,isDraft,reviewDecision,reviewRequests,statusCheckRollup,updatedAt,closedAt,author';

    await runGh(['pr', 'list', '--state', 'all', '--limit', '200', '--json', fields], { caller: 'pr-cache', exec });
    await flushLedgerWrites();

    expect(readLedgerWindow(Date.now())[0]).toMatchObject({ kind: 'call', caller: 'pr-cache', cost: 6, outcome: 'ok' });
  });

  it('merges onSuccess fields into the ledger line', async () => {
    const exec = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ data: { rateLimit: { cost: 3, remaining: 4990, limit: 5000, resetAt: '2026-09-27T16:00:00Z' } } }),
    });
    await runGh(['api', 'graphql', '-f', 'query=q'], { caller: 'pipeline-membership', exec, onSuccess: readGraphqlRateLimit });
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())[0]).toMatchObject({
      bucket: 'graphql', cost: 3, estimated: false, remaining: 4990, limit: 5000, resetAt: '2026-09-27T16:00:00Z',
    });
  });

  it('throws GitHubRateLimitedError and writes a pause on rate-limit stderr', async () => {
    const failure = Object.assign(new Error('Command failed: gh api graphql'), {
      code: 1,
      stdout: '',
      stderr: 'GraphQL: API rate limit already exceeded for user ID 678719.',
    });
    const exec = vi.fn().mockRejectedValue(failure);

    const error = await runGh(['api', 'graphql', '-f', 'query=q'], { caller: 'pipeline-membership', exec })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GitHubRateLimitedError);
    expect((error as GitHubRateLimitedError).cause).toBe(failure);
    expect(existsSync(join(getGitHubQuotaDir(), 'pause.json'))).toBe(true);
    expect(readActivePause()).toEqual([expect.objectContaining({ pool: 'user', bucket: 'graphql', kind: 'primary' })]);
    expect(readLedgerWindow(Date.now()).map((e) => e.outcome)).toEqual(['rate_limited']);
  });

  it('throws before exec for a non-essential caller during a pause, and still execs for an essential one', async () => {
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' } });
    const exec = vi.fn().mockResolvedValue({ stdout: '{}' });

    await expect(runGh(['pr', 'view', '12'], { caller: 'pr-sync', exec })).rejects.toBeInstanceOf(GitHubQuotaPausedError);
    expect(exec).not.toHaveBeenCalled();

    await expect(runGh(['api', 'repos/o/r'], { caller: 'pr-sync', exec })).resolves.toEqual({ stdout: '{}' });
    await expect(runGh(['pr', 'view', '12'], { caller: 'merge', exec })).resolves.toEqual({ stdout: '{}' });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('rethrows other failures unchanged and records an error line at cost 1 when GitHub answered (PAN-4291 AC3)', async () => {
    const failure = Object.assign(new Error('Command failed: gh issue view 9'), {
      code: 1,
      stdout: '{"data":{"x":1},"errors":[]}',
      stderr: 'GraphQL: Could not resolve to an Issue with the number of 9.',
    });
    const exec = vi.fn().mockRejectedValue(failure);

    await expect(runGh(['issue', 'view', '9'], { caller: 'close-out', exec })).rejects.toBe(failure);
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())).toEqual([expect.objectContaining({ outcome: 'error', cost: 1, estimated: true })]);
    expect(readActivePause()).toEqual([]);
  });

  it('records a local gh failure at cost 0 when GitHub never saw the call (PAN-4291 AC1, AC2)', async () => {
    const noRemote = Object.assign(new Error('Command failed: gh pr list'), {
      code: 1,
      stdout: '',
      stderr: 'no git remotes found',
    });
    const execNoRemote = vi.fn().mockRejectedValue(noRemote);
    await expect(runGh(['pr', 'list'], { caller: 'pr-cache', exec: execNoRemote })).rejects.toBe(noRemote);

    const enoent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    const execEnoent = vi.fn().mockRejectedValue(enoent);
    await expect(runGh(['pr', 'list'], { caller: 'pr-cache', exec: execEnoent })).rejects.toBe(enoent);

    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())).toEqual([
      expect.objectContaining({ outcome: 'error', cost: 0, estimated: false }),
      expect.objectContaining({ outcome: 'error', cost: 0, estimated: false }),
    ]);
  });

  it('records the endpoint family and op on ok, error and refused lines (PAN-6698 WI-1)', async () => {
    const ok = vi.fn().mockResolvedValue({ stdout: '[]' });
    await runGh(['run', 'list', '--workflow', 'CI'], { caller: 'ci-repair', exec: ok });

    const failed = vi.fn().mockRejectedValue(Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }));
    await expect(runGh(['api', 'repos/o/r/actions/jobs/9/logs'], { caller: 'agent', exec: failed })).rejects.toThrow('gh failed');

    const refused = vi.fn().mockRejectedValue(Object.assign(new Error('gh failed'), {
      stderr: 'HTTP 403: API rate limit exceeded for user ID 1.',
    }));
    await expect(runGh(['api', '-X', 'POST', 'repos/o/r/issues/5/comments'], { caller: 'agent', exec: refused }))
      .rejects.toBeInstanceOf(GitHubRateLimitedError);

    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now()).map((e) => [e.outcome, e.family, e.op])).toEqual([
      ['ok', 'actions', 'run list'],
      ['error', 'actions', 'GET repos/:o/:r/actions/jobs/:n/logs'],
      ['rate_limited', 'core', 'POST repos/:o/:r/issues/:n/comments'],
    ]);
  });

  it('classifies gh invocations into buckets', () => {
    expect(classifyGhInvocation(['api', 'graphql', '-f', 'query=q'])).toEqual({ bucket: 'graphql', estimated: true });
    expect(classifyGhInvocation(['api', '-H', 'Accept: x', 'graphql'])).toEqual({ bucket: 'graphql', estimated: true });
    expect(classifyGhInvocation(['api', 'repos/o/r/pulls'])).toEqual({ bucket: 'rest', estimated: false });
    expect(classifyGhInvocation(['api', '--paginate', 'repos/o/r/issues'])).toEqual({ bucket: 'rest', estimated: true });
    expect(classifyGhInvocation(['issue', 'view', '1'])).toEqual({ bucket: 'graphql', estimated: true });
    expect(classifyGhInvocation(['run', 'list'])).toEqual({ bucket: 'rest', estimated: true });
  });
});

describe('runGitHubGraphql through the meter (PAN-4264)', () => {
  it('does not retry a rate-limit refusal or a pause', async () => {
    const refused = new GitHubRateLimitedError({
      pool: 'user', bucket: 'graphql', kind: 'primary', caller: 'other',
      since: new Date().toISOString(), until: new Date(Date.now() + 60_000).toISOString(),
    });
    const exec = vi.fn().mockRejectedValue(refused);
    const delay = vi.fn().mockResolvedValue(undefined);

    await expect(runGitHubGraphql('query { x }', exec, delay)).rejects.toBe(refused);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it('reads the GraphQL rateLimit selection, or nothing when absent', () => {
    expect(readGraphqlRateLimit('{"data":{"rateLimit":{"cost":2,"remaining":10,"limit":5000,"resetAt":"R"}}}'))
      .toEqual({ cost: 2, estimated: false, remaining: 10, limit: 5000, resetAt: 'R' });
    expect(readGraphqlRateLimit('{"data":{"repository":{}}}')).toEqual({});
  });
});
