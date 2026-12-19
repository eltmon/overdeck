import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { XBriefDocument } from '../../xbrief/types.js';
import { runPreflightChecks } from '../done-preflight.js';
import { runContractGateCheck } from '../contract-gates.js';
import { resolveTrustedWorkspaceRepoRoots } from '../../git/trusted-git-env.js';
import { runTestRequirementCheck } from '../test-requirement-gate.js';
import { readWorkspacePlan } from '../../xbrief/io.js';

vi.mock('../test-requirement-gate.js', () => ({
  runTestRequirementCheck: vi.fn(),
}));

vi.mock('../contract-gates.js', () => ({
  runContractGateCheck: vi.fn(async () => []),
}));

// PAN-6702: the roots come with their trusted git environment (real resolution: done-git-dir.test.ts).
const TRUSTED_ENV = { GIT_DIR: '/projects/r/.git/worktrees/feature-pan-1501', GIT_WORK_TREE: '/workspace' };
vi.mock('../../git/trusted-git-env.js', () => ({
  resolveTrustedWorkspaceRepoRoots: vi.fn(async () => [{ repoKey: 'r', dir: '/workspace', sourceBranch: 'feature/pan-1501', targetBranch: 'main', isPolyrepo: false, gitEnv: TRUSTED_ENV }]),
}));

vi.mock('../../xbrief/io.js', async () => {
  const actual = await vi.importActual<typeof import('../../xbrief/io.js')>('../../xbrief/io.js');
  return { ...actual, readWorkspacePlan: vi.fn(actual.readWorkspacePlan) };
});

vi.mock('child_process', () => ({
  // `git status` in each root: a clean repository.
  exec: vi.fn((_command: string, _options: unknown, callback: unknown) => {
    (callback as (err: Error | null, out: { stdout: string; stderr: string }) => void)(null, { stdout: '', stderr: '' });
  }),
  execFile: vi.fn((_file: string, _args: string[], _options: unknown, callback: unknown) => {
    const cb = callback as (err: Error | null, stdout: { stdout: string }, stderr: string) => void;
    cb(null, { stdout: '[]' }, '');
    return undefined as unknown as ReturnType<typeof execFile>;
  }),
}));

const CLEAN_PLAN: XBriefDocument = {
  xBRIEFInfo: {
    version: '0.8',
    created: '2026-08-01T00:00:00.000Z',
    author: 'overdeck/test',
    description: 'Preflight-wiring fixture',
  },
  plan: {
    id: 'pan-1501',
    title: 'Preflight-wiring fixture',
    status: 'running',
    uid: 'f679e06f-89e2-46df-b60e-c670668135bf',
    author: 'agent:test',
    sequence: 1,
    created: '2026-08-01T00:00:00.000Z',
    updated: '2026-08-01T00:00:00.000Z',
    items: [],
    edges: [],
  },
};

describe('runPreflightChecks', () => {
  it('forwards testWaived to runTestRequirementCheck (AC1)', async () => {
    vi.mocked(runTestRequirementCheck).mockReturnValue(
      Effect.succeed([]),
    );

    await runPreflightChecks('/workspace', 'PAN-1501', 'waived reason');
    expect(runTestRequirementCheck).toHaveBeenCalledWith('/workspace', 'PAN-1501', 'waived reason', [expect.objectContaining({ dir: '/workspace', gitEnv: TRUSTED_ENV })]);
  });

  it('appends test-requirement failure lines after the AC-status check (AC2)', async () => {
    vi.mocked(runTestRequirementCheck).mockReturnValue(
      Effect.succeed(['  Test gate failure']),
    );

    const failures = await runPreflightChecks('/workspace', 'PAN-1501');
    expect(failures).toContain('  Test gate failure');
  });

  it('calls runContractGateCheck once with the resolved roots and issue id, and returns its lines, when the other checks pass (preflight-wiring.ac1)', async () => {
    vi.mocked(readWorkspacePlan).mockReturnValueOnce(Effect.succeed(CLEAN_PLAN));
    vi.mocked(runTestRequirementCheck).mockReturnValue(Effect.succeed([]));
    const roots = [{ repoKey: 'r', dir: '/workspace', sourceBranch: 'feature/pan-1501', targetBranch: 'main', isPolyrepo: false, gitEnv: TRUSTED_ENV }];
    vi.mocked(resolveTrustedWorkspaceRepoRoots).mockResolvedValue(roots);
    vi.mocked(runContractGateCheck).mockResolvedValue(['  Contract gate failed: x']);

    const failures = await runPreflightChecks('/workspace', 'PAN-1501');

    expect(resolveTrustedWorkspaceRepoRoots).toHaveBeenCalledWith('PAN-1501', '/workspace');
    expect(runContractGateCheck).toHaveBeenCalledTimes(1);
    expect(runContractGateCheck).toHaveBeenCalledWith(roots, 'PAN-1501');
    expect(failures).toEqual(['  Contract gate failed: x']);
  });

  it('never calls runContractGateCheck when the test-requirement check fails (preflight-wiring.ac2)', async () => {
    vi.mocked(readWorkspacePlan).mockReturnValueOnce(Effect.succeed(CLEAN_PLAN));
    vi.mocked(runTestRequirementCheck).mockReturnValue(Effect.succeed(['  Test gate failure']));
    vi.mocked(runContractGateCheck).mockClear();

    const failures = await runPreflightChecks('/workspace', 'PAN-1501');

    expect(failures).toEqual(['  Test gate failure']);
    expect(runContractGateCheck).not.toHaveBeenCalled();
  });
});

describe('open-tasks check follows .tasks/redirect (PAN-2195)', () => {
  const makeTask = (status: string): string =>
    JSON.stringify({ id: 'b1', title: 'pan-9999: x', labels: ['pan-9999'], status }) + '\n';

  it('reads the redirected live ledger, not the stale workspace-local snapshot', async () => {
    vi.mocked(runTestRequirementCheck).mockReturnValue(Effect.succeed([]));
    const base = mkdtempSync(join(tmpdir(), 'preflight-redirect-'));
    try {
      // Live (main) ledger: the task is CLOSED.
      mkdirSync(join(base, '.tasks'), { recursive: true });
      writeFileSync(join(base, '.tasks', 'issues.jsonl'), makeTask('closed'));
      // Workspace two levels deep with a redirect + a STALE local snapshot (task OPEN).
      const ws = join(base, 'workspaces', 'feature-pan-9999');
      mkdirSync(join(ws, '.tasks'), { recursive: true });
      writeFileSync(join(ws, '.tasks', 'redirect'), '../../.tasks');
      writeFileSync(join(ws, '.tasks', 'issues.jsonl'), makeTask('open'));

      const failures = await runPreflightChecks(ws, 'PAN-9999', undefined, [{ repoKey: 'r', dir: ws, sourceBranch: 'feature/pan-9999', targetBranch: 'main', isPolyrepo: false, gitEnv: TRUSTED_ENV }]);
      expect(failures.some((f) => f.includes('Open tasks'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('does not treat a local derived export as an open canonical task', async () => {
    vi.mocked(runTestRequirementCheck).mockReturnValue(Effect.succeed([]));
    const base = mkdtempSync(join(tmpdir(), 'preflight-noredir-'));
    try {
      const ws = join(base, 'workspaces', 'feature-pan-9999');
      mkdirSync(join(ws, '.tasks'), { recursive: true });
      writeFileSync(join(ws, '.tasks', 'issues.jsonl'), makeTask('open'));

      const failures = await runPreflightChecks(ws, 'PAN-9999', undefined, [{ repoKey: 'r', dir: ws, sourceBranch: 'feature/pan-9999', targetBranch: 'main', isPolyrepo: false, gitEnv: TRUSTED_ENV }]);
      expect(failures.some((f) => f.includes('Open tasks'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('filterUncommittedPorcelainLines (MIN-896/MIN-898 generated-harness exclusion)', () => {
  it('excludes generated devcontainer harness artifacts', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    expect(filterUncommittedPorcelainLines('?? .devcontainer/\n?? dev\n')).toEqual([]);
    expect(filterUncommittedPorcelainLines('?? .devcontainer/docker-compose.devcontainer.yml\n?? dev\n')).toEqual([]);
  });

  it('excludes state-plane paths when -uall expands them inside an untracked .pan/ dir', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    expect(filterUncommittedPorcelainLines('?? .pan/review/run-1/context.json\n?? .pan/test/results.json\n')).toEqual([]);
  });

  it('excludes every Overdeck runtime path at the wrapper root, not just the state-plane allowlist (PAN-3245)', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    expect(filterUncommittedPorcelainLines([
      '?? .pan/drafts/MIN-911.md',
      '?? .pan/user-notes.md',
      '?? .overdeck/continue.json',
      '?? .pan/',
    ].join('\n'))).toEqual([]);
  });

  it('does not over-match lookalike runtime prefixes (.pancake, .overdeckish)', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    const out = filterUncommittedPorcelainLines('?? .pancake/file.md\n?? .overdeckish\n');
    expect(out).toEqual(['?? .pancake/file.md', '?? .overdeckish']);
  });

  it('keeps real source dirt visible', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    const out = filterUncommittedPorcelainLines('?? .devcontainer/\n?? dev\n M src/foo.ts\n?? src/new-file.ts\n');
    expect(out).toEqual([' M src/foo.ts', '?? src/new-file.ts']);
  });

  it('does not over-match lookalike paths (devdist, devops/, .devcontainer.bak)', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    const out = filterUncommittedPorcelainLines('?? devdist\n?? devops/\n?? .devcontainer.bak\n');
    expect(out).toEqual(['?? devdist', '?? devops/', '?? .devcontainer.bak']);
  });

  it('keeps a .overdeck/memory line and drops .overdeck/continue.json (PAN-3957 D17)', async () => {
    const { filterUncommittedPorcelainLines } = await import('../done-preflight.js');
    const out = filterUncommittedPorcelainLines([
      '?? .overdeck/memory/be-decisive.md',
      '?? .overdeck/continue.json',
    ].join('\n'));
    expect(out).toEqual(['?? .overdeck/memory/be-decisive.md']);
  });
});
