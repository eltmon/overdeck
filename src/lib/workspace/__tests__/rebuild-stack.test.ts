import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';

import { appendPipelineEntry } from '../../cloister/pipeline-journal.js';
import { composeProjectNameForWorkspace, rebuildWorkspaceStack } from '../rebuild-stack.js';

const mocks = vi.hoisted(() => ({
  isIssueClosed: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  getProjectSync: vi.fn(),
  getPrFacts: vi.fn(),
  ensureDevcontainer: vi.fn(),
  collectDockerContainerLifecycleSnapshot: vi.fn(() => []),
  recordDockerContainerLifecycleSnapshot: vi.fn(),
  reconcileTraefikNetworks: vi.fn(() => Promise.resolve()),
}));

// PAN-4961: admission reads real statfs and the estimator runs git/docker.
vi.mock('../../disk-floor.js', () => ({
  reserveDiskFloor: vi.fn(async () => ({ ok: true, reservation: { release: async () => {} } })),
}));

vi.mock('../disk-cost.js', () => ({
  estimateWorkspaceDiskCost: vi.fn(async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' })),
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));

vi.mock('../../cloister/issue-closed.js', () => ({
  isIssueClosed: mocks.isIssueClosed,
}));

// PAN-3917: "did this issue's PR merge?" is the forge's answer.
vi.mock('../../cloister/pr-facts.js', () => ({
  getPrFacts: mocks.getPrFacts,
}));

vi.mock('../../overdeck/issue-projects.js', () => ({
  getIssueWorkspacePath: () => tmpRoot && join(tmpRoot, 'workspaces', 'feature-min-831'),
}));

vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  getProjectSync: mocks.getProjectSync,
}));

vi.mock('../../docker-stats.js', () => ({
  recordDockerContainerLifecycleSnapshot: mocks.recordDockerContainerLifecycleSnapshot,
}));

vi.mock('./stack-health.js', () => ({
  collectDockerContainerLifecycleSnapshot: mocks.collectDockerContainerLifecycleSnapshot,
}));

vi.mock('./traefik-connect.js', () => ({
  reconcileTraefikNetworks: mocks.reconcileTraefikNetworks,
}));

vi.mock('./ensure-devcontainer.js', () => ({
  ensureDevcontainer: mocks.ensureDevcontainer,
}));

let tmpRoot: string | null = null;

function makeWorkspace(devScript: string | null): string {
  tmpRoot = mkdtempSync(join(tmpdir(), 'pan-rebuild-stack-'));
  const workspacePath = join(tmpRoot, 'workspaces', 'feature-min-831');
  const devcontainerPath = join(workspacePath, '.devcontainer');
  mkdirSync(devcontainerPath, { recursive: true });
  if (devScript !== null) {
    writeFileSync(join(devcontainerPath, 'dev'), devScript);
  }
  return workspacePath;
}

afterEach(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = null;
});

describe('composeProjectNameForWorkspace', () => {
  it('uses a project-specific compose prefix declared by the workspace dev script', () => {
    const workspacePath = makeWorkspace('FEATURE_FOLDER="feature-min-831"\nexport COMPOSE_PROJECT_NAME="myn-${FEATURE_FOLDER}"\n');

    expect(composeProjectNameForWorkspace(workspacePath, 'MIN-831')).toBe('myn-feature-min-831');
  });

  it('falls back to the legacy overdeck compose prefix when no dev script declares one', () => {
    const workspacePath = makeWorkspace(null);

    expect(composeProjectNameForWorkspace(workspacePath, 'PAN-1140')).toBe('overdeck-feature-pan-1140');
  });

  it('refuses a compose project name that does not target the workspace feature folder', () => {
    const workspacePath = makeWorkspace('export COMPOSE_PROJECT_NAME="victim-project"\n');

    expect(() => composeProjectNameForWorkspace(workspacePath, 'MIN-831')).toThrow(
      'declares COMPOSE_PROJECT_NAME=victim-project, expected a name ending in feature-min-831',
    );
  });
});

describe('rebuildWorkspaceStack terminal-state guard (PAN-2510)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPrFacts.mockResolvedValue({ merged: false });
  });

  function setupProject(workspacePath: string) {
    const projectPath = workspacePath.replace(/\/workspaces\/feature-[^/]+$/, '');
    mocks.resolveProjectFromIssueSync.mockReturnValue({
      projectKey: 'myn',
      projectPath,
    });
    mocks.getProjectSync.mockReturnValue({
      name: 'myn',
      path: projectPath,
      workspace: {
        workspaces_dir: 'workspaces',
        docker: {
          compose_template: 'infra/.devcontainer-template/docker-compose.devcontainer.yml',
        },
      },
    });
  }

  it('returns terminal error and skips rebuild when the issue is closed', async () => {
    const workspacePath = makeWorkspace(null);
    setupProject(workspacePath);
    mocks.isIssueClosed.mockResolvedValue(true);

    const result = await Effect.runPromise(rebuildWorkspaceStack('MIN-831'));

    expect(result.success).toBe(false);
    expect(result.error).toContain('terminal');
    expect(mocks.ensureDevcontainer).not.toHaveBeenCalled();
  });

  it('blocks an open issue whose PR the forge reports merged', async () => {
    const workspacePath = makeWorkspace(null);
    setupProject(workspacePath);
    mocks.isIssueClosed.mockResolvedValue(false);
    mocks.getPrFacts.mockResolvedValue({ merged: true });

    const result = await Effect.runPromise(rebuildWorkspaceStack('MIN-831'));

    expect(result.success).toBe(false);
    expect(result.error).toContain('terminal');
    expect(mocks.ensureDevcontainer).not.toHaveBeenCalled();
  });

  describe('a ticket in several parts (PAN-8466)', () => {
    const rebuild = async (recordedPr: number, mergedPr: number, closed = false) => {
      const workspacePath = makeWorkspace(null);
      setupProject(workspacePath);
      mkdirSync(join(workspacePath, '.overdeck'));
      appendPipelineEntry(workspacePath, {
        type: 'part.next-requested', issueId: 'MIN-831',
        data: { part: 2, mergedPart: 1, mergedPr: recordedPr, mergedPrUrl: `https://github.com/o/r/pull/${recordedPr}`, closedItems: [] },
      });
      mocks.isIssueClosed.mockResolvedValue(closed);
      mocks.getPrFacts.mockResolvedValue({ merged: true, number: mergedPr });
      return Effect.runPromise(rebuildWorkspaceStack('MIN-831'));
    };

    it('rebuilds the stack for the part after the merged pull request', async () => {
      expect((await rebuild(8420, 8420)).error).not.toContain('terminal');
    });

    it('refuses after the merge of another pull request, and for a closed ticket', async () => {
      expect((await rebuild(8420, 8431)).error).toContain('terminal');
      rmSync(tmpRoot!, { recursive: true, force: true });
      expect((await rebuild(8420, 8420, true)).error).toContain('terminal');
    });
  });

  it('proceeds past the guard when neither the issue nor its PR is terminal', async () => {
    const workspacePath = makeWorkspace(null);
    setupProject(workspacePath);
    mocks.isIssueClosed.mockResolvedValue(false);
    mocks.ensureDevcontainer.mockReturnValue({
      step: { success: true },
    });

    const result = await Effect.runPromise(rebuildWorkspaceStack('MIN-831'));

    expect(result.error).not.toContain('terminal');
  });

  it('evaluates the guard asynchronously inside Effect.gen', async () => {
    const workspacePath = makeWorkspace(null);
    setupProject(workspacePath);
    mocks.isIssueClosed.mockResolvedValue(true);

    await expect(Effect.runPromise(rebuildWorkspaceStack('MIN-831'))).resolves.not.toThrow();
  });
});
