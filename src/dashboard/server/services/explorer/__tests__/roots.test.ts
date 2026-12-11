import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanRpcError } from '@overdeck/contracts';
import type { WorkspaceRow } from '../../../../../lib/workspaces/types.js';

const mocks = vi.hoisted(() => ({
  listProjectsAsync: vi.fn(),
  resolveProjectFromIssue: vi.fn(),
  getWorkspaceById: vi.fn(),
  resolveKnowledgeBundleRoot: vi.fn(),
  homedir: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  // Modules read homedir() at load time; the knowledge cases override it per test.
  mocks.homedir.mockImplementation(actual.homedir);
  return { ...actual, homedir: mocks.homedir };
});
vi.mock('../../../../../lib/memory/injection.js', () => ({
  resolveKnowledgeBundleRoot: mocks.resolveKnowledgeBundleRoot,
}));

vi.mock('../../../../../lib/projects.js', () => ({
  listProjectsAsync: mocks.listProjectsAsync,
  resolveProjectFromIssue: mocks.resolveProjectFromIssue,
}));
vi.mock('../../../../../lib/workspaces/resolver.js', () => ({
  getWorkspaceById: mocks.getWorkspaceById,
}));

const { resolveExplorerRoot, resolveProjectBundle } = await import('../roots.js');

let base: string;
let projectPath: string;
let outsidePath: string;
/** Stands in for the operator's home directory: an ancestor of every knowledge fixture. */
let homePath: string;
let bundlePath: string;
let noLogBundlePath: string;
let bundleLink: string;

function row(overrides: Partial<WorkspaceRow>): WorkspaceRow {
  return {
    id: 'w1',
    projectId: 'p',
    kind: 'scratch',
    name: 'edit-1',
    path: join(projectPath, 'workspaces', 'edit-1'),
    branchName: 'scratch/edit-1',
    parentBranch: null,
    parentBranchGuessed: false,
    isGitRepository: true,
    issueId: null,
    layoutConfig: null,
    runCommand: null,
    isFavorite: false,
    isArchived: false,
    title: null,
    createdAt: 0,
    lastAccessedAt: 0,
    ...overrides,
  };
}

async function codeOf(rootId: string): Promise<string | undefined> {
  try {
    await resolveExplorerRoot(rootId);
  } catch (error) {
    expect(error).toBeInstanceOf(PanRpcError);
    return (error as PanRpcError).code;
  }
  return 'resolved';
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'explorer-roots-')));
  projectPath = join(base, 'proj');
  outsidePath = join(base, 'elsewhere');
  await mkdir(join(projectPath, 'workspaces', 'feature-pan-1'), { recursive: true });
  await mkdir(join(projectPath, 'workspaces', 'edit-1'), { recursive: true });
  await mkdir(outsidePath, { recursive: true });
  homePath = join(base, 'home');
  bundlePath = join(homePath, 'proj-knowledge');
  noLogBundlePath = join(homePath, 'no-log-knowledge');
  bundleLink = join(homePath, 'bundle-link');
  await mkdir(bundlePath, { recursive: true });
  await mkdir(noLogBundlePath, { recursive: true });
  await writeFile(join(bundlePath, 'index.md'), '# Index\n');
  await writeFile(join(bundlePath, 'log.md'), '# Log\n');
  await writeFile(join(noLogBundlePath, 'index.md'), '# Index\n');
  await symlink(bundlePath, bundleLink);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.listProjectsAsync.mockResolvedValue([
    { key: 'p', config: { name: 'P', path: projectPath, workspace: { default_branch: 'trunk' } } },
  ]);
  mocks.resolveProjectFromIssue.mockImplementation((id: string) =>
    Effect.succeed(/^pan-\d+$/i.test(id) ? { projectKey: 'p', projectName: 'P', projectPath } : null),
  );
  mocks.getWorkspaceById.mockReturnValue(row({}));
  mocks.homedir.mockReturnValue(homePath);
  mocks.resolveKnowledgeBundleRoot.mockResolvedValue(bundlePath);
});

describe('resolveExplorerRoot', () => {
  it('resolves a project root read-only with its default branch', async () => {
    await expect(resolveExplorerRoot('project:p')).resolves.toEqual({
      kind: 'project',
      id: 'project:p',
      absPath: projectPath,
      writable: false,
      projectKey: 'p',
      defaultBranch: 'trunk',
    });
  });

  it.each(['project:missing', 'nope', 'issue:', 'foo:bar'])('rejects %j with ROOT_NOT_FOUND', async (rootId) => {
    expect(await codeOf(rootId)).toBe('ROOT_NOT_FOUND');
  });

  it('resolves an issue root to its feature workspace', async () => {
    const r = await resolveExplorerRoot('issue:pan-1');
    expect(r).toMatchObject({
      kind: 'issue',
      id: 'issue:PAN-1',
      issueId: 'PAN-1',
      writable: true,
      projectKey: 'p',
      defaultBranch: 'trunk',
    });
    expect(r.absPath).toBe(await realpath(join(projectPath, 'workspaces', 'feature-pan-1')));
  });

  it('rejects an issue whose workspace directory is missing', async () => {
    expect(await codeOf('issue:pan-2')).toBe('ROOT_NOT_FOUND');
  });

  it('resolves a scratch workspace root under workspaces/', async () => {
    mocks.getWorkspaceById.mockReturnValue(row({ parentBranch: 'develop' }));
    await expect(resolveExplorerRoot('workspace:w1')).resolves.toEqual({
      kind: 'workspace',
      id: 'workspace:w1',
      absPath: join(projectPath, 'workspaces', 'edit-1'),
      writable: true,
      projectKey: 'p',
      workspaceId: 'w1',
      defaultBranch: 'develop',
    });
  });

  it.each<[string, () => Partial<WorkspaceRow>]>([
    ['kind issue', () => ({ kind: 'issue' })],
    ['archived', () => ({ isArchived: true })],
    ['no branch', () => ({ branchName: null })],
    ['non-scratch branch', () => ({ branchName: 'feature/x' })],
    ['primary checkout path', () => ({ path: projectPath })],
    ['path outside workspaces/', () => ({ path: outsidePath })],
    ['the workspaces dir itself', () => ({ path: join(projectPath, 'workspaces') })],
  ])('rejects a workspace row with %s', async (_label, overrides) => {
    mocks.getWorkspaceById.mockReturnValue(row(overrides()));
    expect(await codeOf('workspace:w1')).toBe('ROOT_NOT_FOUND');
  });

  it('rejects an unknown workspace id', async () => {
    mocks.getWorkspaceById.mockReturnValue(null);
    expect(await codeOf('workspace:nope')).toBe('ROOT_NOT_FOUND');
  });
});

describe('knowledge roots (PAN-6388)', () => {
  it('resolves knowledge:<key> to the bundle folder, read-only', async () => {
    await expect(resolveExplorerRoot('knowledge:p')).resolves.toEqual({
      kind: 'knowledge',
      id: 'knowledge:p',
      absPath: bundlePath,
      writable: false,
      projectKey: 'p',
      defaultBranch: 'trunk',
    });
    expect(mocks.resolveKnowledgeBundleRoot).toHaveBeenCalledWith({ projectPath });
  });

  it('refuses a bundle with no log.md', async () => {
    mocks.resolveKnowledgeBundleRoot.mockResolvedValue(noLogBundlePath);
    expect(await codeOf('knowledge:p')).toBe('ROOT_NOT_FOUND');
  });

  it('refuses a bundle outside the home directory', async () => {
    mocks.homedir.mockReturnValue(outsidePath);
    expect(await codeOf('knowledge:p')).toBe('ROOT_NOT_FOUND');
  });

  it('refuses a project with no bundle', async () => {
    mocks.resolveKnowledgeBundleRoot.mockResolvedValue(null);
    expect(await codeOf('knowledge:p')).toBe('ROOT_NOT_FOUND');
  });

  it('refuses an unknown project', async () => {
    expect(await codeOf('knowledge:missing')).toBe('ROOT_NOT_FOUND');
  });

  it('resolveProjectBundle returns the realpath of a symlinked bundle', async () => {
    mocks.resolveKnowledgeBundleRoot.mockResolvedValue(bundleLink);
    await expect(resolveProjectBundle('p')).resolves.toBe(await realpath(bundlePath));
  });
});
