/**
 * PAN-7390: `pan done` looks for a conflict first, checks the tree it pushes, and pushes last. Real git in a
 * temp origin, a registered checkout and a worktree of it; the tracker, the forge and the gate runner are mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  checkout: '',
  workspace: '',
  policy: 'agent' as 'agent' | 'operator',
  /** Gate ids that fail. */
  red: [] as string[],
  /** What ran, in order: `preflight`, `install`, `gate:<id>`, `pr`. */
  events: [] as string[],
  /** The workspace HEAD at each gate run. */
  gateHeads: [] as string[],
  duringGates: undefined as (() => void) | undefined,
  exitCodes: [] as number[],
  notice: null as string | null,
}));

vi.mock('../done-open-questions.js', () => ({ openQuestionNotice: async () => env.notice }));
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { env.exitCodes.push(code); } }));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectName: 'test', projectPath: env.checkout }),
  getProjectSync: () => ({ name: 'test', path: env.checkout, issue_prefix: 'PAN' }),
}));
vi.mock('../request-review.js', () => ({
  requestReviewViaDashboard: async () => ({ kind: 'ok', status: 202, result: { message: 'review started' } }),
}));
vi.mock('../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: () => ({ isGitHub: false }),
}));
vi.mock('../../../lib/shadow-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/shadow-utils.js')>()),
  getLinearApiKey: () => Effect.succeed(null),
}));
vi.mock('../../../lib/orders/release-task-evidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/orders/release-task-evidence.js')>()),
  doneReleaseRefusal: async () => null,
}));
vi.mock('../../../lib/work/done-preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/work/done-preflight.js')>()),
  runPreflightChecks: async () => { env.events.push('preflight'); console.log('preflight ran'); return []; },
}));
vi.mock('../../../lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects/push-policy.js')>()),
  issuePushPolicy: () => env.policy,
}));
vi.mock('../../../lib/overdeck/local-plan-prepare.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/local-plan-prepare.js')>()),
  prepareLocalPlan: async () => ({ created: false }),
}));
vi.mock('../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/activity-logger.js')>()),
  emitActivityEntry: () => undefined,
  emitActivityTts: () => undefined,
}));
vi.mock('../../../lib/overdeck/conversation-pull-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/conversation-pull-requests.js')>()),
  linkCreatedPullRequestToIssueConversations: () => undefined,
}));
vi.mock('../../../lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/forge.js')>()),
  getForgeAdapter: () => ({
    forge: 'gitlab',
    createReviewArtifact: async () => { env.events.push('pr'); return { url: 'https://example.com/pr/1', id: '1', created: true }; },
  }),
}));
vi.mock('../../../lib/cloister/verification-member.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/cloister/verification-member.js')>()),
  installWorkspaceDependencies: async () => { env.events.push('install'); return true; },
}));
vi.mock('../../../lib/cloister/validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/cloister/validation.js')>()),
  runQualityGates: async (gates: Record<string, unknown>, dir: string) => {
    env.gateHeads.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim());
    env.duringGates?.();
    return Object.keys(gates).map((name) => {
      env.events.push(`gate:${name}`);
      return { name, passed: !env.red.includes(name), required: false, output: '', durationMs: 1 };
    });
  },
}));

import { readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { doneCommand } from '../done.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
const GATES = ['one', 'two'].map((id) => ({ id, description: id, paths: ['src/**'], command: `run ${id}`, hint: `fix ${id}` }));
let root: string;
let seed: string;
let logs: string[];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(cwd: string, file: string, content: string): string {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-q', '-m', `change ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** Commit on main from another checkout and push it. */
function moveMain(file: string, content: string): string {
  const sha = commit(seed, file, content);
  git(seed, 'push', '-q', 'origin', 'main');
  return sha;
}

const head = (): string => git(env.workspace, 'rev-parse', 'HEAD');
const published = (): string => git(join(root, 'origin.git'), 'rev-parse', `refs/heads/${BRANCH}`);
const contains = (ancestor: string, of: string): boolean => git(env.workspace, 'merge-base', ancestor, of) === ancestor;
const output = (): string => logs.join('\n');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'done-check-order-')));
  Object.assign(env, { policy: 'agent', red: [], events: [], gateHeads: [], duringGates: undefined, exitCodes: [], notice: null });
  env.checkout = join(root, 'repo');
  seed = join(root, 'seed');
  env.workspace = join(env.checkout, 'workspaces', 'feature-pan-1');
  mkdirSync(join(root, 'home'));
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = n\n\temail = a@b\n[commit]\n\tgpgsign = false\n');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', join(root, 'origin.git'), seed);
  git(seed, 'checkout', '-q', '-B', 'main');
  commit(seed, '.gitignore', 'workspaces/\n.overdeck/\n');
  commit(seed, 'src/shared.ts', 'base\n');
  moveMain('scripts/contract-gates.json', JSON.stringify({ gates: GATES }));
  git(root, 'clone', '-q', join(root, 'origin.git'), env.checkout);
  git(env.checkout, 'worktree', 'add', '-q', '--no-track', '-b', BRANCH, env.workspace, 'origin/main');
  commit(env.workspace, 'src/shared.ts', 'feature\n');
  git(env.workspace, 'push', '-q', 'origin', BRANCH);
  logs = [];
  for (const method of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, method).mockImplementation((line: unknown) => { logs.push(String(line)); });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('pan done check order (PAN-7390)', () => {
  it('names a conflict before any check and leaves the workspace and origin alone (ac1)', async () => {
    moveMain('src/shared.ts', 'main\n');
    const before = head();

    await doneCommand(ISSUE);

    expect(env.exitCodes).toEqual([1]);
    expect(env.events).toEqual([]);
    expect(output()).toContain('✖ PAN-1 conflicts with origin/main. No contract check ran, and the workspace is unchanged.');
    expect(output()).toContain('  - src/shared.ts');
    expect(output()).toContain(`Run git merge origin/main in ${env.workspace}, resolve the files, commit, then run pan done PAN-1 again.`);
    expect(head()).toBe(before);
    expect(git(env.workspace, 'status', '--porcelain')).toBe('');
    expect(published()).toBe(before);
  });

  it('names the open questions first, and goes on the same (PAN-8361)', async () => {
    env.notice = 'You have 1 open question to the operator:';

    await doneCommand(ISSUE);

    expect(logs[0]).toContain('You have 1 open question to the operator:');
    expect(logs.indexOf('preflight ran')).toBeGreaterThan(0);
    expect(env.events).toEqual(['preflight', 'gate:one', 'gate:two', 'pr']);
    expect(env.exitCodes).toEqual([]);
  });

  it('checks a branch behind its target once, updated, and pushes what it checked (ac2)', async () => {
    const main = moveMain('src/other.ts', 'main\n');

    await doneCommand(ISSUE);

    expect(output()).toContain('Updated 1 repo(s) with the target branch and pushed');
    expect(env.exitCodes).toEqual([]);
    expect(env.events).toEqual(['preflight', 'gate:one', 'gate:two', 'pr']);
    expect(env.gateHeads).toEqual([head()]);
    expect(contains(main, head())).toBe(true);
    expect(published()).toBe(head());
  });

  it('pushes nothing when a contract check fails, and a plain push still works (ac3)', async () => {
    moveMain('src/other.ts', 'main\n');
    env.red = ['two'];
    const before = published();

    await doneCommand(ISSUE);

    expect(env.exitCodes).toEqual([1]);
    expect(env.events).not.toContain('pr');
    expect(output()).toContain('Contract gate failed: two');
    expect(output()).toContain('The branch was updated in the workspace and nothing was pushed. Commit the fix, then run pan done PAN-1 again.');
    expect(output()).not.toContain('Resolve uncommitted changes');
    expect(published()).toBe(before);

    git(env.workspace, 'push', '-q', 'origin', BRANCH);
    expect(published()).toBe(head());
  });

  it('runs no check again on the same tree, and every check after a new commit or a moved target', async () => {
    mkdirSync(join(env.workspace, '.overdeck'));
    const run = async () => { env.events = []; await doneCommand(ISSUE); return env.events; };

    expect(await run()).toEqual(['preflight', 'gate:one', 'gate:two', 'pr']);
    expect(await run()).toEqual(['preflight', 'pr']);
    expect(output()).toContain('Already passed for this tree, not run again: one (');
    commit(env.workspace, 'src/more.ts', 'more\n');
    expect(await run()).toEqual(['preflight', 'gate:one', 'gate:two', 'pr']);
    moveMain('src/other.ts', 'main\n');
    expect(await run()).toEqual(['preflight', 'gate:one', 'gate:two', 'pr']);
    expect(env.exitCodes).toEqual([]);
  });

  it('refuses to push a commit made while the checks ran', async () => {
    env.duringGates = () => { commit(env.workspace, 'src/late.ts', 'late\n'); };
    const before = published();

    await doneCommand(ISSUE);

    expect(env.exitCodes).toEqual([1]);
    expect(output()).toContain('The workspace got a new commit meanwhile');
    expect(published()).toBe(before);
  });

  it('installs before the first check when the update changed a lockfile (ac4)', async () => {
    moveMain('bun.lock', 'main\n');

    await doneCommand(ISSUE);

    expect(env.events).toEqual(['preflight', 'install', 'gate:one', 'gate:two', 'pr']);
  });

  it('starts no check with --force, and updates and pushes (ac5)', async () => {
    const main = moveMain('bun.lock', 'main\n');

    await doneCommand(ISSUE, { force: true });

    expect(env.events).toEqual(['pr']);
    expect(contains(main, published())).toBe(true);
  });

  it('starts no probe with --force: the update itself reports the conflict (ac5)', async () => {
    moveMain('src/shared.ts', 'main\n');
    const before = head();

    await doneCommand(ISSUE, { force: true });

    expect(env.exitCodes).toEqual([1]);
    expect(output()).toContain('✖ PAN-1 conflicts with origin/main. No contract check ran.\n');
    expect(output()).toContain('  - src/shared.ts');
    expect([head(), published()]).toEqual([before, before]);
  });

  it('checks an operator-push branch as committed and records the wait (ac5)', async () => {
    env.policy = 'operator';
    moveMain('src/shared.ts', 'main\n');
    const before = published();
    const local = commit(env.workspace, 'src/more.ts', 'more\n');

    await doneCommand(ISSUE);

    expect(env.exitCodes).toEqual([0]);
    expect(env.events).toEqual(['preflight', 'gate:one', 'gate:two']);
    expect(env.gateHeads).toEqual([local]);
    expect(readPipelineJournal(env.workspace).map((entry) => entry.type)).toContain('operator.push-requested');
    expect(published()).toBe(before);
  });

  it('stops an operator-push issue on a red contract check', async () => {
    env.policy = 'operator';
    env.red = ['one'];

    await doneCommand(ISSUE);

    expect(env.exitCodes).toEqual([1]);
    expect(output()).toContain('Commit the fix, then run pan done PAN-1 again.');
    expect(output()).not.toContain('The branch was updated');
    expect(readPipelineJournal(env.workspace)).toEqual([]);
  });
});
