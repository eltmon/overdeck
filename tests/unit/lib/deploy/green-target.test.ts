/** PAN-7036 WI-2: the commit `pan reload --green` builds. */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recheckGreenTarget, resolveGreenTarget, type GreenTargetDeps } from '../../../../src/lib/deploy/green-target.js';
import { requireRunningBuildCommit } from '../../../../src/lib/deploy/running-boot-gates.js';

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function initRepo(): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'overdeck-green-target-'));
  temporaryRoots.push(root);
  const repoRoot = join(root, 'repo');
  await fs.mkdir(repoRoot);
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.name', 'Overdeck Test'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.email', 'test@overdeck.local'], { cwd: repoRoot });
  await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/eltmon/overdeck.git'], { cwd: repoRoot });
  return repoRoot;
}

let counter = 0;
async function commit(repoRoot: string, message: string): Promise<string> {
  counter += 1;
  // Each commit touches its own file so diverging branches never conflict on merge.
  await fs.writeFile(join(repoRoot, `file-${counter}.txt`), `${message}\n`);
  await execFileAsync('git', ['add', '-A'], { cwd: repoRoot });
  await execFileAsync('git', ['commit', '-m', message], { cwd: repoRoot });
  return String((await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout).trim();
}

async function realRunGit(args: string[], cwd: string) {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

function fetchGreenCommits(greenCommits: string[]): GreenTargetDeps['fetchDashboard'] {
  return vi.fn(async () => new Response(JSON.stringify({ greenCommits, hasCiWorkflow: true }), { status: 200 }));
}

describe('resolveGreenTarget (PAN-7036)', () => {
  it('picks the newest green commit behind a tip that is not green, across a merge commit', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');
    // The PR branch: diverges from `running`, carries the two green commits.
    await execFileAsync('git', ['checkout', '-b', 'pr', running], { cwd: repoRoot });
    const g1 = await commit(repoRoot, 'g1');
    const g2 = await commit(repoRoot, 'g2');
    // Main also diverges from `running` with a bookkeeping push, as the Flywheel does.
    await execFileAsync('git', ['checkout', 'main'], { cwd: repoRoot });
    await commit(repoRoot, 'chore(workspace): bookkeeping'); // first parent of the merge; not green
    await execFileAsync('git', ['merge', '--no-ff', '-m', 'merge pr', g2], { cwd: repoRoot }); // second parent is g2
    await commit(repoRoot, 'chore(workspace): more bookkeeping');
    const tip = await commit(repoRoot, 'tip, not green');

    const readRunningCommit = vi.fn(async () => running);
    const result = await resolveGreenTarget(
      { repoRoot, originMainSha: tip, apiPort: 3011 },
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([g2, g1]) },
    );
    expect(result).toMatchObject({ kind: 'target', sha: g2 });
  });

  it('never picks a green commit older than the running build', async () => {
    const repoRoot = await initRepo();
    const old = await commit(repoRoot, 'old, wrongly recorded green');
    const running = await commit(repoRoot, 'running');
    const g1 = await commit(repoRoot, 'g1');
    const tip = await commit(repoRoot, 'tip, not green');

    const readRunningCommit = vi.fn(async () => running);
    const result = await resolveGreenTarget(
      { repoRoot, originMainSha: tip, apiPort: 3011 },
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([old, g1]) },
    );
    expect(result).toMatchObject({ kind: 'target', sha: g1 });
  });

  it('ignores a green commit that is not on origin/main', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');
    const g1 = await commit(repoRoot, 'g1');
    const tip = await commit(repoRoot, 'tip, not green');
    await execFileAsync('git', ['checkout', '-b', 'stray', running], { cwd: repoRoot });
    const stray = await commit(repoRoot, 'stray, never merged');
    await execFileAsync('git', ['checkout', 'main'], { cwd: repoRoot });

    const readRunningCommit = vi.fn(async () => running);
    const result = await resolveGreenTarget(
      { repoRoot, originMainSha: tip, apiPort: 3011 },
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([stray, g1]) },
    );
    expect(result).toMatchObject({ kind: 'target', sha: g1 });
  });

  it('says nothing is newer when the running build is the tip', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');

    const readRunningCommit = vi.fn(async () => running);
    const result = await resolveGreenTarget(
      { repoRoot, originMainSha: running, apiPort: 3011 },
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([]) },
    );
    expect(result).toMatchObject({ kind: 'unchanged' });
    expect((result as { message: string }).message).toContain('already runs the tip');
  });

  it('says nothing is newer when greenCommits holds only the running build and older commits', async () => {
    const repoRoot = await initRepo();
    const old = await commit(repoRoot, 'old, green');
    const running = await commit(repoRoot, 'running, also green');
    await commit(repoRoot, 'not green');
    const tip = await commit(repoRoot, 'tip, not green');

    const readRunningCommit = vi.fn(async () => running);
    const result = await resolveGreenTarget(
      { repoRoot, originMainSha: tip, apiPort: 3011 },
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([running, old]) },
    );
    expect(result).toMatchObject({ kind: 'unchanged' });
    const message = (result as { message: string }).message;
    expect(message).toContain(running.slice(0, 12));
    expect(message).toContain(tip.slice(0, 12));
  });

  describe('throws, naming the reason, when the answer is unknown', () => {
    const repoRoot = '/repo';
    const originMainSha = 'b'.repeat(40);
    const running = 'a'.repeat(40);

    function baseDeps(): Required<GreenTargetDeps> {
      return {
        runGit: vi.fn(async (args: string[]) => {
          if (args[0] === 'remote') return { stdout: 'https://github.com/eltmon/overdeck.git\n', stderr: '' };
          if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
          throw new Error(`unexpected git ${args.join(' ')}`);
        }),
        readRunningCommit: vi.fn(async () => running),
        fetchDashboard: fetchGreenCommits([]) as GreenTargetDeps['fetchDashboard'],
      } as Required<GreenTargetDeps>;
    }

    it.each([
      ['no running build reported', (deps: Required<GreenTargetDeps>) => {
        deps.readRunningCommit = vi.fn(async () => { throw new Error('connection refused on port 3011'); });
      }, 'did not report its build (connection refused on port 3011)'],
      ['no GitHub origin', (deps: Required<GreenTargetDeps>) => {
        deps.runGit = vi.fn(async () => ({ stdout: 'https://gitlab.com/eltmon/overdeck.git\n', stderr: '' }));
      }, 'has no GitHub origin'],
      ['the dashboard call rejects', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
      }, "could not be asked for main's CI"],
      ['the body is not JSON', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => ({ status: 200, json: async () => { throw new Error('bad json'); } }) as unknown as Response);
      }, "could not be asked for main's CI"],
      ['a non-200 status', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
      }, "could not answer for main's CI"],
      ['an older dashboard without greenCommits', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => new Response(JSON.stringify({ hasCiWorkflow: true }), { status: 200 }));
      }, 'is older than --green'],
      ['no ci.yml workflow', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => new Response(JSON.stringify({ greenCommits: [], hasCiWorkflow: false }), { status: 200 }));
      }, 'no ci.yml workflow'],
      ['CI not read yet', (deps: Required<GreenTargetDeps>) => {
        deps.fetchDashboard = vi.fn(async () => new Response(JSON.stringify({ greenCommits: [], hasCiWorkflow: null }), { status: 200 }));
      }, "has not read main's CI"],
      ['the running build is not on origin/main', (deps: Required<GreenTargetDeps>) => {
        deps.runGit = vi.fn(async (args: string[]) => {
          if (args[0] === 'remote') return { stdout: 'https://github.com/eltmon/overdeck.git\n', stderr: '' };
          if (args[0] === 'merge-base') { const error = Object.assign(new Error('not an ancestor'), { code: 1 }); throw error; }
          throw new Error(`unexpected git ${args.join(' ')}`);
        });
      }, 'is not a commit of origin/main'],
    ])('%s', async (_label, mutate, expectedSubstring) => {
      const deps = baseDeps();
      mutate(deps);
      await expect(resolveGreenTarget({ repoRoot, originMainSha, apiPort: 3011 }, deps)).rejects.toThrow(expectedSubstring);
    });
  });
});

describe('recheckGreenTarget (PAN-7036)', () => {
  it('returns null while the target is green and newer', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');
    const target = await commit(repoRoot, 'target, green');
    await commit(repoRoot, 'tip');

    const readRunningCommit = vi.fn(async () => running);
    const result = await recheckGreenTarget(
      { repoRoot, apiPort: 3011 },
      target,
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([target]) },
    );
    expect(result).toBeNull();
  });

  it('stops when the running build equals the target', async () => {
    const repoRoot = await initRepo();
    const target = await commit(repoRoot, 'target, green');

    const readRunningCommit = vi.fn(async () => target);
    const result = await recheckGreenTarget(
      { repoRoot, apiPort: 3011 },
      target,
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([target]) },
    );
    expect(result).toContain('is not older than');
  });

  it('stops when the running build already contains the target', async () => {
    const repoRoot = await initRepo();
    const target = await commit(repoRoot, 'target, green');
    const running = await commit(repoRoot, 'running, newer than the target');

    const readRunningCommit = vi.fn(async () => running);
    const result = await recheckGreenTarget(
      { repoRoot, apiPort: 3011 },
      target,
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([target]) },
    );
    expect(result).toContain('is not older than');
  });

  it('stops when a CI re-run took the target out of greenCommits', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');
    const target = await commit(repoRoot, 'target, no longer green');
    await commit(repoRoot, 'tip');

    const readRunningCommit = vi.fn(async () => running);
    const result = await recheckGreenTarget(
      { repoRoot, apiPort: 3011 },
      target,
      { runGit: realRunGit, readRunningCommit, fetchDashboard: fetchGreenCommits([]) },
    );
    expect(result).toContain('no longer known to have passed CI');
  });

  it('throws when the CI state is unknown', async () => {
    const repoRoot = await initRepo();
    const running = await commit(repoRoot, 'running');
    const target = await commit(repoRoot, 'target');

    const readRunningCommit = vi.fn(async () => running);
    const fetchDashboard = vi.fn(async () => new Response(JSON.stringify({ greenCommits: [], hasCiWorkflow: null }), { status: 200 }));
    await expect(recheckGreenTarget(
      { repoRoot, apiPort: 3011 },
      target,
      { runGit: realRunGit, readRunningCommit, fetchDashboard },
    )).rejects.toThrow("has not read main's CI");
  });
});

describe('a lost version read (PAN-7173)', () => {
  const repoRoot = '/repo';
  const running = 'a'.repeat(40);
  const green = 'b'.repeat(40);
  const lost = () => new Error('no answer within 8000ms');
  const cause = 'did not report its build (3 tries, the last one: no answer within 8000ms)';

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // Never the real git repository: fake timers and real child processes hang together.
  function lostReadDeps(fetchHealth: (url: string, timeoutMs: number) => Promise<unknown>) {
    return {
      runGit: vi.fn(async (args: string[]) => {
        if (args[0] === 'remote') return { stdout: 'https://github.com/eltmon/overdeck.git\n', stderr: '' };
        if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: `${green}\n`, stderr: '' };
        throw new Error(`unexpected git ${args.join(' ')}`);
      }),
      readRunningCommit: (port: number) => requireRunningBuildCommit(port, { fetchHealth }),
      fetchDashboard: vi.fn(fetchGreenCommits([green])!),
    };
  }

  it('one lost read followed by a good one still picks the green commit', async () => {
    const fetchHealth = vi.fn().mockRejectedValueOnce(lost()).mockResolvedValue({ buildCommit: running });

    const result = resolveGreenTarget({ repoRoot, originMainSha: green, apiPort: 3011 }, lostReadDeps(fetchHealth));
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(result).resolves.toMatchObject({ kind: 'target', sha: green });
    expect(fetchHealth).toHaveBeenCalledTimes(2);
  });

  it('three lost reads give up with the cause', async () => {
    const deps = lostReadDeps(async () => { throw lost(); });

    const settled = expect(resolveGreenTarget({ repoRoot, originMainSha: green, apiPort: 3011 }, deps)).rejects.toThrow(cause);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(deps.fetchDashboard).not.toHaveBeenCalled();
  });

  it('the second check gives up with the cause too', async () => {
    const deps = lostReadDeps(async () => { throw lost(); });

    const settled = expect(recheckGreenTarget({ repoRoot, apiPort: 3011 }, green, deps)).rejects.toThrow(cause);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(deps.fetchDashboard).not.toHaveBeenCalled();
  });
});
