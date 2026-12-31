/**
 * PAN-8202: `pan start --dry-run` on a real local-only git project (`push_policy: never`)
 * prints the path, branch, base and agent, and leaves every file as it was.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spinner = vi.hoisted(() => {
  const mock = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  mock.start.mockReturnValue(mock);
  return mock;
});
vi.mock('ora', () => ({ default: () => spinner }));

let root: string;
let project: string;
let home: string;
let printed: string[];

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
const commit = (cwd: string, message: string) => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message);
};

/** Every entry below `dir` with a hash of its bytes. */
function snapshot(dir: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {};
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) Object.assign(found, { [`${prefix}${name}/`]: 'dir' }, snapshot(path, `${prefix}${name}/`));
    else found[`${prefix}${name}`] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return found;
}
const everything = () => ({
  project: snapshot(project),
  agents: snapshot(join(home, 'agents')),
  refs: git(project, 'for-each-ref'),
  worktrees: git(project, 'worktree', 'list', '--porcelain'),
});

async function preview(options: Record<string, unknown> = {}): Promise<string> {
  printed.length = 0;
  spinner.info.mockClear();
  const { issueCommand } = await import('../start.js');
  await issueCommand('LOC-7', { model: '', local: true, dryRun: true, ...options } as never)
    .catch((error: Error) => { printed.push(error.message); });
  return [...spinner.info.mock.calls.map(([line]) => String(line)), ...printed].join('\n');
}

function writePlan(checkout: string): void {
  mkdirSync(join(checkout, '.pan', 'specs'), { recursive: true });
  writeFileSync(join(checkout, '.pan', 'specs', '2026-12-30-LOC-7-fix-it.xbrief.json'), JSON.stringify({
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'loc-7', title: 'Fix it', status: 'proposed', items: [{ id: 'one', title: 'One', status: 'pending' }] },
  }));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'preview-predict-')));
  project = join(root, 'project');
  home = join(root, 'home');
  printed = [];
  mkdirSync(project);
  mkdirSync(home);
  writeFileSync(join(home, 'projects.yaml'), [
    'projects:', '  local:', '    name: Local', `    path: ${project}`, '    issue_prefix: LOC',
    '    push_policy: never', '    workspace:', '      type: monorepo', '      default_branch: main', '',
  ].join('\n'));
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, 'a.txt'), 'one\n');
  commit(project, 'init');
  vi.resetModules();
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_AGENT_STARTED_BY', '');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in this test'); }));
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`__exit__:${code}`); }) as never);
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')); });
  }
  vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => { printed.push(String(text)); return true; }) as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe('pan start --dry-run (PAN-8202)', () => {
  it.each([['planned', true], ['unplanned', false]])('prints path, branch and agent for a %s issue and creates no workspaces directory (ac1)', async (_name, planned) => {
    if (planned) {
      writePlan(project);
      commit(project, 'plan');
    }
    const before = everything();
    const output = await preview();
    expect(output).toContain(planned ? 'Would start the work agent for LOC-7 from its plan' : 'Would start auto planning session for LOC-7');
    expect(output).toContain('Agent ID:   agent-loc-7');
    expect(output).toContain(`Workspace:  ${join(project, 'workspaces', 'feature-loc-7')} (would create)`);
    expect(output).toContain('Branch:     feature/loc-7 (would create)');
    expect(output).toContain(`Base:       the local branch main at ${git(project, 'rev-parse', '--short', 'main')}`);
    expect(output).not.toContain('__exit__');
    expect(existsSync(join(project, 'workspaces'))).toBe(false);
    expect(everything()).toEqual(before);
  });

  it('changes nothing on a second preview, and the start after it uses the current base (ac2)', async () => {
    writePlan(project);
    commit(project, 'plan');
    mkdirSync(join(home, 'agents', 'agent-loc-9'), { recursive: true });
    writeFileSync(join(home, 'agents', 'agent-loc-9', 'state.json'), '{"id":"agent-loc-9"}');
    const before = everything();
    const first = await preview();
    expect(await preview()).toBe(first);
    expect(everything()).toEqual(before);

    writeFileSync(join(project, 'a.txt'), 'two\n');
    commit(project, 'main moves on');
    const main = git(project, 'rev-parse', 'main');
    expect(await preview()).toContain(`the local branch main at ${git(project, 'rev-parse', '--short', main)}`);
    const { createWorktree } = await import('../../../lib/workspace-manager/worktree-ops.js');
    const workspace = join(project, 'workspaces', 'feature-loc-7');
    expect(await createWorktree(project, workspace, 'feature/loc-7', 'main')).toMatchObject({ success: true });
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(main);
  });

  it('says that it would reuse a workspace and its branch', async () => {
    writePlan(project);
    commit(project, 'plan');
    const workspace = join(project, 'workspaces', 'feature-loc-7');
    git(project, 'worktree', 'add', '-q', '-b', 'feature/loc-7', workspace);
    const before = everything();
    const output = await preview();
    expect(output).toContain(`Workspace:  ${workspace} (would reuse)`);
    expect(output).toContain('Branch:     feature/loc-7 (would reuse)');
    expect(output).toContain('Tasks:      1 checklist items');
    expect(everything()).toEqual(before);
  });

  it('names a branch without a workspace as one it would reuse', async () => {
    git(project, 'branch', 'feature/loc-7');
    const output = await preview();
    expect(output).toContain('(would create)');
    expect(output).toContain('Branch:     feature/loc-7 (would reuse)');
  });

  it('explains a workspace that a start would refuse, exits 1 and leaves it on its branch', async () => {
    writePlan(project);
    commit(project, 'plan');
    const workspace = join(project, 'workspaces', 'feature-loc-7');
    git(project, 'worktree', 'add', '-q', '--detach', workspace);
    const before = everything();
    const output = await preview();
    expect(output).toContain('This start would refuse: Workspace is on an unknown branch.');
    expect(output).toContain('__exit__:1');
    expect(everything()).toEqual(before);
  });
});
