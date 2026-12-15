import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agent-state-read.js';
import { InvalidEffortError } from '../../resolve-effort.js';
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
