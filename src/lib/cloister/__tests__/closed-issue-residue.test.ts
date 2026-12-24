import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  listSessionNames: vi.fn(() => Effect.succeed([])),
  getWorkspaceForIssue: vi.fn((): { id: string; name: string } | null => null),
  agentsDir: '',
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

vi.mock('../../tmux.js', () => ({
  listSessionNames: mocks.listSessionNames,
}));

vi.mock('../../paths.js', () => ({
  get AGENTS_DIR() {
    return mocks.agentsDir;
  },
}));

vi.mock('../../workspace-manager/kept-volumes.js', () => ({ listKeptVolumes: async () => [{ volume: 'shop-feature-pan-61_pgdata' }] }));

vi.mock('../../workspaces/resolver.js', () => ({
  getWorkspaceForIssue: mocks.getWorkspaceForIssue,
}));

import {
  collectClosedIssueResidueSnapshot,
  createBranchRefIndex,
  hasClosedIssueResidue,
  issueDockerResidue,
  type ClosedIssueResidueSnapshot,
} from '../closed-issue-residue.js';

function emptySnapshot(): ClosedIssueResidueSnapshot {
  return { docker: { containers: [], networks: [], volumeProjects: [] }, sessionNames: new Set() };
}

function execFileCallback(_file: string, _args: string[], _opts: unknown, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void): void {
  callback(null, { stdout: '', stderr: '' });
}

const neverHasBranch = async () => false;

describe('closed-issue-residue', () => {
  let root: string;
  let projectPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'closed-issue-residue-'));
    projectPath = join(root, 'project');
    mocks.agentsDir = join(root, 'agents');
    mkdirSync(projectPath, { recursive: true });
    mkdirSync(mocks.agentsDir, { recursive: true });
    mocks.listSessionNames.mockReturnValue(Effect.succeed([]));
    mocks.getWorkspaceForIssue.mockReturnValue(null);
    mocks.execFile.mockImplementation(execFileCallback);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports no residue for an issue with nothing in Docker, sessions, disk, branches or agent state', async () => {
    await expect(hasClosedIssueResidue(emptySnapshot(), neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(false);
  });

  it('does not match pan-601 residue for pan-60', async () => {
    const snapshot: ClosedIssueResidueSnapshot = {
      docker: {
        containers: [{ name: 'overdeck-feature-pan-601-dashboard-1', composeProject: 'overdeck-feature-pan-601' }],
        networks: [{ name: 'feature-pan-601_devnet', composeProject: '' }],
        volumeProjects: ['feature-pan-601'],
      },
      sessionNames: new Set(['agent-pan-601']),
    };
    expect(issueDockerResidue(snapshot, 'PAN-60')).toEqual({ stack: false, volumes: false });
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(false);
  });

  it('treats an unreadable Docker as no residue when nothing else is left (PAN-6066 D12)', async () => {
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
      if (args[0] === 'volume') {
        callback(new Error('docker daemon unreachable'), { stdout: '', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    const snapshot = await collectClosedIssueResidueSnapshot([]);
    expect(snapshot.docker).toBeNull();
    expect(issueDockerResidue(snapshot, 'PAN-60')).toBeNull();
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(false);
  });

  it('a volume that has its date, or that another stack may use, is no residue (PAN-7308)', async () => {
    const volumes = [
      'shop-feature-pan-60_pgdata\tshop-feature-pan-60\tpgdata', 'shop-feature-pan-61_pgdata\tshop-feature-pan-61\tpgdata', 'team-data\tshop-feature-pan-62\tdata',
    ].join('\n');
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void) =>
      callback(null, { stdout: args[0] === 'volume' ? volumes : '', stderr: '' }));
    const snapshot = await collectClosedIssueResidueSnapshot([]);
    expect(['PAN-60', 'PAN-61', 'PAN-62'].map((issue) => issueDockerResidue(snapshot, issue)?.volumes)).toEqual([true, false, false]);
  });

  it('finds residue from a compose-labeled container', async () => {
    const snapshot: ClosedIssueResidueSnapshot = {
      ...emptySnapshot(),
      docker: {
        containers: [{ name: 'abc123', composeProject: 'feature-pan-60' }],
        networks: [],
        volumeProjects: [],
      },
    };
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a devnet network', async () => {
    const snapshot: ClosedIssueResidueSnapshot = {
      ...emptySnapshot(),
      docker: {
        containers: [],
        networks: [{ name: 'feature-pan-60_devnet', composeProject: '' }],
        volumeProjects: [],
      },
    };
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a labeled volume', async () => {
    const snapshot: ClosedIssueResidueSnapshot = {
      ...emptySnapshot(),
      docker: { containers: [], networks: [], volumeProjects: ['feature-pan-60'] },
    };
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a live session', async () => {
    const snapshot: ClosedIssueResidueSnapshot = { ...emptySnapshot(), sessionNames: new Set(['review-pan-60-1']) };
    await expect(hasClosedIssueResidue(snapshot, neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a workspace dir', async () => {
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-60'), { recursive: true });
    await expect(hasClosedIssueResidue(emptySnapshot(), neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a live registry row', async () => {
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'w1', name: 'feature-pan-60' });
    await expect(hasClosedIssueResidue(emptySnapshot(), neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a worker branch', async () => {
    const hasBranch = async (_path: string, issueId: string) => issueId === 'PAN-60';
    await expect(hasClosedIssueResidue(emptySnapshot(), hasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from an origin/ tracking ref', async () => {
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
      if (args[0] === 'for-each-ref') {
        callback(null, { stdout: 'refs/remotes/origin/feature/pan-60\n', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });
    const hasBranch = createBranchRefIndex();
    await expect(hasClosedIssueResidue(emptySnapshot(), hasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a pending.lock', async () => {
    const agentDir = join(mocks.agentsDir, 'agent-pan-60');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'pending.lock'), '');
    await expect(hasClosedIssueResidue(emptySnapshot(), neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('finds residue from a codex-home child', async () => {
    const agentDir = join(mocks.agentsDir, 'agent-pan-60');
    const codexHome = join(agentDir, 'codex-home-1');
    mkdirSync(join(codexHome, 'sessions'), { recursive: true });
    mkdirSync(join(codexHome, 'cache'), { recursive: true });
    await expect(hasClosedIssueResidue(emptySnapshot(), neverHasBranch, projectPath, 'PAN-60')).resolves.toBe(true);
  });

  it('runs git for-each-ref once per project path across many issues', async () => {
    const forEachRefCalls = vi.fn();
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
      if (args[0] === 'for-each-ref') forEachRefCalls();
      callback(null, { stdout: '', stderr: '' });
    });
    const hasBranch = createBranchRefIndex();
    for (let i = 0; i < 20; i += 1) {
      await hasBranch(projectPath, `PAN-${60 + i}`);
    }
    expect(forEachRefCalls).toHaveBeenCalledTimes(1);
  });
});
