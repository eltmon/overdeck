/**
 * PAN-6944 book-start-members: creating a workspace attaches the member
 * projects its current order book item names, refuses (creating nothing) when
 * two current books hold the issue, and a plan or work launch is refused while
 * a member is still preparing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

const mocks = vi.hoisted(() => ({
  execAsync: vi.fn(),
  index: vi.fn(),
  attach: vi.fn(),
  bookStart: vi.fn(async () => undefined),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, exec: vi.fn() };
});
vi.mock('util', async () => {
  const actual = await vi.importActual<typeof import('util')>('util');
  return { ...actual, promisify: () => mocks.execAsync };
});
vi.mock('../../../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/disk-floor.js')>()),
  checkDiskFloor: vi.fn(async () => null),
  reserveDiskFloor: vi.fn(async () => ({ ok: true, reservation: { release: async () => {} } })),
}));
vi.mock('../../../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: vi.fn(async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' })),
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));
vi.mock('../../../../src/lib/hume.js', () => ({ createHumeConfig: vi.fn(), deleteHumeConfig: vi.fn() }));
vi.mock('../../../../src/lib/tunnel.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tunnel.js')>()),
  addTunnelIngress: vi.fn(),
}));
vi.mock('../../../../src/lib/cloister/flywheel.js', () => ({ activeOrderBookIndex: mocks.index }));
vi.mock('../../../../src/lib/workspace-manager/member-attach.js', () => ({ attachIssueMembers: mocks.attach }));
vi.mock('../../../../src/lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../../../src/lib/orders/release-prereqs.js', () => ({ assertBookStartAllowed: mocks.bookStart }));

const { createWorkspace } = await import('../../../../src/lib/workspace-manager/create.js');
const { bookMemberProjects, DuplicateBookOwnershipError } = await import('../../../../src/lib/orders/book-members.js');
const { assertSpawnAdmitted } = await import('../../../../src/lib/agents/spawn-admission.js');
const { issueMembersPath, REGISTERED_MEMBERS_FLAG } = await import('../../../../src/lib/workspace-manager/issue-members.js');
const { upsertProjectFromConfig } = await import('../../../../src/lib/workspaces/writer.js');

let odb: OverdeckTestDb;
let root: string;
const projectConfig = () => ({ name: 'service', path: join(root, 'service') });
const workspacePath = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const isWorktreeAdd = (command: unknown, args?: unknown): boolean =>
  (typeof command === 'string' && command.includes('git worktree add'))
  || (command === 'git' && Array.isArray(args) && args[0] === 'worktree' && args[1] === 'add');

function entry(owner: string, bookId: string, memberProjects?: string[]) {
  return { owner, panDir: `/repos/${owner}/.pan`, book: { id: bookId }, item: { issue: 'SVC-42', memberProjects }, progress: {} };
}

function indexOf(...entries: ReturnType<typeof entry>[]) {
  return { byIssue: new Map(entries.length ? [['SVC-42', entries]] : []), unreadable: [] };
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = mkdtempSync(join(tmpdir(), 'book-members-'));
  mkdirSync(join(root, 'service'), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'overdeck'));
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  upsertProjectFromConfig('service', projectConfig());
  mocks.index.mockReset();
  mocks.attach.mockReset();
  mocks.attach.mockImplementation(async (issueId: string, keys: string[]) => ({
    issueId, home: 'service', dryRun: false, members: [], steps: keys.map((key) => `Attached ${key}`),
  }));
  mocks.execAsync.mockReset();
  mocks.execAsync.mockImplementation(async (command: unknown, args?: unknown) => {
    if (isWorktreeAdd(command, args)) {
      mkdirSync(workspacePath(), { recursive: true });
      writeFileSync(join(workspacePath(), '.git'), 'gitdir: elsewhere\n');
    }
    return { stdout: '', stderr: '' };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('bookMemberProjects', () => {
  it('returns the memberProjects of the one current book item that holds the issue', async () => {
    const index = async () => indexOf(entry('library', 'book-1', ['deploy']));
    await expect(bookMemberProjects('svc-42', { index } as never)).resolves.toEqual(['deploy']);
  });

  it('returns [] when no current book holds the issue', async () => {
    await expect(bookMemberProjects('SVC-42', { index: async () => indexOf() } as never)).resolves.toEqual([]);
  });

  it('throws a duplicate-ownership error when two current books hold the issue', async () => {
    const index = async () => indexOf(entry('library', 'book-1', ['deploy']), entry('service', 'book-2'));
    await expect(bookMemberProjects('SVC-42', { index } as never)).rejects.toBeInstanceOf(DuplicateBookOwnershipError);
  });
});

describe('createWorkspace with an order book item that names member projects', () => {
  it('ac1: attaches the book item member deploy with no explicit option', { timeout: 60_000 }, async () => {
    mocks.index.mockResolvedValue(indexOf(entry('library', 'book-1', ['deploy'])));

    const result = await createWorkspace({ projectConfig: projectConfig(), featureName: 'svc-42' });

    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    expect(mocks.attach).toHaveBeenCalledTimes(1);
    expect(mocks.attach.mock.calls[0]?.[0]).toBe('SVC-42');
    expect(mocks.attach.mock.calls[0]?.[1]).toEqual(['deploy']);
    expect(result.steps).toContain('Attached deploy');
  });

  it('puts the explicit members first and attaches each key once', { timeout: 60_000 }, async () => {
    mocks.index.mockResolvedValue(indexOf(entry('library', 'book-1', ['deploy', 'docs'])));

    const result = await createWorkspace({ projectConfig: projectConfig(), featureName: 'svc-42', memberProjects: ['docs'] });

    expect(result.success).toBe(true);
    expect(mocks.attach.mock.calls[0]?.[1]).toEqual(['docs', 'deploy']);
  });

  it('with the flag off, creates the workspace and reports the book members as not attached', { timeout: 60_000 }, async () => {
    vi.stubEnv(REGISTERED_MEMBERS_FLAG, '');
    mocks.index.mockResolvedValue(indexOf(entry('library', 'book-1', ['deploy'])));

    const result = await createWorkspace({ projectConfig: projectConfig(), featureName: 'svc-42' });

    expect(result.success).toBe(true);
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(result.steps.join('\n')).toContain(`Order book library/book-1 lists member projects deploy; they were not attached because ${REGISTERED_MEMBERS_FLAG} is off`);
  });

  it('ac2: refuses with a duplicate-ownership error and creates nothing when two books hold the issue', { timeout: 60_000 }, async () => {
    mocks.index.mockResolvedValue(indexOf(entry('library', 'book-1', ['deploy']), entry('service', 'book-2')));

    const result = await createWorkspace({ projectConfig: projectConfig(), featureName: 'svc-42' });

    expect(result.success).toBe(false);
    expect(result.errors.join('\n')).toContain('more than one active order book holds it (library/book-1, service/book-2)');
    expect(existsSync(workspacePath())).toBe(false);
    expect(existsSync(join(root, 'service', 'workspaces'))).toBe(false);
    expect(mocks.execAsync.mock.calls.some(([command, args]) => isWorktreeAdd(command, args))).toBe(false);
    expect(mocks.attach).not.toHaveBeenCalled();
  });
});

describe('assertSpawnAdmitted with a member left preparing', () => {
  function writeRecord(deployState: 'preparing' | 'ready'): void {
    const path = issueMembersPath('SVC-42');
    mkdirSync(dirname(path), { recursive: true });
    const member = (key: string, state: string) => ({
      key, repository: `acme/${key}`, defaultBranch: 'main', targetBranch: 'main', baseSha: 'abc123', state,
    });
    writeFileSync(path, JSON.stringify({ version: 1, issue: 'SVC-42', home: 'service', members: [member('service', 'ready'), member('deploy', deployState)] }));
  }

  it('ac3: refuses a work launch naming the unfinished member', async () => {
    writeRecord('preparing');
    await expect(assertSpawnAdmitted('svc-42', 'work')).rejects.toThrow(
      'Cannot launch the work agent for SVC-42: member project deploy is still preparing.',
    );
    expect(mocks.bookStart).not.toHaveBeenCalled();
  });

  it('refuses a plan launch too, and admits a review agent', async () => {
    writeRecord('preparing');
    await expect(assertSpawnAdmitted('SVC-42', 'plan')).rejects.toThrow('member project deploy is still preparing');
    await expect(assertSpawnAdmitted('SVC-42', 'review')).resolves.toBeUndefined();
  });

  it('admits the work launch once every member is ready', async () => {
    writeRecord('ready');
    await expect(assertSpawnAdmitted('SVC-42', 'work')).resolves.toBeUndefined();
  });

  it('admits an ordinary issue with no membership record', async () => {
    await expect(assertSpawnAdmitted('SVC-7', 'work')).resolves.toBeUndefined();
  });
});
