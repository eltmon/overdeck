/**
 * PAN-6944 detach-member: `pan workspace remove-repo <id> --project <key>`
 * removes only a clean, unused member worktree through its own clone, drops it
 * from the record and the book item, and marks a finished plan draft. A member
 * with a commit, local files or a PR is refused with nothing changed, and only
 * the operator may ask.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { OrderBook } from '@overdeck/contracts';

const execFileAsync = promisify(execFile);

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; workspace?: { default_branch?: string } };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  mergeSet: null as null | { repos: Array<{ repoKey: string; artifactUrl?: string; repoMerge?: string }> },
}));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../../src/lib/overdeck/merge-sync.js', () => ({ isMergeTrainEnabledForProject: () => false }));
vi.mock('../../../src/lib/workspace/disk-cost.js', () => ({ estimateWorkspaceDiskCost: async () => ({ hostBytes: 1024, stackBytes: 0 }) }));
vi.mock('../../../src/lib/disk-floor.js', () => ({ reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => {} } }) }));
vi.mock('../../../src/lib/merge-set.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getMergeSet: () => state.mergeSet,
}));

const { attachIssueMembers, detachIssueMember, MemberDetachError } = await import('../../../src/lib/workspace-manager/member-attach.js');
const { readIssueMembersSync, REGISTERED_MEMBERS_FLAG } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { writeOrderBookState, readOrderBook } = await import('../../../src/lib/orders/io.js');
const { setItemRequirements } = await import('../../../src/lib/orders/writer.js');
const { postIssueMembers } = await import('../../../src/dashboard/server/routes/issue-members.js');

let root: string;
const homeWs = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const deployWs = () => join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
const billingWs = () => join(root, 'service', 'workspaces', '.members', 'billing', 'feature-svc-42');
const specPath = () => join(homeWs(), '.overdeck', 'spec.vbrief.json');
const panDir = () => join(root, 'plan', '.pan');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

function bookIndex() {
  return {
    entries: async (issueId: string) => {
      const book = readOrderBook(panDir(), '2026-12-21-spring')!;
      return { entries: issueId === 'SVC-42' ? [{ panDir: panDir(), book, item: book.items[0]! }] : [], unreadable: [] };
    },
    setMemberProjects: (dir: string, bookId: string, issueId: string, memberProjects: readonly string[]) =>
      setItemRequirements(dir, bookId, issueId, { memberProjects }),
  };
}

function bookMembers(): readonly string[] | undefined {
  return readOrderBook(panDir(), '2026-12-21-spring')!.items[0]!.memberProjects;
}

/** service (home), deploy and billing clones with origins, the home worktree, a finished plan and a running book. */
async function setUpAttachedIssue(): Promise<void> {
  for (const key of ['service', 'deploy', 'billing']) {
    const remote = join(root, 'remotes', `${key}.git`);
    const seed = join(root, 'seed', key);
    mkdirSync(remote, { recursive: true });
    mkdirSync(seed, { recursive: true });
    await git(remote, 'init', '--bare', '-q', '-b', 'main');
    await git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'README.md'), key);
    await git(seed, 'add', '.');
    await git(seed, 'commit', '-q', '-m', 'seed');
    await git(seed, 'remote', 'add', 'origin', remote);
    await git(seed, 'push', '-q', 'origin', 'main');
    await git(root, 'clone', '-q', remote, join(root, key));
  }
  await git(join(root, 'service'), 'worktree', 'add', '-q', '-b', 'feature/svc-42', homeWs(), 'origin/main');
  await attachIssueMembers('SVC-42', ['deploy', 'billing']);
  mkdirSync(join(homeWs(), '.overdeck'), { recursive: true });
  writeFileSync(specPath(), JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'SVC-42', title: 't', status: 'approved', items: [] } }));
  const at = '2026-12-21T00:00:00.000Z';
  const book: OrderBook = {
    id: '2026-12-21-spring',
    name: 'Spring',
    status: 'running',
    settings: { laneAConcurrency: 1, posture: 'open' },
    items: [{ issue: 'SVC-42', lane: 'A', order: 1, prereqs: [], memberProjects: ['deploy', 'billing'], reVerify: false, addedAt: at, addedBy: 'operator' }],
    createdAt: at,
    updatedAt: at,
  };
  await writeOrderBookState(panDir(), book);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'member-detach-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  state.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'main' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy', workspace: { default_branch: 'main' } },
    billing: { name: 'billing', path: join(root, 'billing'), issue_prefix: 'BIL', github_repo: 'acme/billing', workspace: { default_branch: 'main' } },
  };
  state.mergeSet = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('member detach (PAN-6944)', () => {
  it('removes only the clean deploy worktree, drops it from the record and the book, and marks the plan draft', async () => {
    await setUpAttachedIssue();
    // Removal is maintenance: it works with the flag off.
    vi.stubEnv(REGISTERED_MEMBERS_FLAG, '');

    const result = await detachIssueMember('SVC-42', 'deploy', { caller: 'operator', books: bookIndex() });

    expect(result.removed).toBe('deploy');
    expect(existsSync(deployWs())).toBe(false);
    expect(await git(join(root, 'deploy'), 'worktree', 'list', '--porcelain')).not.toContain(deployWs());
    expect(await git(join(root, 'deploy'), 'branch', '--list', 'feature/svc-42')).toBe('');
    // The clone, the home and the other member are untouched.
    expect(existsSync(join(root, 'deploy', 'README.md'))).toBe(true);
    expect(existsSync(join(homeWs(), 'README.md'))).toBe(true);
    expect(existsSync(join(billingWs(), 'README.md'))).toBe(true);
    expect(readIssueMembersSync('SVC-42')!.members.map((member) => member.key)).toEqual(['service', 'billing']);
    expect(JSON.parse(readFileSync(specPath(), 'utf-8')).plan.status).toBe('draft');
    expect(bookMembers()).toEqual(['billing']);
    expect(result.steps.join('\n')).toMatch(/run pan plan finalize again/);
  }, 60_000);

  it('refuses a member with one commit, an untracked file or an open PR and changes nothing', async () => {
    await setUpAttachedIssue();
    const plan = readFileSync(specPath(), 'utf-8');
    const unchanged = async () => {
      expect(existsSync(join(deployWs(), 'README.md'))).toBe(true);
      expect(await git(deployWs(), 'symbolic-ref', '--short', 'HEAD')).toBe('feature/svc-42');
      expect(readIssueMembersSync('SVC-42')!.members.map((member) => member.key)).toEqual(['service', 'deploy', 'billing']);
      expect(readFileSync(specPath(), 'utf-8')).toBe(plan);
      expect(bookMembers()).toEqual(['deploy', 'billing']);
    };
    const detach = () => detachIssueMember('SVC-42', 'deploy', { caller: 'operator', books: bookIndex() });

    writeFileSync(join(deployWs(), 'notes.txt'), 'scratch');
    await expect(detach()).rejects.toThrow(/Cannot remove deploy: its worktree .* has local changes or untracked files/);
    await unchanged();
    rmSync(join(deployWs(), 'notes.txt'));

    writeFileSync(join(deployWs(), 'deploy.yml'), 'kind: Deploy');
    await git(deployWs(), 'add', '.');
    await git(deployWs(), 'commit', '-q', '-m', 'deploy change');
    await expect(detach()).rejects.toThrow(/Cannot remove deploy: its branch has 1 commit\(s\) since it was created/);
    await unchanged();
    await git(deployWs(), 'reset', '-q', '--hard', 'HEAD~1');

    state.mergeSet = { repos: [{ repoKey: 'deploy', artifactUrl: 'https://github.com/acme/deploy/pull/3' }] };
    await expect(detach()).rejects.toThrow(/Cannot remove deploy: deploy already has PR https:\/\/github.com\/acme\/deploy\/pull\/3/);
    await unchanged();
    state.mergeSet = { repos: [{ repoKey: 'billing', repoMerge: 'merged' }] };
    await expect(detach()).rejects.toThrow(/member billing has already landed/);
    await unchanged();
    state.mergeSet = null;

    mkdirSync(join(homeWs(), '.pan', 'continues'), { recursive: true });
    writeFileSync(join(homeWs(), '.pan', 'continues', 'SVC-42.xbrief.json'), JSON.stringify({ version: '1', issueId: 'SVC-42', items: { bump: { status: 'in_progress', claimedBy: 'agent-svc-42' } } }));
    await expect(detach()).rejects.toThrow(/task bump of SVC-42 is claimed/);
    await unchanged();

    await expect(detachIssueMember('SVC-42', 'service', { caller: 'operator', books: bookIndex() })).rejects.toThrow(/home cannot be removed/);
    await expect(detachIssueMember('SVC-42', 'deploy', { caller: 'conversation', books: bookIndex() })).rejects.toBeInstanceOf(MemberDetachError);
    await unchanged();
  }, 60_000);

  it('answers a remove request from a conversation token with 403 and never calls the door', async () => {
    const detach = vi.fn(async () => ({ issueId: 'SVC-42', home: 'service', removed: 'deploy', steps: [] }));
    const deps = {
      conversationProject: (name: string) => (name === 'service-chat' ? 'service' : null),
      projectConfig: (key: string) => state.projects[key] ?? null,
      detach,
    } as never;
    const conversation = { kind: 'token', tokenId: 't1', scopes: ['read:state', 'operate'], agentId: 'service-chat', agentKind: 'conversation', role: 'conversation' } as const;
    const flywheel = { ...conversation, agentId: 'flywheel', role: 'flywheel' } as const;
    const body = { projects: ['deploy'], intent: 'remove' };

    expect((await postIssueMembers('SVC-42', conversation, body, deps)).status).toBe(403);
    expect((await postIssueMembers('SVC-42', flywheel, body, deps)).status).toBe(403);
    expect(detach).not.toHaveBeenCalled();

    const byOperator = await postIssueMembers('SVC-42', { kind: 'internal-token' }, body, deps);
    expect(byOperator.status).toBe(200);
    expect(detach).toHaveBeenCalledWith('SVC-42', 'deploy', { caller: 'operator' });
    expect((await postIssueMembers('SVC-42', { kind: 'internal-token' }, { projects: ['deploy', 'billing'], intent: 'remove' }, deps)).status).toBe(400);
  });
});
