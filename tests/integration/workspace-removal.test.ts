/**
 * PAN-7304: nothing deletes a workspace with unsaved work, and nothing deletes one because its issue is
 * closed unless the tracker that holds the ticket says so now.
 *
 * Real: git, the worktrees, projects.yaml, the checks and every deleter. Fake: GitHub and Linear at their
 * doors, Docker, and whether an agent lives.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const fake = vi.hoisted(() => ({
  github: { state: 'CLOSED', title: 'An unrelated issue' } as { state: string; title: string } | null,
  linear: null as { title: string; state: string } | null,
  feed: [] as string[],
}));

vi.mock('../../src/lib/github-quota/run-gh.js', async (original) => ({
  ...(await original<object>()),
  runGh: async (args: string[]) => {
    if (args[0] === 'pr') return { stdout: '[]' };
    if (!fake.github) throw new Error('HTTP 502');
    return { stdout: JSON.stringify(args[0] === 'api' ? { title: fake.github.title } : { state: fake.github.state }) };
  },
}));
vi.mock('../../src/lib/github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () { return { issues: async () => ({ nodes: fake.linear ? [{ title: fake.linear.title }] : [] }) }; }),
}));
vi.mock('../../src/lib/tracker/factory.js', async (original) => ({
  ...(await original<object>()),
  createTracker: () => ({
    getIssue: (id: string) => (fake.linear ? Effect.succeed({ ref: id, state: fake.linear.state, title: fake.linear.title }) : Effect.fail(new Error('Linear is down'))),
  }),
}));
vi.mock('../../src/lib/activity-logger.js', async (original) => ({
  ...(await original<object>()),
  emitActivityEntry: () => undefined,
  emitActivityEntryOncePortable: async (entry: { message: string }) => { fake.feed.push(entry.message); return 'appended'; },
}));
vi.mock('../../src/lib/overdeck/issue-transitions.js', async (original) => ({ ...(await original<object>()), isOrphanedIssue: () => true, getIssueForCleanup: (id: string) => ({ identifier: id }) }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (original) => ({ ...(await original<object>()), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true, steps: [] }) }));
vi.mock('../../src/lib/agents/liveness.js', async (original) => ({ ...(await original<object>()), isAlive: async () => ({ alive: false, reason: 'no-session' }), isConfirmedDead: () => true }));

const { PROJECTS_CONFIG_FILE, invalidateProjectsConfigCache } = await import('../../src/lib/projects.js');
const { teardownWorkspace } = await import('../../src/lib/lifecycle/teardown-workspace.js');
const { reapIssueResidue } = await import('../../src/lib/cloister/reap-issue-residue.js');
const { reapMergedStrikeWorkspaces } = await import('../../src/lib/cloister/strike-workspace-reaper.js');
const { finishStrike } = await import('../../src/lib/cloister/strike-completion.js');
const { detachAndRemoveSlotWorkspace, runSwarmGitCommand } = await import('../../src/lib/cloister/deacon-swarm-gc.js');
const { cleanupClosedIssueWorkspaces } = await import('../../src/lib/workspaces/closed-issue-workspaces.js');
const { clearIssueClosedCache, confirmClosedForRemoval, isTrackerIssueClosed, readLiveTrackerIssueState } = await import('../../src/lib/cloister/issue-closed.js');
const { workLostByRemoval } = await import('../../src/lib/workspaces/removal-guard.js');
const { keepFolderRecords, readRemovedFolder } = await import('../../src/lib/workspaces/kept-records.js');
const { closeOut } = await import('../../src/lib/lifecycle/index.js');
const { cleanupWorkspaceForIssue } = await import('../../src/lib/overdeck/workspace-hygiene.js');
const { defaultHygieneRunner } = await import('../../src/lib/hygiene.js');
const { _resetGitHubIssueWriteForTests } = await import('../../src/lib/tracker/github-issue-write.js');

let root: string;
let project: string;
let odb: OverdeckTestDb;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ws = (suffix = '') => join(project, 'workspaces', `feature-lin-1${suffix}`);
const register = (more = '') => {
  if (!PROJECTS_CONFIG_FILE.startsWith(tmpdir())) throw new Error(`refusing to write ${PROJECTS_CONFIG_FILE}`);
  mkdirSync(join(PROJECTS_CONFIG_FILE, '..'), { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  app: { name: app, path: ${project}, issue_prefix: LIN, github_repo: acme/app${more} }\n`);
  invalidateProjectsConfigCache();
};
function worktree(suffix: string, branch: string): string {
  git(project, 'worktree', 'add', '-q', '-b', branch, ws(suffix), 'main');
  return ws(suffix);
}
function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', file);
}
/** Commit, push, and land on main, so that nothing but the files under test is unsaved. */
function landed(cwd: string, branch: string): void {
  commit(cwd, 'work.txt');
  git(cwd, 'push', '-q', 'origin', branch);
  git(project, 'merge', '-q', '--ff-only', branch);
  git(project, 'push', '-q', 'origin', 'main');
}
const ctx = () => ({ issueId: 'LIN-1', projectPath: project });
const teardown = async (options = {}) => (await Effect.runPromise(teardownWorkspace(ctx(), { deleteBranches: true, ...options })))
  .map((step) => `${step.step}: ${step.error ?? step.details?.join(' ') ?? ''}`).join('\n');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ws-removal-')));
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  vi.stubEnv('LINEAR_API_KEY', 'test');
  odb = setupOverdeckTestDb();
  project = join(root, 'app');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'init', '-q', '-b', 'main', project);
  git(project, 'remote', 'add', 'origin', join(root, 'origin.git'));
  writeFileSync(join(project, '.gitignore'), 'workspaces/\n.env\nvendor/\n');
  commit(project, 'a.txt');
  git(project, 'push', '-q', 'origin', 'main');
  Object.assign(fake, { github: { state: 'CLOSED', title: 'An unrelated issue' }, linear: null, feed: [] });
  _resetGitHubIssueWriteForTests();
  clearIssueClosedCache();
  register();
}, 30_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe('unsaved work is never deleted by itself (PAN-7304)', () => {
  const UNSAVED: ReadonlyArray<readonly [string, (cwd: string) => void]> = [
    ['a changed file', (cwd) => writeFileSync(join(cwd, 'a.txt'), 'changed\n')],
    ['a new file', (cwd) => writeFileSync(join(cwd, 'new.txt'), 'new\n')],
    ['an ignored .env', (cwd) => writeFileSync(join(cwd, '.env'), 'KEY=1\n')],
  ];

  it.each([...UNSAVED, ['a commit that was never pushed', (cwd: string) => commit(cwd, 'later.txt')] as const])('close-out keeps the workspace and its branches with %s, and says so', async (_what, leave) => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    leave(ws());
    const text = await teardown();
    expect(text).toContain(`teardown:work-kept: Kept ${ws()}`);
    expect(existsSync(join(ws(), 'work.txt'))).toBe(true);
    expect(git(project, 'branch', '--list', 'feature/lin-1')).toContain('feature/lin-1');
    expect(git(project, 'ls-remote', 'origin', 'refs/heads/feature/lin-1')).not.toBe('');
    expect(fake.feed).toEqual([expect.stringContaining(`Overdeck kept the workspace of LIN-1 (${ws()})`)]);
  });

  it.each([
    ['a worktree in an ignored folder', 'vendor/deep/tree', true],
    ['a worktree in a folder that is not ignored', 'plain/tree', true],
    ['a clone in a folder that is not ignored', 'src/clone', false],
  ])('keeps a workspace that holds %s with a new file in it', async (_what, folder, linked) => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    const nested = join(ws(), folder);
    if (linked) git(ws(), 'worktree', 'add', '-q', '-b', 'side', nested, 'main');
    else git(ws(), 'clone', '-q', join(root, 'origin.git'), nested);
    writeFileSync(join(nested, 'new.txt'), 'new\n');
    expect(await teardown()).toContain('teardown:work-kept');
    expect(existsSync(join(nested, 'new.txt'))).toBe(true);
  });

  it.each([
    'data/app.sqlite3', 'data/app.db-wal', 'warehouse.duckdb', 'dump.sql.gz', 'data/pg/PG_VERSION', 'data/mysql/ibdata1', 'data/mongo/WiredTiger', 'redis/dump.rdb',
    'server.pem', 'keys/id_ed25519', 'secrets.json', 'config/service-account.json', 'config.local.yaml', '.envrc', 'infra/terraform.tfstate',
  ])('keeps a workspace with the ignored file %s', async (name) => {
    writeFileSync(join(project, '.gitignore'), 'workspaces/\n*\n!.gitignore\n!*.txt\n');
    git(project, 'commit', '-qam', 'ignore');
    git(project, 'push', '-q', 'origin', 'main');
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    mkdirSync(join(ws(), name, '..'), { recursive: true });
    writeFileSync(join(ws(), name), 'x\n');
    expect(await workLostByRemoval(ws(), 'LIN-1', 'merged')).toContain(name);
  });

  it.each(['app.log', 'lib/index.js', 'tsconfig.tsbuildinfo', '.devcontainer/devcontainer.json', 'node_modules/pkg/key.pem', '.claude/settings.local.json'])('does not keep it for %s', async (name) => {
    writeFileSync(join(project, '.gitignore'), 'workspaces/\n*\n!.gitignore\n!*.txt\n');
    git(project, 'commit', '-qam', 'ignore');
    git(project, 'push', '-q', 'origin', 'main');
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    mkdirSync(join(ws(), name, '..'), { recursive: true });
    writeFileSync(join(ws(), name), 'x\n');
    expect(await workLostByRemoval(ws(), 'LIN-1', 'merged')).toBeNull();
  });

  it.each(['-strike', '-slot-1'])('keeps a merged %s worktree with a commit on no branch, and removes it once a branch holds it (PAN-7311)', async (suffix) => {
    const branch = suffix === '-strike' ? 'strike/lin-1' : 'feature/lin-1-slot-1';
    landed(worktree(suffix, branch), branch);
    git(ws(suffix), 'checkout', '-q', '--detach');
    commit(ws(suffix), 'loose.txt');
    expect(await workLostByRemoval(ws(suffix), 'LIN-1', 'judged')).toContain('1 commit(s) on no branch');
    git(ws(suffix), 'branch', 'rescue');
    expect(await workLostByRemoval(ws(suffix), 'LIN-1', 'judged')).toBeNull();
  });

  it('the clean-up of one workspace by hand answers with the reason instead (PAN-7311)', async () => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    writeFileSync(join(ws(), 'new.txt'), 'new\n');
    const answer = await cleanupWorkspaceForIssue('LIN-1', { append: () => Effect.void, appendAsync: () => Effect.void } as never);
    expect(answer.status).toBe(409);
    expect(new TextDecoder().decode((answer.body as unknown as { body: Uint8Array }).body)).toMatch(/Kept the workspace: uncommitted changes in .*new\.txt.*pan workspace destroy LIN-1.*delete .*feature-lin-1 yourself/);
    expect(existsSync(join(ws(), 'new.txt'))).toBe(true);
  });

  it('close-out stops before any clean-up when the tracker does not answer (PAN-7311)', async () => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    fake.github = null;
    const result = await Effect.runPromise(closeOut(ctx(), { abandonDisposition: { reason: 'test', by: 'operator' } }));
    expect(result.success).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({ step: 'close-out:ticket', error: expect.stringContaining('gave no clear answer about LIN-1') });
    expect(existsSync(join(ws(), 'work.txt'))).toBe(true);
  });

  it('close-out removes a workspace whose work is saved, and an explicit wipe removes any', async () => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    await teardown();
    expect(existsSync(ws())).toBe(false);

    worktree('', 'feature/lin-1b');
    writeFileSync(join(ws(), 'new.txt'), 'new\n');
    await teardown({ discardWork: true });
    expect(existsSync(ws())).toBe(false);
  });

  it.each([
    ['the reaper', () => reapIssueResidue(project, 'LIN-1')],
    ['the close-out', () => teardown()],
  ])('%s keeps the records of the folder it removes, and the folder when they cannot be copied (PAN-7991)', async (_who, remove) => {
    const kept = join(process.env.OVERDECK_HOME!, 'removed-folders', 'lin-1');
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    const head = git(ws(), 'rev-parse', 'HEAD');
    mkdirSync(join(ws(), '.pan', 'review'), { recursive: true });
    writeFileSync(join(ws(), '.pan', 'review', 'a.md'), 'approved\n');
    mkdirSync(join(kept, 'files'), { recursive: true });
    writeFileSync(join(kept, 'files', '.pan'), 'in the way\n');
    await remove();
    expect(existsSync(join(ws(), 'work.txt'))).toBe(true);
    expect(fake.feed).toEqual([expect.stringContaining('its records could not be copied')]);

    rmSync(join(kept, 'files', '.pan'));
    await remove();
    expect(existsSync(ws())).toBe(false);
    expect(readFileSync(join(kept, 'files', '.pan', 'review', 'a.md'), 'utf8')).toBe('approved\n');
    expect(readRemovedFolder('LIN-1')).toMatchObject({ path: ws(), branch: 'feature/lin-1', head });
    rmSync(kept, { recursive: true });
  });

  it('a wipe copies nothing (PAN-7991)', async () => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    await teardown({ discardWork: true });
    expect(existsSync(ws())).toBe(false);
    expect(readRemovedFolder('LIN-1')).toBeNull();
    await keepFolderRecords('LIN-1', ws());
    expect(readRemovedFolder('LIN-1')).toBeNull();
  });

  it('keeps the branches when their last commits are not merged, although the folder may go', async () => {
    worktree('', 'feature/lin-1');
    commit(ws(), 'open.txt');
    git(ws(), 'push', '-q', 'origin', 'feature/lin-1');
    const text = await teardown();
    expect(existsSync(ws())).toBe(false);
    expect(text).toContain('teardown:branches: Kept the branches of LIN-1');
    expect(git(project, 'ls-remote', 'origin', 'refs/heads/feature/lin-1')).not.toBe('');
  });

  it.each(UNSAVED)('the strike clean-up and its fallback keep a merged strike with %s', async (_what, leave) => {
    landed(worktree('-strike', 'strike/lin-1'), 'strike/lin-1');
    leave(ws('-strike'));
    expect(await reapMergedStrikeWorkspaces(project)).toEqual([]);
    const result = await finishStrike('LIN-1', project, {} as never, { stopAgent: async () => undefined, journal: () => undefined } as never);
    expect(result.worktreeRemoved).toBe(false);
    await teardown();
    expect(existsSync(join(ws('-strike'), 'work.txt'))).toBe(true);
  });

  it('the strike fallback still removes a merged strike whose work is saved', async () => {
    landed(worktree('-strike', 'strike/lin-1'), 'strike/lin-1');
    expect(await reapMergedStrikeWorkspaces(project)).toHaveLength(1);
    expect(existsSync(ws('-strike'))).toBe(false);
  });

  it.each(UNSAVED)('the slot clean-up keeps a slot of a project with one repository with %s', async (_what, leave) => {
    worktree('', 'feature/lin-1');
    worktree('-slot-1', 'feature/lin-1-slot-1');
    leave(ws('-slot-1'));
    const remove = () => detachAndRemoveSlotWorkspace('LIN-1', ws(), ws('-slot-1'), 'feature/lin-1-slot-1', { isPolyrepo: false, nested: [] } as never, { runGitCommand: runSwarmGitCommand } as never, () => undefined);
    expect(await remove()).toContain('preserving unsaved work');
    expect(existsSync(ws('-slot-1'))).toBe(true);
    git(ws('-slot-1'), 'checkout', '-q', '--', '.');
    git(ws('-slot-1'), 'clean', '-qfdx');
    expect(await remove()).toBeNull();
    expect(existsSync(ws('-slot-1'))).toBe(false);
  });
});

describe('only the tracker that holds the ticket closes it (PAN-7304)', () => {
  it('an open Linear ticket is not closed because GitHub #1 is, and its workspace stays', async () => {
    register(', tracker: linear');
    fake.linear = { title: 'Billing page', state: 'in_progress' };
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');

    expect(await isTrackerIssueClosed('LIN-1')).toBe(false);
    expect(await confirmClosedForRemoval('LIN-1')).toBe('the tracker says that LIN-1 is open');
    const actions = await reapIssueResidue(project, 'LIN-1');
    expect(actions.join('\n')).toContain('the tracker says that LIN-1 is open');
    const cleaned = await cleanupClosedIssueWorkspaces({ listProjects: () => [{ key: 'app', config: { path: project } }], isClosed: async () => true, isMerged: async () => 'merged', destroy: async () => { throw new Error('must not be called'); } });
    expect(cleaned.skipped).toEqual([{ issueId: 'LIN-1', reason: 'the tracker says that LIN-1 is open' }]);
    expect(readFileSync(join(ws(), 'work.txt'), 'utf8')).toBe('work.txt\n');

    // Closed in Linear: the same clean-up goes through.
    fake.linear.state = 'closed';
    clearIssueClosedCache();
    expect(await isTrackerIssueClosed('LIN-1')).toBe(true);
    await reapIssueResidue(project, 'LIN-1');
    expect(existsSync(ws())).toBe(false);
  });

  it.each([
    ['GitHub', '', () => { fake.github = null; }],
    ['Linear', ', tracker: linear, status_owner: tracker', () => { fake.linear = null; }],
  ])('no answer from %s keeps the workspace and says why', async (_who, more, down) => {
    register(more);
    down();
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    await expect(readLiveTrackerIssueState('LIN-1')).rejects.toThrow();
    expect((await reapIssueResidue(project, 'LIN-1')).join('\n')).toContain('the tracker gave no clear answer about LIN-1');
    expect(existsSync(ws())).toBe(true);
  });

  it('pan hygiene keeps the workspace of an open ticket and one with a new file', async () => {
    const keep = (path: string) => defaultHygieneRunner.keepWorkspace!(path, project);
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    expect(await keep(ws())).toBeNull();
    fake.github = { state: 'OPEN', title: 'x' };
    expect(await keep(ws())).toBe('the tracker says that LIN-1 is open');
    fake.github = { state: 'CLOSED', title: 'x' };
    writeFileSync(join(ws(), '.env'), 'KEY=1\n');
    expect(await keep(ws())).toContain('.env');
  });

  it.each(['-strike', '-slot-1'])('pan hygiene asks the same about a %s folder (PAN-7311)', async (suffix) => {
    const keep = () => defaultHygieneRunner.keepWorkspace!(ws(suffix), project);
    const branch = suffix === '-strike' ? 'strike/lin-1' : 'feature/lin-1-slot-1';
    landed(worktree(suffix, branch), branch);
    fake.github = { state: 'OPEN', title: 'x' };
    expect(await keep()).not.toBeNull();
    fake.github = { state: 'CLOSED', title: 'x' };
    writeFileSync(join(ws(suffix), '.env'), 'KEY=1\n');
    expect(await keep()).toContain('.env');
  });

  it('a project with its issues on GitHub is cleaned up as before', async () => {
    landed(worktree('', 'feature/lin-1'), 'feature/lin-1');
    await reapIssueResidue(project, 'LIN-1');
    expect(existsSync(ws())).toBe(false);
  });
});
