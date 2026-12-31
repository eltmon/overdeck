/**
 * PAN-8202: `pan start --dry-run` on a real local-only git project (`push_policy: never`)
 * prints the path, branch, base and agent, and leaves every file as it was.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commit, git, previewProject, type PreviewProject } from './preview-project.js';

const spinner = vi.hoisted(() => {
  const mock = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  mock.start.mockReturnValue(mock);
  return mock;
});
vi.mock('ora', () => ({ default: () => spinner }));

let p: PreviewProject;
let printed: string[];

async function preview(options: Record<string, unknown> = {}): Promise<string> {
  printed.length = 0;
  spinner.info.mockClear();
  const { issueCommand } = await import('../start.js');
  await issueCommand('LOC-7', { model: '', local: true, dryRun: true, ...options } as never)
    .catch((error: Error) => { printed.push(error.message); });
  return [...spinner.info.mock.calls.map(([line]) => String(line)), ...printed].join('\n');
}

beforeEach(() => {
  p = previewProject();
  printed = [];
  vi.resetModules();
  vi.stubEnv('OVERDECK_HOME', p.home);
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
  p.remove();
});

describe('pan start --dry-run (PAN-8202)', () => {
  it.each([['planned', true], ['unplanned', false]])('prints path, branch and agent for a %s issue and creates no workspaces directory (ac1)', async (_name, planned) => {
    if (planned) {
      p.plan();
    }
    const before = p.everything();
    const output = await preview();
    expect(output).toContain(planned ? 'Would start the work agent for LOC-7 from its plan' : 'Would start auto planning session for LOC-7');
    expect(output).toContain('Agent ID:   agent-loc-7');
    expect(output).toContain(`Workspace:  ${p.workspace} (would create)`);
    expect(output).toContain('Branch:     feature/loc-7 (would create)');
    expect(output).toContain(`Base:       the local branch main at ${git(p.project, 'rev-parse', '--short', 'main')}`);
    expect(output).not.toContain('__exit__');
    expect(existsSync(join(p.project, 'workspaces'))).toBe(false);
    expect(p.everything()).toEqual(before);
  });

  it('changes nothing on a second preview, and the start after it uses the current base (ac2)', async () => {
    p.plan();
    mkdirSync(join(p.home, 'agents', 'agent-loc-9'), { recursive: true });
    writeFileSync(join(p.home, 'agents', 'agent-loc-9', 'state.json'), '{"id":"agent-loc-9"}');
    const before = p.everything();
    const first = await preview();
    expect(await preview()).toBe(first);
    expect(p.everything()).toEqual(before);

    writeFileSync(join(p.project, 'a.txt'), 'two\n');
    commit(p.project, 'main moves on');
    const main = git(p.project, 'rev-parse', 'main');
    expect(await preview()).toContain(`the local branch main at ${git(p.project, 'rev-parse', '--short', main)}`);
    const { createWorktree } = await import('../../../lib/workspace-manager/worktree-ops.js');
    expect(await createWorktree(p.project, p.workspace, 'feature/loc-7', 'main')).toMatchObject({ success: true });
    expect(git(p.workspace, 'rev-parse', 'HEAD')).toBe(main);
  });

  it('says that it would reuse a workspace and its branch', async () => {
    p.plan();
    git(p.project, 'worktree', 'add', '-q', '-b', 'feature/loc-7', p.workspace);
    const before = p.everything();
    const output = await preview();
    expect(output).toContain(`Workspace:  ${p.workspace} (would reuse)`);
    expect(output).toContain('Branch:     feature/loc-7 (would reuse)');
    expect(output).toContain('Tasks:      1 checklist items');
    expect(p.everything()).toEqual(before);
  });

  it('names a branch without a workspace as one it would reuse', async () => {
    git(p.project, 'branch', 'feature/loc-7');
    const output = await preview();
    expect(output).toContain('(would create)');
    expect(output).toContain('Branch:     feature/loc-7 (would reuse)');
  });

  it('explains a workspace that a start would refuse, exits 1 and leaves it on its branch', async () => {
    p.plan();
    git(p.project, 'worktree', 'add', '-q', '--detach', p.workspace);
    const before = p.everything();
    const output = await preview();
    expect(output).toContain('This start would refuse: Workspace is on an unknown branch.');
    expect(output).toContain('__exit__:1');
    expect(p.everything()).toEqual(before);
  });

  it('would make the worktree around a folder that holds only the plan files (PAN-8091)', async () => {
    mkdirSync(join(p.workspace, '.pan', 'specs'), { recursive: true });
    const before = p.everything();
    const output = await preview();
    expect(output).toContain(`Workspace:  ${p.workspace} (would finish its setup)`);
    expect(output).toContain('Branch:     feature/loc-7 (would create)');
    expect(output).not.toContain('This start would refuse');
    expect(p.everything()).toEqual(before);
  });

  it('refuses a folder without Git, as the start does (PAN-8091)', async () => {
    rmSync(join(p.project, '.git'), { recursive: true });
    const output = await preview();
    expect(output).toContain('Local is a folder without Git. Planning and conversations work here. Building needs a Git repository.');
    expect(output).toContain('__exit__:1');
    expect(existsSync(join(p.project, 'workspaces'))).toBe(false);
  });
});
