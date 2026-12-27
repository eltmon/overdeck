/** PAN-7396: every door takes a lane and a slot, and tells "no answer" from an answer. No network. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gitLabCall, _resetGitLabGateForTests } from '../../gitlab-quota/gate.js';
import { hostReachability, resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { NetworkPausedError, networkLoad, resetNetworkCallsForTests, setDefaultNetworkLane, withNetworkLane } from '../../network/network-call.js';
import { resetWriteTurnsForTests } from '../write-turn.js';
import { RequestTimeLimitError } from '../../time-limit.js';
import { GitHubRequestTimeoutError, withGitHubTimeout } from '../../github-app-auth.js';
import { withGitHubCaller } from '../caller-context.js';
import { GITHUB_API_HOST, gitHubLane, gitHubNetworkCall, setGitHubTransport } from '../github-door.js';
import { githubRest } from '../github-rest.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { isNoAnswer } from '../no-answer.js';
import { appAuthFetch, appRestFetch } from '../rest-meter.js';
import { runGh } from '../run-gh.js';

const lowData = () => setDataModeState({ setting: 'low', low: true, reason: 'test' });
const offline = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-door-'));
  vi.stubEnv('OVERDECK_HOME', home);
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
  resetWriteTurnsForTests();
});
afterEach(async () => {
  vi.useRealTimers();
  resetNetworkCallsForTests();
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function lines() {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now());
}

describe('gitHubLane', () => {
  it('follows the enclosing lane, else the process default, else the caller; a write always goes', async () => {
    expect(gitHubLane('pr-cache', false)).toBe('background');
    expect(gitHubLane('github-state', false)).toBe('pulse');
    expect(gitHubLane('pr-cache', true)).toBe('foreground');
    await withNetworkLane('background', async () => {
      expect(gitHubLane('merge', false)).toBe('background');
      expect(gitHubLane('merge', true)).toBe('foreground');
    });
    setDefaultNetworkLane('foreground');
    expect(gitHubLane('pr-cache', false)).toBe('foreground');
  });
});

describe('runGh', () => {
  it('refuses a background read in low-data mode unsent and unrecorded, and sends a write by the same caller', async () => {
    lowData();
    const exec = vi.fn(async () => ({ stdout: '' }));
    await expect(runGh(['pr', 'view', '1'], { caller: 'pr-cache', exec })).rejects.toBeInstanceOf(NetworkPausedError);
    expect(exec).not.toHaveBeenCalled();
    expect(await lines()).toEqual([]);
    await runGh(['issue', 'edit', '1', '--add-label', 'x'], { caller: 'close-out', exec });
    await runGh(['api', '--method', 'POST', 'repos/o/r/actions/runs/1/rerun-failed-jobs'], { caller: 'ci-repair', exec });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no connection', { stderr: 'error connecting to api.github.com\ncheck your internet connection' }],
    ['a killed gh', { killed: true, stderr: '' }],
    ['a captive portal', { stderr: 'Get "https://api.github.com/": tls: failed to verify certificate: x509: certificate signed by unknown authority' }],
  ])('records %s as unreachable at cost 0', async (_name, failure) => {
    const error = await runGh(['pr', 'view', '1'], { caller: 'merge', exec: async () => { throw Object.assign(new Error('Command failed'), failure); } }).catch((e: unknown) => e);
    expect(isNoAnswer(error)).toBe(true);
    expect(await lines()).toMatchObject([{ caller: 'merge', outcome: 'unreachable', cost: 0, estimated: false }]);
  });

  it('three failed connections stop background work, and an answer starts it again', async () => {
    const exec = vi.fn(async (): Promise<{ stdout: string }> => { throw Object.assign(new Error('x'), { stderr: 'error connecting to api.github.com' }); });
    const read = () => runGh(['pr', 'view', '1'], { caller: 'pr-cache', exec }).catch((e: unknown) => e);
    for (let i = 0; i < 50; i += 1) expect(isNoAnswer(await read())).toBe(true);
    expect(exec).toHaveBeenCalledTimes(3);
    exec.mockRejectedValueOnce(Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' }));
    expect(isNoAnswer(await runGh(['pr', 'view', '1'], { caller: 'merge', exec }).catch((e: unknown) => e))).toBe(false);
    expect(hostReachability(GITHUB_API_HOST)).toBe('online');
  });

  it('gives up its own time limit in the queue without starting gh', async () => {
    vi.useFakeTimers();
    const exec = vi.fn(() => new Promise<{ stdout: string }>(() => undefined));
    for (let i = 0; i < 4; i += 1) void runGh(['pr', 'view', '1'], { caller: 'merge', exec });
    const refused = expect(runGh(['pr', 'view', '1'], { caller: 'merge', timeout: 5_000, exec })).rejects.toBeInstanceOf(NetworkPausedError);
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;
    expect(exec).toHaveBeenCalledTimes(4);
  });
});

describe('a process that keeps its connections (PAN-7439)', () => {
  const never = () => new Promise<never>(() => undefined);
  beforeEach(() => {
    vi.useFakeTimers();
    setGitHubTransport({ send: fetch });
  });
  afterEach(() => { setGitHubTransport(null); });

  it('gives up a live read after 60 s whatever its own limit, a background read at its limit, and a write never', async () => {
    const ended: string[] = [];
    const call = (name: string, options: { caller: 'merge' | 'pr-cache'; write: boolean }) =>
      void gitHubNetworkCall({ ...options, waitLimitMs: 5_000 }, never).catch((error: NetworkPausedError) => ended.push(`${name} ${error.reason}`));
    call('first', { caller: 'merge', write: false });
    call('second', { caller: 'merge', write: false });
    call('write', { caller: 'pr-cache', write: true });
    call('live read', { caller: 'merge', write: false });
    call('background read', { caller: 'pr-cache', write: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ended).toEqual(['background read busy']);
    await vi.advanceTimersByTimeAsync(54_000);
    expect(ended).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toEqual(['background read busy', 'live read busy']);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(ended).toHaveLength(2);
    expect(networkLoad(GITHUB_API_HOST)).toEqual({ running: 2, waiting: 1 });
  });

  it('counts gh processes apart: four of them hold up no request', async () => {
    const exec = vi.fn(never);
    for (let i = 0; i < 5; i += 1) void runGh(['pr', 'create'], { caller: 'merge', exec }).catch(() => undefined);
    // Writes start one second apart (PAN-7625).
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exec).toHaveBeenCalledTimes(4);
    await expect(gitHubNetworkCall({ caller: 'pr-cache', write: false }, async () => 'sent')).resolves.toBe('sent');
  });
});

describe('the REST doors', () => {
  const deps = (answer: () => Promise<Response>) => ({ fetchImpl: vi.fn(answer) as unknown as typeof fetch, installationToken: async () => null, userToken: async () => 'token' });
  const LIST = { caller: 'pr-cache', repo: 'o/r', path: 'repos/o/r/pulls' } as const;

  it('githubRest records a request without an answer and rethrows it as one', async () => {
    await expect(githubRest(LIST, deps(async () => { throw offline(); }))).rejects.toSatisfy(isNoAnswer);
    expect(await lines()).toMatchObject([{ caller: 'pr-cache', pool: 'user', outcome: 'unreachable', cost: 0, op: 'GET repos/:o/:r/pulls' }]);
  });

  it('an error status is an answer: it closes the breaker', async () => {
    for (let i = 0; i < 2; i += 1) await githubRest(LIST, deps(async () => { throw offline(); })).catch(() => undefined);
    expect(hostReachability(GITHUB_API_HOST)).toBe('degraded');
    await expect(githubRest(LIST, deps(async () => new Response('', { status: 500 })))).rejects.toThrow('GitHub REST 500');
    expect(hostReachability(GITHUB_API_HOST)).toBe('online');
  });

  it('appRestFetch and appAuthFetch record it too, and only once inside withGitHubTimeout', async () => {
    const down = (async () => { throw offline(); }) as unknown as typeof fetch;
    await withGitHubCaller('review', async () => {
      await expect(withGitHubTimeout('POST x', (signal) => appRestFetch('/repos/o/r/statuses/1', { method: 'POST', signal }, down))).rejects.toThrow('fetch failed');
      await expect(appAuthFetch('/app', {}, down)).rejects.toThrow('fetch failed');
    });
    expect(await lines()).toMatchObject([
      { caller: 'review', pool: 'app', outcome: 'unreachable', op: 'POST repos/:o/:r/statuses/:n' },
      { caller: 'review', pool: 'app', outcome: 'unreachable', op: 'GET app' },
    ]);
  });

  it('withGitHubTimeout: a request without an answer in time says so to the breaker', async () => {
    vi.useFakeTimers();
    const refused = expect(withGitHubTimeout('GET x', () => new Promise(() => undefined), { timeoutMs: 100 })).rejects.toSatisfy(isNoAnswer);
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    expect(hostReachability(GITHUB_API_HOST)).toBe('degraded');
  });
});

describe('isNoAnswer', () => {
  it('knows the time limits of this repository, and a cause inside a wrapper', () => {
    expect(isNoAnswer(new GitHubRequestTimeoutError('GET x', 1))).toBe(true);
    expect(isNoAnswer(new RequestTimeLimitError('GET x', 1))).toBe(true);
    expect(isNoAnswer(new Error('tracker', { cause: new NetworkPausedError('h', 'offline', 0) }))).toBe(true);
    expect(isNoAnswer(new Error('GitHub API 404: Not Found'))).toBe(false);
  });
});

describe('the wait for a slot', () => {
  it('is left at once when the caller gives up', async () => {
    const run = vi.fn(async () => 'ok');
    await expect(gitHubNetworkCall({ caller: 'cli', write: false, signal: AbortSignal.abort(new Error('gone')) }, run)).rejects.toThrow('gone');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('gitLabCall', () => {
  beforeEach(() => _resetGitLabGateForTests());

  it.each([
    ['mr view', false], ['mr list --merged', false], ['GET merge_requests/:iid', false], ['api merge_requests', false],
    ['mr merge', true], ['mr create', true], ['mr note', true], ['mr approve', true], ['POST cancel_merge_when_pipeline_succeeds', true], ['mr something-new', true],
  ])('in low-data mode a background %s is sent: %s', async (op, sent) => {
    lowData();
    const run = vi.fn(async () => 'ok');
    const outcome = await gitLabCall({ op, fallbackCaller: 'pr-cache' }, run).catch((e: unknown) => e);
    expect(run).toHaveBeenCalledTimes(sent ? 1 : 0);
    if (!sent) expect(isNoAnswer(outcome)).toBe(true);
  });
});
