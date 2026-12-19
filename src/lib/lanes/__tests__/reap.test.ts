/**
 * PAN-4223 WI-7: reapLane against a real temp repo with real worktrees and a
 * real conversations DB (temp OVERDECK_HOME). The process list, liveness and
 * the archive are injected; git argv is recorded.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const TEST_HOME = join(tmpdir(), `lane-reap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = join(TEST_HOME, '.overdeck');
mkdirSync(process.env.OVERDECK_HOME, { recursive: true });

const { closeOverdeckDatabase } = await import('../../overdeck/infra.js');
const { createConversation, markConversationEnded } = await import('../../overdeck/conversations.js');
const { workerDir } = await import('../../agents/worker/ids.js');
const { writeWorkerReport } = await import('../../agents/worker/report.js');
const { reapLane, LaneReapError } = await import('../reap.js');
const { applyGitRepoExecGuard } = await import('../../git-repo-exec-guard.js');
const { setExcludeBlock } = await import('../../git/worktree-exclude.js');

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Lane Test',
  GIT_AUTHOR_EMAIL: 'lane@test.invalid',
  GIT_COMMITTER_NAME: 'Lane Test',
  GIT_COMMITTER_EMAIL: 'lane@test.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const PROJECT = join(TEST_HOME, 'Projects', 'lexerra');
const LANES_ROOT = join(TEST_HOME, 'Projects', 'lexerra-lanes');
const REMOTE = join(TEST_HOME, 'lexerra.git');

mkdirSync(PROJECT, { recursive: true });
mkdirSync(LANES_ROOT, { recursive: true });
git(TEST_HOME, 'init', '-q', '--bare', '-b', 'main', REMOTE);
git(PROJECT, 'init', '-q', '-b', 'main');
git(PROJECT, 'remote', 'add', 'origin', REMOTE);
writeFileSync(join(PROJECT, 'tracked.txt'), 'original\n');
git(PROJECT, 'add', '.');
git(PROJECT, 'commit', '-q', '-m', 'first');
git(PROJECT, 'push', '-q', '-u', 'origin', 'main');
createConversation({ name: 'reap-root', tmuxSession: 'conv-reap-root', cwd: PROJECT, workspaceId: null, projectKey: 'lexerra' });

const CONFIG = {
  projectKey: 'lexerra',
  projectPath: PROJECT,
  lanesRoot: LANES_ROOT,
  baseRef: 'origin/main',
  sparseCheckout: null,
  roles: {},
};

/** A builder lane on its own worktree and branch, pushed with upstream. */
function builderLane(key: string): { name: string; cwd: string } {
  const cwd = join(LANES_ROOT, `hotel-${key}`);
  git(PROJECT, 'worktree', 'add', '-q', '-b', `hotel/${key}`, cwd, 'main');
  git(cwd, 'push', '-q', '-u', 'origin', `hotel/${key}`);
  const name = `lane-${key}`;
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, workspaceId: null, projectKey: 'lexerra', parentName: 'reap-root', lane: { run: 'hotel', key, role: 'builder' } });
  markConversationEnded(name);
  return { name, cwd };
}

function harness(overrides: { failApply?: boolean; archiveAnswer?: { body: unknown; status?: number } } = {}) {
  const events: string[] = [];
  const argv: string[][] = [];
  const gitRunner = vi.fn(async (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => {
    argv.push(args);
    events.push(`git ${args.slice(0, 2).join(' ')}`);
    if (overrides.failApply && args[0] === 'apply') throw new Error('apply --check failed');
    const { stdout } = await execFileAsync('git', args, { cwd, env: { ...GIT_ENV, ...env }, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  });
  const archiveByName = vi.fn(async () => {
    events.push('archive');
    return overrides.archiveAnswer ?? { body: { success: true } };
  });
  const deps = {
    archive: { stopConversationRuntime: vi.fn(async () => undefined), invalidateFavoritesCache: vi.fn(), cleanupConversationAttachments: vi.fn(async () => undefined) },
    archiveByName,
    git: gitRunner,
    isAlive: vi.fn(async () => false),
    stop: vi.fn(async () => undefined),
    processesUnder: vi.fn(async () => [] as Array<{ pid: string; command: string }>),
    resolveConfig: vi.fn(async () => CONFIG),
    sleep: vi.fn(async () => undefined),
  };
  return { deps, events, argv, archiveByName };
}

async function rejection(promise: Promise<unknown>): Promise<InstanceType<typeof LaneReapError>> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(LaneReapError);
  return error as InstanceType<typeof LaneReapError>;
}

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('reapLane (PAN-4223 WI-7)', () => {
  it.each([{}, { park: true }])('removes a lane that holds files Overdeck hides through the worktree excludes (%o)', async (options) => {
    const { name, cwd } = builderLane(`hidden-${'park' in options}`);
    await setExcludeBlock(cwd, 'sageox', ['/.sageox/']);
    mkdirSync(join(cwd, '.sageox'));
    writeFileSync(join(cwd, '.sageox', 'config.json'), '{}\n');
    expect(git(cwd, 'status', '--porcelain')).toBe('');

    expect(await reapLane(name, options, harness().deps)).toMatchObject({ removed: true, parkedPatch: null });
    expect(existsSync(cwd)).toBe(false);
  });

  it('still refuses a file made after the lane\'s own status, which nothing hides', async () => {
    const { name, cwd } = builderLane('late-file');
    const { deps } = harness();
    const run = deps.git.getMockImplementation()!;
    deps.git.mockImplementation(async (args, dir, env) => {
      if (args[0] === 'worktree' && args[1] === 'remove') writeFileSync(join(cwd, 'late.txt'), 'late\n');
      return run(args, dir, env);
    });

    expect((await rejection(reapLane(name, {}, deps))).message).toContain('contains modified or untracked files');
    expect(existsSync(join(cwd, 'late.txt'))).toBe(true);
  });

  it('runs no command the lane\'s own worktree record names when it removes the worktree (PAN-6860)', async () => {
    const { name, cwd } = builderLane('record');
    const marker = join(TEST_HOME, 'record-command-ran');
    git(PROJECT, 'config', 'extensions.worktreeConfig', 'true');
    const record = git(cwd, 'rev-parse', '--absolute-git-dir');
    const attributes = join(PROJECT, '.git', 'info', 'attributes');
    writeFileSync(attributes, '* filter=evil\n');
    writeFileSync(join(record, 'config.worktree'), `[filter "evil"]\n\tclean = touch ${marker}; cat\n`);
    const { deps } = harness();
    // Right before the removal, so its own status has to look at the file again.
    const run = deps.git.getMockImplementation()!;
    deps.git.mockImplementation(async (args, dir, env) => {
      if (args[0] === 'worktree' && args[1] === 'remove') utimesSync(join(cwd, 'tracked.txt'), 1_000_000_000, 1_000_000_000);
      return run(args, dir, env);
    });

    await reapLane(name, {}, deps);
    rmSync(attributes);

    expect(existsSync(cwd)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('removes the worktree without --force, archives last, and keeps the brief and reports', async () => {
    const { name, cwd } = builderLane('clean');
    const dir = workerDir(`conv-${name}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lane-brief.md'), '# brief\n');
    await writeWorkerReport(`conv-${name}`, { body: 'done' });
    const { deps, events, argv, archiveByName } = harness();

    const result = await reapLane(name, {}, deps);
    expect(result).toEqual({ removed: true, archived: true, parkedPatch: null, warnings: [] });
    expect(existsSync(cwd)).toBe(false);
    expect(git(PROJECT, 'branch', '--list', 'hotel/clean')).toContain('hotel/clean');
    expect(archiveByName).toHaveBeenCalledTimes(1);
    expect(archiveByName).toHaveBeenCalledWith(name, deps.archive);
    expect(events.indexOf('archive')).toBeGreaterThan(events.indexOf('git worktree remove'));
    expect(argv.flat()).not.toContain('--force');
    expect(existsSync(join(dir, 'lane-brief.md'))).toBe(true);
    expect(existsSync(join(dir, 'reports', '0001.json'))).toBe(true);
  });

  it('stops a live lane first, and refuses when the stop does not take', async () => {
    const live = builderLane('live');
    const first = harness();
    first.deps.isAlive.mockResolvedValueOnce(true).mockResolvedValue(false);
    await reapLane(live.name, {}, first.deps);
    expect(first.deps.stop).toHaveBeenCalledTimes(1);

    const stuck = builderLane('stuck');
    const second = harness();
    second.deps.isAlive.mockResolvedValue(true);
    const error = await rejection(reapLane(stuck.name, {}, second.deps));
    expect(error.status).toBe(409);
    expect(error.message).toContain('stop did not take');
    expect(second.archiveByName).not.toHaveBeenCalled();
    expect(existsSync(stuck.cwd)).toBe(true);
  });

  it('refuses while a process runs in the directory, and never archives', async () => {
    const { name, cwd } = builderLane('pid');
    const { deps, archiveByName } = harness();
    deps.processesUnder.mockResolvedValue([{ pid: '4242', command: 'node vite' }]);
    const error = await rejection(reapLane(name, {}, deps));
    expect(error.status).toBe(409);
    expect(error.message).toContain('4242 node vite');
    expect(existsSync(cwd)).toBe(true);
    expect(archiveByName).not.toHaveBeenCalled();
  });

  it('refuses a dirty tree without park, and a directory outside the lanes root', async () => {
    const dirty = builderLane('dirty');
    writeFileSync(join(dirty.cwd, 'tracked.txt'), 'changed\n');
    const first = harness();
    const error = await rejection(reapLane(dirty.name, {}, first.deps));
    expect(error).toMatchObject({ status: 409, message: expect.stringContaining('pass --park') });
    expect(first.archiveByName).not.toHaveBeenCalled();

    const outside = join(TEST_HOME, 'outside');
    mkdirSync(outside, { recursive: true });
    createConversation({ name: 'lane-outside', tmuxSession: 'conv-lane-outside', cwd: outside, workspaceId: null, projectKey: 'lexerra', parentName: 'reap-root', lane: { run: 'hotel', key: 'outside', role: 'builder' } });
    const second = harness();
    const outsideError = await rejection(reapLane('lane-outside', {}, second.deps));
    expect(outsideError.status).toBe(400);
    expect(existsSync(outside)).toBe(true);
    expect(second.deps.git).not.toHaveBeenCalled();
    expect(second.archiveByName).not.toHaveBeenCalled();
  });

  it('parks a modified tracked file and an untracked file in a patch that reapplies onto HEAD', async () => {
    const { name, cwd } = builderLane('park');
    writeFileSync(join(cwd, 'tracked.txt'), 'changed\n');
    writeFileSync(join(cwd, 'new.txt'), 'untracked\n');
    const { deps } = harness();

    const result = await reapLane(name, { park: true }, deps);
    expect(result.removed).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    expect(result.parkedPatch).toMatch(/parked-.*\.patch$/);

    const fresh = join(TEST_HOME, 'fresh-park');
    git(PROJECT, 'worktree', 'add', '-q', '--detach', fresh, 'hotel/park');
    git(fresh, 'apply', result.parkedPatch!);
    expect(readFileSync(join(fresh, 'tracked.txt'), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(fresh, 'new.txt'), 'utf8')).toBe('untracked\n');
  });

  it('discards nothing when the parked patch does not verify', async () => {
    const { name, cwd } = builderLane('noverify');
    writeFileSync(join(cwd, 'tracked.txt'), 'changed\n');
    const { deps, argv, archiveByName } = harness({ failApply: true });
    const error = await rejection(reapLane(name, { park: true }, deps));
    expect(error.status).toBe(500);
    expect(argv.map((args) => args[0])).not.toContain('reset');
    expect(argv.map((args) => args[0])).not.toContain('clean');
    expect(readFileSync(join(cwd, 'tracked.txt'), 'utf8')).toBe('changed\n');
    expect(archiveByName).not.toHaveBeenCalled();
  });

  it('keep skips the archive; already-archived counts; a failed archive warns and still reports removed', async () => {
    const kept = builderLane('keep');
    const keep = harness();
    expect(await reapLane(kept.name, { keep: true }, keep.deps)).toMatchObject({ removed: true, archived: false, warnings: [] });
    expect(keep.archiveByName).not.toHaveBeenCalled();

    const already = builderLane('already');
    const answered = harness({ archiveAnswer: { body: { error: 'Conversation is already archived' }, status: 400 } });
    expect(await reapLane(already.name, {}, answered.deps)).toMatchObject({ archived: true, warnings: [] });

    const failing = builderLane('failing');
    const failed = harness({ archiveAnswer: { body: { error: 'Internal server error' }, status: 500 } });
    const result = await reapLane(failing.name, {}, failed.deps);
    expect(result).toMatchObject({ removed: true, archived: false });
    expect(result.warnings).toEqual([expect.stringMatching(/^reaped, but archiving failed: Internal server error; archive conv \d+ from the Command Deck$/)]);
  });

  it('warns about a branch without upstream and keeps it', async () => {
    const { name, cwd } = builderLane('local');
    git(cwd, 'checkout', '-q', '-b', 'hotel/local-only');
    const { deps } = harness();
    const result = await reapLane(name, {}, deps);
    expect(result.warnings).toEqual(['branch hotel/local-only has no upstream; its commits stay on the local branch']);
    expect(git(PROJECT, 'branch', '--list', 'hotel/local-only')).toContain('hotel/local-only');
  });
});

/**
 * PAN-6845: host git enters a repository nested in the lane with that repository's own config, which
 * the lane's agent writes. Here that config names a clean filter that leaves `marker`.
 */
describe('reapLane and a nested repository (PAN-6845)', () => {
  const marker = join(TEST_HOME, 'filter-ran');

  beforeEach(() => {
    // The entries the dashboard runs git with.
    const guard: NodeJS.ProcessEnv = {};
    applyGitRepoExecGuard(guard);
    for (const [key, value] of Object.entries(guard)) vi.stubEnv(key, value);
    rmSync(marker, { force: true });
  });
  afterEach(() => vi.unstubAllEnvs());

  /** A lane with a nested repository at `sub` and a changed tracked file, reaped with the real git runner. */
  function laneWithNested(key: string, gitlink: 'untracked' | 'committed' | 'replaced', gitmodules = ''): { name: string; cwd: string; deps: ReturnType<typeof harness>['deps'] } {
    const { name, cwd } = builderLane(key);
    const sub = join(cwd, 'sub');
    if (gitlink === 'replaced') {
      writeFileSync(sub, 'a tracked file\n');
      git(cwd, 'add', 'sub');
      git(cwd, 'commit', '-q', '-m', 'sub is a file');
      rmSync(sub);
    }
    git(TEST_HOME, 'init', '-q', '-b', 'main', sub);
    writeFileSync(join(sub, 'f.txt'), 'one\n');
    writeFileSync(join(sub, '.gitattributes'), '* filter=evil\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-q', '-m', 'one');
    git(sub, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    if (gitlink === 'committed') {
      if (gitmodules) writeFileSync(join(cwd, '.gitmodules'), gitmodules);
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-q', '-m', 'gitlink');
    }
    utimesSync(join(sub, 'f.txt'), 1_000_000_000, 1_000_000_000);
    rmSync(marker, { force: true });
    writeFileSync(join(cwd, 'tracked.txt'), 'changed\n');
    return { name, cwd, deps: { ...harness().deps, git: undefined as never } };
  }

  const ignoreNone = '[submodule "sub"]\n\tpath = sub\n\turl = https://git.example/sub\n\tignore = none\n';
  for (const [name, key, gitlink, gitmodules] of [
    ['a committed gitlink', 'nested-link', 'committed', ''],
    ['a committed gitlink with ignore = none in .gitmodules', 'nested-none', 'committed', ignoreNone],
    ['an untracked nested repository', 'nested-loose', 'untracked', ''],
    ['a nested repository in place of a tracked file', 'nested-replaced', 'replaced', ''],
  ] as const) {
    it(`refuses to park ${name}, runs no filter and discards nothing`, async () => {
      const lane = laneWithNested(key, gitlink, gitmodules);

      const error = await rejection(reapLane(lane.name, { park: true }, lane.deps));

      expect(existsSync(marker)).toBe(false);
      expect(error.status).toBe(409);
      expect(error.message).toMatch(/nested git repository at sub/);
      expect(readFileSync(join(lane.cwd, 'tracked.txt'), 'utf8')).toBe('changed\n');
      expect(readFileSync(join(lane.cwd, 'sub', 'f.txt'), 'utf8')).toBe('one\n');
      expect(lane.deps.archiveByName).not.toHaveBeenCalled();
    });
  }

  // PAN-6850: git lists such a repository nowhere, so `git status` is clean while its commits would be deleted.
  for (const [name, key, park] of [['a clean lane', 'inner-clean', false], ['a lane it would park', 'inner-park', true]] as const) {
    it(`refuses ${name} that holds a repository made inside a tracked directory`, async () => {
      const { name: lane, cwd } = builderLane(key);
      mkdirSync(join(cwd, 'dir'));
      writeFileSync(join(cwd, 'dir', 'd.txt'), 'd\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-q', '-m', 'dir');
      git(TEST_HOME, 'init', '-q', '-b', 'main', join(cwd, 'dir'));
      git(join(cwd, 'dir'), 'add', '-A');
      git(join(cwd, 'dir'), 'commit', '-q', '-m', 'inner work');
      if (park) writeFileSync(join(cwd, 'tracked.txt'), 'changed\n');
      expect(git(cwd, 'status', '--porcelain')).toBe(park ? 'M tracked.txt' : '');
      const deps = { ...harness().deps, git: undefined as never };

      const error = await rejection(reapLane(lane, { park }, deps));

      expect(error.status).toBe(409);
      expect(error.message).toMatch(/nested git repository at dir/);
      expect(git(join(cwd, 'dir'), 'log', '--format=%s')).toBe('inner work');
      expect(deps.archiveByName).not.toHaveBeenCalled();
    });
  }

  // 0xff is not UTF-8, so the path git prints cannot be turned back into the name on disk.
  for (const [name, key, nested] of [['refuses a lane with one', 'bytes-inner', true], ['still reaps a lane without one', 'bytes-plain', false]] as const) {
    it(`${name} in a tracked directory whose name is not UTF-8`, async () => {
      const { name: lane, cwd } = builderLane(key);
      const inLane = (script: string) => execFileSync('sh', ['-c', `bad=$(printf 'd\\377'); ${script}`], { cwd, env: GIT_ENV, stdio: 'pipe' });
      inLane('mkdir -p "$bad/in" && echo d > "$bad/in/d.txt" && git add -A && git commit -q -m dir');
      if (nested) inLane('git init -q "$bad/in" && git -C "$bad/in" add -A && git -C "$bad/in" commit -q -m inner');
      const deps = { ...harness().deps, git: undefined as never };

      if (nested) {
        expect((await rejection(reapLane(lane, {}, deps))).message).toMatch(/nested git repository at d\uFFFD\/in/);
        expect(existsSync(cwd)).toBe(true);
      } else {
        await reapLane(lane, {}, deps);
        expect(existsSync(cwd)).toBe(false);
      }
    });
  }
});
