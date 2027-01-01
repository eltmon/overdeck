import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agent-state-read.js';
import { InvalidEffortError } from '../../resolve-effort.js';
import { isChromeHelper } from '../chrome-marker.js';
import { chromeHelperRules } from '../chrome.js';
import { workerDir, workerFactsPath } from '../ids.js';
import { reportFooter, startWorker, type SpawnRunForWorker, type StartWorkerDeps } from '../start.js';

let home: string;
let workspace: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'worker-start-'));
  process.env.OVERDECK_HOME = home;
  workspace = join(home, 'project', 'workspaces', 'feature-pan-9');
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function deps(spawnRun: SpawnRunForWorker, extra: Partial<StartWorkerDeps> = {}): StartWorkerDeps {
  return {
    spawnRun,
    resolveWorkspace: () => workspace,
    createItemWorktree: vi.fn(async (ws: string, item: string) => {
      const path = join(ws, '.swarm', item);
      mkdirSync(path, { recursive: true });
      return path;
    }),
    worktreeBranch: async () => 'feature/pan-9-worker-1',
    findPrimaryCheckout: async () => null,
    now: () => new Date('2026-09-23T12:00:00.000Z'),
    ...extra,
  };
}

const okSpawn = (): ReturnType<typeof vi.fn<SpawnRunForWorker>> =>
  vi.fn<SpawnRunForWorker>(async (_issue, _role, options) => {
    // Every assertion about worker.json ordering reads the disk at this moment.
    expect(existsSync(workerFactsPath(options.agentId))).toBe(false);
    writeFileSync(join(workerDir(options.agentId), 'state.json'), '{}');
    return {} as AgentState;
  });

describe('one repository of several, and the work of a bot (PAN-8191)', () => {
  const work = { id: 'mbw_1', task: 'server' };
  const repos = () => ({ repoRoots: async () => [{ repoKey: 'api', dir: join(workspace, 'api') }, { repoKey: 'web', dir: join(workspace, 'web') }], hideWorktrees: vi.fn(async () => undefined) });
  const factsOf = (id: string) => JSON.parse(readFileSync(workerFactsPath(id), 'utf8'));

  it('works in a worktree of that repository, which its own git does not see', async () => {
    const extra = repos();
    const started = await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: 'agent-pan-9', repo: 'api', work }, deps(okSpawn(), extra));
    expect(started.cwd).toBe(join(workspace, 'api', '.swarm', 'worker-1'));
    expect(extra.hideWorktrees).toHaveBeenCalledExactlyOnceWith(join(workspace, 'api'));
    expect(factsOf(started.id)).toMatchObject({ work, cwd: started.cwd });
  });

  it('reads in the folder of that repository when it may not write', async () => {
    const extra = repos();
    const started = await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: 'agent-pan-9', repo: 'web', readOnly: true }, deps(okSpawn(), extra));
    expect(started).toMatchObject({ cwd: join(workspace, 'web'), branch: null });
    expect(extra.hideWorktrees).not.toHaveBeenCalled();
    expect(factsOf(started.id)).not.toHaveProperty('work');
  });

  it('starts nothing for a repository that is not there, or with a directory beside it', async () => {
    const spawnRun = okSpawn();
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null, repo: 'infra' }, deps(spawnRun, repos()))).rejects.toThrow('it has api, web');
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null, repo: 'api', cwd: 'api' }, deps(spawnRun, repos()))).rejects.toThrow('not both');
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('gives the worker of a worker the same work', async () => {
    const parent = await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: 'agent-pan-9', work }, deps(okSpawn()));
    const child = await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: parent.id, readOnly: true }, deps(okSpawn()));
    expect(factsOf(child.id)).toMatchObject({ parentId: parent.id, work });
  });
});

describe('startWorker (PAN-3920 W13)', () => {
  it('runs a read-only worker in the workspace behind the read-only guard', async () => {
    const spawnRun = okSpawn();
    const started = await startWorker(
      { issueId: 'pan-9', prompt: 'Review the diff.', parentId: 'agent-pan-9-review', readOnly: true },
      deps(spawnRun),
    );

    expect(started).toEqual({ id: 'agent-pan-9-worker-1', cwd: workspace, branch: null, paneReady: true });
    const [issueId, role, options] = spawnRun.mock.calls[0]!;
    expect(issueId).toBe('PAN-9');
    expect(role).toBe('worker');
    expect(options).toMatchObject({
      workspace,
      agentId: 'agent-pan-9-worker-1',
      parentId: 'agent-pan-9-review',
      gitGuardMode: 'read-only',
      startedBy: 'pan-worker',
      registerConversation: false,
      extraEnvExports: ['export OVERDECK_WORKER_PARENT="agent-pan-9-review"'],
    });
  });

  it('reserves the budget before the worktree, and a refusal leaves nothing behind (PAN-7866)', async () => {
    const spawnRun = okSpawn();
    const reserveBudget = vi.fn(async () => { throw new Error('its run budget is $1.00 short'); });
    const d = deps(spawnRun, { reserveBudget, releaseBudget: vi.fn(async () => undefined) });
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'Fix it.', parentId: null, model: 'opus' }, d)).rejects.toThrow('$1.00 short');
    expect(reserveBudget).toHaveBeenCalledWith({ id: 'agent-pan-9-worker-1', issueId: 'PAN-9', model: 'opus' });
    expect(d.createItemWorktree).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
    expect(existsSync(workerDir('agent-pan-9-worker-1'))).toBe(false);
  });

  it('releases the reservation of a worker whose spawn failed (PAN-7866)', async () => {
    const releaseBudget = vi.fn(async () => undefined);
    const spawnRun = vi.fn<SpawnRunForWorker>(async () => { throw new Error('no binary'); });
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null }, deps(spawnRun, { reserveBudget: async () => undefined, releaseBudget }))).rejects.toThrow('no binary');
    expect(releaseBudget).toHaveBeenCalledWith('agent-pan-9-worker-1');
  });

  it('creates .swarm/worker-<n> by default and records its branch', async () => {
    const spawnRun = okSpawn();
    const d = deps(spawnRun);
    const started = await startWorker({ issueId: 'PAN-9', prompt: 'Fix it.', parentId: 'conv-7', name: 'fixer' }, d);

    expect(d.createItemWorktree).toHaveBeenCalledWith(workspace, 'worker-1');
    expect(started.cwd).toBe(join(workspace, '.swarm', 'worker-1'));
    expect(started.branch).toBe('feature/pan-9-worker-1');
    expect(spawnRun.mock.calls[0]![2]).toMatchObject({ gitGuardMode: 'default', workspace: started.cwd });
    expect(JSON.parse(readFileSync(workerFactsPath(started.id), 'utf8'))).toEqual({
      id: 'agent-pan-9-worker-1',
      issueId: 'PAN-9',
      parentId: 'conv-7',
      readOnly: false,
      cwd: started.cwd,
      branch: 'feature/pan-9-worker-1',
      name: 'fixer',
      startedAt: '2026-09-23T12:00:00.000Z',
    });
  });

  it('ends the prompt with the report footer', async () => {
    const spawnRun = okSpawn();
    await startWorker({ issueId: 'PAN-9', prompt: 'Do X.', parentId: null }, deps(spawnRun));
    const prompt = spawnRun.mock.calls[0]![2].prompt;
    expect(prompt.startsWith('Do X.')).toBe(true);
    expect(prompt.endsWith(reportFooter('agent-pan-9-worker-1'))).toBe(true);
    expect(prompt).toContain('pan worker report agent-pan-9-worker-1 --file');
    expect(spawnRun.mock.calls[0]![2]).not.toHaveProperty('parentId');
  });

  it('refuses a --cwd outside the issue workspace', async () => {
    const spawnRun = okSpawn();
    await expect(
      startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null, cwd: home }, deps(spawnRun)),
    ).rejects.toThrow('outside');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(existsSync(workerDir('agent-pan-9-worker-1'))).toBe(false);
  });

  it('refuses a --cwd symlink inside the workspace that points outside it', async () => {
    const outside = join(home, 'elsewhere');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(workspace, 'escape'));
    const spawnRun = okSpawn();
    await expect(
      startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null, cwd: join(workspace, 'escape') }, deps(spawnRun)),
    ).rejects.toThrow('outside');
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('accepts a --cwd inside the workspace and skips the worktree', async () => {
    const inside = join(workspace, 'packages', 'core');
    mkdirSync(inside, { recursive: true });
    const spawnRun = okSpawn();
    const d = deps(spawnRun);
    const started = await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null, cwd: inside }, d);
    expect(started.cwd).toBe(realpathSync(inside));
    expect(d.createItemWorktree).not.toHaveBeenCalled();
  });

  it('refuses a read-write --cwd that resolves to a primary checkout (PAN-4338)', async () => {
    const inside = join(workspace, 'packages', 'core');
    mkdirSync(inside, { recursive: true });
    const spawnRun = okSpawn();
    const allocateWorkerId = vi.fn(async () => 'agent-pan-9-worker-1');
    const findPrimaryCheckout = vi.fn(async () => ({ projectKey: 'demo', repoName: 'docs', root: inside }));
    await expect(
      startWorker(
        { issueId: 'PAN-9', prompt: 'x', parentId: null, cwd: inside },
        deps(spawnRun, { findPrimaryCheckout, allocateWorkerId }),
      ),
    ).rejects.toThrow(/is the primary checkout of demo\/docs; use a worktree/);
    expect(allocateWorkerId).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('accepts the same primary-checkout --cwd for a read-only worker (PAN-4338)', async () => {
    const inside = join(workspace, 'packages', 'core');
    mkdirSync(inside, { recursive: true });
    const spawnRun = okSpawn();
    const findPrimaryCheckout = vi.fn(async () => ({ projectKey: 'demo', repoName: 'docs', root: inside }));
    const started = await startWorker(
      { issueId: 'PAN-9', prompt: 'x', parentId: null, cwd: inside, readOnly: true },
      deps(spawnRun, { findPrimaryCheckout }),
    );
    expect(started.cwd).toBe(realpathSync(inside));
    expect(spawnRun).toHaveBeenCalledTimes(1);
  });

  it('refuses when the issue has no workspace', async () => {
    rmSync(workspace, { recursive: true, force: true });
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null }, deps(okSpawn()))).rejects.toThrow(
      'Run pan start PAN-9 first',
    );
  });

  it('removes the claimed directory when spawnRun fails before state.json exists', async () => {
    const spawnRun = vi.fn<SpawnRunForWorker>(async () => {
      throw new Error('harness missing');
    });
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null }, deps(spawnRun))).rejects.toMatchObject({
      message: 'harness missing',
      workerId: 'agent-pan-9-worker-1',
    });
    expect(existsSync(workerDir('agent-pan-9-worker-1'))).toBe(false);
  });

  it('keeps the directory and writes worker.json when spawnRun fails after state.json', async () => {
    const spawnRun = vi.fn<SpawnRunForWorker>(async (_issue, _role, options) => {
      writeFileSync(join(workerDir(options.agentId), 'state.json'), '{}');
      throw new Error('kickoff failed');
    });
    await expect(startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: 'conv-7' }, deps(spawnRun))).rejects.toThrow(
      'kickoff failed',
    );
    expect(existsSync(join(workerDir('agent-pan-9-worker-1'), 'state.json'))).toBe(true);
    expect(JSON.parse(readFileSync(workerFactsPath('agent-pan-9-worker-1'), 'utf8'))).toMatchObject({ parentId: 'conv-7' });
  });

  it('rejects a parent id with shell characters', async () => {
    await expect(
      startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: 'conv-$(rm -rf ~)' }, deps(okSpawn())),
    ).rejects.toThrow('Invalid parent id');
  });

  // PAN-4256: startWorker must resolve roles.worker.effort instead of
  // launching unconditionally at the role file's hardcoded high.
  it('resolves roles.worker.effort when no explicit effort is given', async () => {
    const spawnRun = okSpawn();
    await startWorker(
      { issueId: 'PAN-9', prompt: 'x', parentId: null },
      deps(spawnRun, { effortConfig: { roles: { worker: { effort: 'medium' } }, tieredExecution: { tiers: {} } } }),
    );

    expect(spawnRun.mock.calls[0]![2]).toMatchObject({ effort: 'medium', effortSource: 'role' });
  });

  it('passes an explicit effort through as the highest-precedence source', async () => {
    const spawnRun = okSpawn();
    await startWorker(
      { issueId: 'PAN-9', prompt: 'x', parentId: null, effort: 'low' },
      deps(spawnRun, { effortConfig: { roles: { worker: { effort: 'medium' } }, tieredExecution: { tiers: {} } } }),
    );

    expect(spawnRun.mock.calls[0]![2]).toMatchObject({ effort: 'low', effortSource: 'explicit' });
  });

  it('rejects an invalid explicit effort before allocating a worker id', async () => {
    const spawnRun = okSpawn();
    const allocateWorkerId = vi.fn(async () => 'agent-pan-9-worker-1');

    await expect(
      startWorker(
        { issueId: 'PAN-9', prompt: 'x', parentId: null, effort: 'ultra' },
        deps(spawnRun, { allocateWorkerId }),
      ),
    ).rejects.toBeInstanceOf(InvalidEffortError);

    expect(allocateWorkerId).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  // PAN-6595: a named harness must be able to run the model, checked before anything is created.
  describe('model resolution for a named harness', () => {
    it('refuses before allocating an id, creating a worktree or spawning when the resolver throws', async () => {
      const spawnRun = okSpawn();
      const allocateWorkerId = vi.fn(async () => 'agent-pan-9-worker-1');
      const createItemWorktree = vi.fn(async () => workspace);
      const resolveWorkerModel = vi.fn(async () => {
        throw new Error('--harness codex needs --model: roles.worker.model claude-opus-5-5 is an Anthropic model that Codex cannot run.');
      });

      await expect(
        startWorker(
          { issueId: 'PAN-9', prompt: 'x', parentId: null, harness: 'codex' },
          deps(spawnRun, { allocateWorkerId, createItemWorktree, resolveWorkerModel }),
        ),
      ).rejects.toThrow('--harness codex needs --model: roles.worker.model claude-opus-5-5 is an Anthropic model that Codex cannot run.');

      expect(allocateWorkerId).not.toHaveBeenCalled();
      expect(createItemWorktree).not.toHaveBeenCalled();
      expect(spawnRun).not.toHaveBeenCalled();
    });

    it('passes the resolved model and the named harness to spawnRun', async () => {
      const spawnRun = okSpawn();
      const resolveWorkerModel = vi.fn(async () => 'gpt-6-sol');

      await startWorker(
        { issueId: 'PAN-9', prompt: 'x', parentId: null, harness: 'codex' },
        deps(spawnRun, { resolveWorkerModel }),
      );

      expect(resolveWorkerModel).toHaveBeenCalledWith({ issueId: 'PAN-9', harness: 'codex', model: undefined });
      expect(spawnRun.mock.calls[0]![2]).toMatchObject({ model: 'gpt-6-sol', harness: 'codex' });
    });

    it('never calls the resolver and passes model: undefined when no harness is named', async () => {
      const spawnRun = okSpawn();
      const resolveWorkerModel = vi.fn(async () => 'gpt-6-sol');

      await startWorker({ issueId: 'PAN-9', prompt: 'x', parentId: null }, deps(spawnRun, { resolveWorkerModel }));

      expect(resolveWorkerModel).not.toHaveBeenCalled();
      expect(spawnRun.mock.calls[0]![2]).toMatchObject({ model: undefined });
    });
  });
});

describe('startWorker with chrome: true (PAN-7838)', () => {
  const chrome = {
    resolveModel: async () => 'model-of-the-role',
    signIn: async () => ({ provider: 'anthropic', authMode: 'subscription' }),
    isolationActive: () => false,
  };
  const options = { issueId: 'PAN-9', prompt: 'Read the app id on https://example.com/apps.', parentId: 'agent-pan-9', chrome: true };

  it('marks the worker before the launch and runs it read-only on Claude Code, without a worktree', async () => {
    const marked: boolean[] = [];
    const ok = okSpawn();
    const spawnRun = vi.fn<SpawnRunForWorker>(async (...args) => { marked.push(isChromeHelper(args[2].agentId)); return ok(...args); });
    const d = deps(spawnRun, { chrome });
    const started = await startWorker(options, d);

    expect(marked).toEqual([true]);
    expect(started).toMatchObject({ cwd: workspace, branch: null });
    expect(d.createItemWorktree).not.toHaveBeenCalled();
    const spawned = spawnRun.mock.calls[0]![2];
    expect(spawned).toMatchObject({ harness: 'claude-code', model: 'model-of-the-role', gitGuardMode: 'read-only' });
    expect(spawned.prompt.startsWith(`${options.prompt}\n\n`)).toBe(true);
    expect(spawned.prompt.endsWith(`\n\n${chromeHelperRules()}\n\n${reportFooter(started.id)}`)).toBe(true);
  });

  it('refuses before it takes an id', async () => {
    const spawnRun = okSpawn();
    const allocateWorkerId = vi.fn(async () => 'agent-pan-9-worker-1');
    await expect(startWorker(options, deps(spawnRun, { allocateWorkerId, chrome: { ...chrome, isolationActive: () => true } }))).rejects.toThrow("browser 'overdeck'");
    await expect(startWorker({ ...options, harness: 'codex' }, deps(spawnRun, { allocateWorkerId, chrome }))).rejects.toThrow('not on codex');
    expect(allocateWorkerId).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('removes the folder with its marker when the launch fails', async () => {
    const spawnRun = vi.fn<SpawnRunForWorker>(async () => { throw new Error('harness missing'); });
    await expect(startWorker(options, deps(spawnRun, { chrome }))).rejects.toThrow('harness missing');
    expect(existsSync(workerDir('agent-pan-9-worker-1'))).toBe(false);
  });

  it('marks no other worker and gives it no Chrome rules', async () => {
    const spawnRun = okSpawn();
    const started = await startWorker({ ...options, chrome: undefined }, deps(spawnRun));
    expect(isChromeHelper(started.id)).toBe(false);
    expect(spawnRun.mock.calls[0]![2].prompt).not.toContain('Chrome');
  });
});
