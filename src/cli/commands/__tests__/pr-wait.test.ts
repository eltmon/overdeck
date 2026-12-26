/** PAN-6698 WI-8: `pan pr wait` against a mocked dashboard. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BEFORE_AGGREGATES } from '../../../lib/ci/__tests__/check-rows.fixture.js';
import { exitWith, type GitHubWaitCliDeps } from '../github-wait-loop.js';
import { prWaitCommand } from '../pr.js';

const URL_42 = 'https://github.com/eltmon/overdeck/pull/42';
const view = (checks: string, headSha = 'aaaaaaaaaa') => ({ headSha, snapshot: { state: 'open', checks, reviewState: 'none', mergeable: null } });
const pending = (checks: string, headSha?: string) => ({ status: 'pending', pr: view(checks, headSha) });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function makeDeps(answers: Array<() => Promise<Response> | Response>) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    fetch: vi.fn(async (_path: string) => {
      // The route holds each request for its chunk; only the last answer repeats.
      await new Promise((resolve) => setTimeout(resolve, 1_000)); // wall-clock-ok: simulated latency on fake timers
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    }),
    gh: vi.fn(async (_args: string[]) => { throw new Error('gh failed'); }) as ReturnType<typeof vi.fn<GitHubWaitCliDeps['gh']>>,
    git: vi.fn(async () => 'git@github.com:eltmon/overdeck.git\n'),
    stdout: (line: string) => void out.push(line),
    stderr: (line: string) => void err.push(line),
  };
  return { deps, out, err };
}

async function run(text: string, options: Parameters<typeof prWaitCommand>[1], deps: GitHubWaitCliDeps): Promise<number> {
  const done = exitWith(() => prWaitCommand(text, options, deps), deps);
  // Step the clock until the command ends: its first lazy import is real I/O.
  let settled = false;
  void done.finally(() => { settled = true; });
  while (!settled) await vi.advanceTimersByTimeAsync(1_000);
  await done;
  return process.exitCode as number;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); process.exitCode = undefined; });

describe('pan pr wait (PAN-6698 WI-8)', () => {
  it('exits 0 when met, printing one progress line per state change', async () => {
    const { deps, out, err } = makeDeps([
      () => json(pending('pending')), () => json(pending('pending')), () => json(pending('pending', 'bbbbbbbbbb')),
      () => json({ status: 'done', outcome: 'success', reason: 'checks-green', pr: view('green', 'bbbbbbbbbb') }),
    ]);
    expect(await run(URL_42, { until: 'checks' }, deps)).toBe(0);
    expect(err).toHaveLength(2);
    expect(err[1]).toContain('bbbbbbbb');
    expect(out).toEqual(['PR eltmon/overdeck#42: checks-green (open at bbbbbbbb, checks green, review none, mergeable unknown)']);
    expect(deps.fetch).toHaveBeenLastCalledWith('/api/github/pull-requests/eltmon/overdeck/42/wait?until=checks&timeoutMs=50000');
    expect(deps.gh).not.toHaveBeenCalled();
  });

  it('exits 1 on an unfavourable result, and --json prints the answer on one line', async () => {
    const answer = { status: 'done', outcome: 'failure', reason: 'checks-red', pr: view('red') };
    const { deps, out } = makeDeps([() => json(answer)]);
    expect(await run('42', { until: 'checks', json: true }, deps)).toBe(1);
    expect(out).toEqual([JSON.stringify(answer)]);
  });

  it('prints why no review can come and how to fix it (PAN-7222)', async () => {
    const { deps, out } = makeDeps([() => json({ status: 'done', outcome: 'failure', reason: 'no-review-coming', detail: 'PAN-7199 is closed. Reopen it.', pr: view('green') })]);
    expect(await run('42', { until: 'review' }, deps)).toBe(1);
    expect(out[0]).toContain('no-review-coming');
    expect(out[0]).toContain('\nPAN-7199 is closed. Reopen it.');
  });

  it('exits 2 when --timeout passes', async () => {
    const { deps } = makeDeps([() => json(pending('pending'))]);
    expect(await run('#42', { until: 'checks', timeout: '10s' }, deps)).toBe(2);
    expect(deps.fetch).toHaveBeenCalledTimes(10);
  });

  it('resolves an issue id through the dashboard', async () => {
    const { deps } = makeDeps([
      () => json({ key: { host: 'github.com', repository: 'eltmon/overdeck', number: 42 } }),
      () => json({ status: 'done', outcome: 'success', reason: 'approved', pr: view('green') }),
    ]);
    expect(await run('PAN-7', { until: 'review' }, deps)).toBe(0);
    expect(deps.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/github/pull-requests/by-issue/PAN-7', '/api/github/pull-requests/eltmon/overdeck/42/wait?until=review&timeoutMs=50000',
    ]);
  });

  it('with no dashboard, one direct read decides', async () => {
    const { deps } = makeDeps([() => { throw new Error('ECONNREFUSED'); }]);
    deps.gh.mockResolvedValue(JSON.stringify({ state: 'OPEN', headRefOid: 'aaaaaaaaaa', mergeable: 'CONFLICTING', reviewDecision: '', statusCheckRollup: [] }));
    expect(await run(URL_42, { until: 'mergeable' }, deps)).toBe(1);
    expect(deps.gh).toHaveBeenCalledTimes(1);

    expect(await run('PAN-7', { until: 'mergeable' }, deps)).toBe(1);
    expect(deps.gh).toHaveBeenLastCalledWith(expect.arrayContaining(['pr', 'view', 'feature/pan-7']));
  });

  it.each([
    ['the CI run finished', [{ id: 2, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }], 0],
    ['the CI run is still going', [{ id: 2, path: '.github/workflows/ci.yml', status: 'in_progress', conclusion: null }], 3],
    ['the workflow runs cannot be read', null, 3],
  ])('with no dashboard, green rows decide a checks wait only when %s (PAN-6339)', async (_name, runs, exit) => {
    const { deps } = makeDeps([() => { throw new Error('ECONNREFUSED'); }]);
    deps.gh.mockImplementation(async (args) => {
      if (args[0] === 'pr') {
        return JSON.stringify({ url: URL_42, state: 'OPEN', headRefOid: 'a', mergeable: 'MERGEABLE', reviewDecision: '', statusCheckRollup: BEFORE_AGGREGATES });
      }
      // PAN-6867: the host is always named, or `GH_HOST` would send the read elsewhere.
      expect(args.slice(2)).toEqual(['--hostname', 'github.com']);
      if (args[1] === 'repos/eltmon/overdeck/pulls/42') return JSON.stringify({ head: { sha: 'a' } });
      expect(args[1]).toBe('repos/eltmon/overdeck/actions/runs?head_sha=a&per_page=100');
      if (!runs) throw new Error('HTTP 502');
      return JSON.stringify({ workflow_runs: runs });
    });
    expect(await run(URL_42, { until: 'checks' }, deps)).toBe(exit);
  });

  it.each([
    ['not running', () => { throw new Error('ECONNREFUSED'); }],
    ['a peer', () => json({ error: 'reader-unavailable' }, 503)],
    ['a build without the route', () => json({ error: 'Not found' }, 404)],
  ])('exits 3 when the dashboard is %s and the direct read decides nothing', async (_name, answer) => {
    const { deps, err } = makeDeps([answer]);
    deps.gh.mockResolvedValue(JSON.stringify({ state: 'OPEN', headRefOid: 'a', mergeable: 'UNKNOWN', reviewDecision: '', statusCheckRollup: [] }));
    expect(await run(URL_42, { until: 'checks' }, deps)).toBe(3);
    expect(deps.gh).toHaveBeenCalledTimes(1);
    expect(err.at(-1)).toContain('cannot wait without polling GitHub');
  });

  it('waits out a dashboard restart without reading GitHub', async () => {
    const down = () => { throw new Error('ECONNREFUSED'); };
    const { deps } = makeDeps([
      () => json(pending('pending')), down, down, down, () => json({ status: 'done', outcome: 'success', reason: 'checks-green', pr: view('green') }),
    ]);
    expect(await run(URL_42, { until: 'checks' }, deps)).toBe(0);
    expect(deps.gh).not.toHaveBeenCalled();
  });

  it.each([
    ['a bad --until', URL_42, { until: 'deployed' }],
    ['a missing --until', URL_42, {}],
    ['a bad --timeout', URL_42, { until: 'checks', timeout: '7h' }],
    ['a bad PR', 'not-a-pr', { until: 'checks' }],
  ])('exits 4 on %s without a request', async (_name, text, options) => {
    const { deps } = makeDeps([() => json({})]);
    expect(await run(text, options, deps)).toBe(4);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('exits 4 on an unknown PR', async () => {
    const { deps } = makeDeps([() => json({ error: 'unknown-pr' }, 404)]);
    expect(await run(URL_42, { until: 'checks' }, deps)).toBe(4);
  });
});
