/** PAN-6698 WI-8: `pan ci wait` against a mocked dashboard. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ciWaitCommand, type CiWaitOptions } from '../ci.js';
import { exitWith, type GitHubWaitCliDeps } from '../github-wait-loop.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ci = (status: string, conclusion: string | null = null) => ({ sha: A, suites: [{ name: 'CI', status, conclusion, isCi: true }, { name: 'guard', status: 'completed', conclusion: 'success', isCi: false }] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function makeDeps(answers: Array<() => Response>) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    fetch: vi.fn(async (_path: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000)); // wall-clock-ok: simulated latency on fake timers
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    }),
    gh: vi.fn<GitHubWaitCliDeps['gh']>(async () => { throw new Error('gh failed'); }),
    git: vi.fn<GitHubWaitCliDeps['git']>(async (args) => (args[0] === 'remote' ? 'https://github.com/eltmon/overdeck.git\n' : `${A}\n`)),
    stdout: (line: string) => void out.push(line),
    stderr: (line: string) => void err.push(line),
  };
  return { deps, out, err };
}

async function run(branch: string | undefined, options: CiWaitOptions, deps: GitHubWaitCliDeps): Promise<number> {
  const done = exitWith(() => ciWaitCommand(branch, options, deps), deps);
  // Step the clock until the command ends: its first lazy import is real I/O.
  let settled = false;
  void done.finally(() => { settled = true; });
  while (!settled) await vi.advanceTimersByTimeAsync(1_000);
  await done;
  return process.exitCode as number;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); process.exitCode = undefined; });

describe('pan ci wait (PAN-6698 WI-8)', () => {
  it('keeps the commit the first answer named, and exits 0 on success', async () => {
    const { deps, err } = makeDeps([
      () => json({ status: 'pending', ci: ci('queued') }), () => json({ status: 'pending', ci: ci('queued') }),
      () => json({ status: 'done', outcome: 'success', reason: 'ci-success', ci: ci('completed', 'success') }),
    ]);
    expect(await run(undefined, {}, deps)).toBe(0);
    expect(deps.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/github/ci/eltmon/overdeck/wait?&timeoutMs=50000',
      `/api/github/ci/eltmon/overdeck/wait?sha=${A}&timeoutMs=50000`,
      `/api/github/ci/eltmon/overdeck/wait?sha=${A}&timeoutMs=50000`,
    ]);
    expect(err).toEqual(['CI of eltmon/overdeck: aaaaaaaa: CI queued']);
  });

  it('exits 1 on failure, resolving a short --commit in the checkout', async () => {
    const { deps } = makeDeps([() => json({ status: 'done', outcome: 'failure', reason: 'ci-failure', ci: ci('completed', 'failure') })]);
    expect(await run('main', { commit: 'aaaaaaa' }, deps)).toBe(1);
    expect(deps.fetch).toHaveBeenCalledWith(`/api/github/ci/eltmon/overdeck/wait?branch=main&sha=${A}&timeoutMs=50000`);
  });

  it('exits 2 at the timeout', async () => {
    const { deps } = makeDeps([() => json({ status: 'pending', ci: ci('queued') })]);
    expect(await run('main', { timeout: '5s' }, deps)).toBe(2);
  });

  it('exits 5 for a superseded commit and names the newer head', async () => {
    const { deps, out } = makeDeps([() => json({ status: 'done', outcome: 'superseded', reason: 'ci-superseded', supersededBy: B, ci: ci('completed', 'cancelled') })]);
    expect(await run('main', { commit: A }, deps)).toBe(5);
    expect(out[0]).toContain(`wait on ${B}`);
  });

  it('with no dashboard, one direct read of the commit decides; a green guard run alone does not', async () => {
    const { deps } = makeDeps([() => json({ error: 'reader-unavailable' }, 503)]);
    const guard = { id: 1, name: 'guard', path: '.github/workflows/no-planning-on-main.yml', status: 'completed', conclusion: 'success' };
    deps.gh.mockResolvedValue(JSON.stringify({ workflow_runs: [guard] }));
    expect(await run('main', { commit: A }, deps)).toBe(3);
    deps.gh.mockResolvedValue(JSON.stringify({ workflow_runs: [guard, { id: 2, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }] }));
    expect(await run('main', { commit: A }, deps)).toBe(0);
    // PAN-6339: a cancelled run is no failure.
    deps.gh.mockResolvedValue(JSON.stringify({ workflow_runs: [{ id: 2, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'cancelled' }] }));
    expect(await run('main', { commit: A }, deps)).toBe(3);
    expect(deps.gh).toHaveBeenCalledTimes(3);
  });

  it('exits 4 on a bad --repo or an unknown --commit', async () => {
    const { deps } = makeDeps([() => json({})]);
    deps.git.mockRejectedValue(new Error('unknown revision'));
    expect(await run('main', { repo: 'overdeck' }, deps)).toBe(4);
    expect(await run('main', { repo: 'eltmon/overdeck', commit: 'deadbee' }, deps)).toBe(4);
    expect(deps.fetch).not.toHaveBeenCalled();
  });
});
