/**
 * A throwaway local-only git project (`push_policy: never`) and Overdeck home for the
 * `pan start --dry-run` tests (PAN-8202), with a snapshot of everything a start could change.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

export function commit(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message);
}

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

export interface PreviewProject {
  project: string;
  home: string;
  /** Where the workspace of LOC-7 is, or would be. */
  workspace: string;
  /** Commit a finished plan for LOC-7 on main. */
  plan(): void;
  /** Write the state of the work agent of LOC-7. */
  agent(state: Record<string, unknown>): void;
  everything(): unknown;
  remove(): void;
}

export function previewProject(): PreviewProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'start-preview-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const workspace = join(project, 'workspaces', 'feature-loc-7');
  mkdirSync(project);
  mkdirSync(home);
  writeFileSync(join(home, 'projects.yaml'), [
    'projects:', '  local:', '    name: Local', `    path: ${project}`, '    issue_prefix: LOC',
    '    push_policy: never', '    workspace:', '      type: monorepo', '      default_branch: main', '',
  ].join('\n'));
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, 'a.txt'), 'one\n');
  commit(project, 'init');
  return {
    project,
    home,
    workspace,
    plan: () => {
      mkdirSync(join(project, '.pan', 'specs'), { recursive: true });
      writeFileSync(join(project, '.pan', 'specs', '2026-12-30-LOC-7-fix-it.xbrief.json'), JSON.stringify({
        xBRIEFInfo: { version: '0.8' },
        plan: { id: 'loc-7', title: 'Fix it', status: 'proposed', items: [{ id: 'one', title: 'One', status: 'pending' }] },
      }));
      commit(project, 'plan');
    },
    agent: (state) => {
      const dir = join(home, 'agents', 'agent-loc-7');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state.json'), JSON.stringify({
        id: 'agent-loc-7', issueId: 'LOC-7', role: 'work', harness: 'claude-code', model: 'claude-opus-5-6',
        workspace, startedAt: '2026-12-30T00:00:00.000Z', ...state,
      }));
    },
    everything: () => ({
      project: snapshot(project),
      agents: snapshot(join(home, 'agents')),
      refs: git(project, 'for-each-ref'),
      worktrees: git(project, 'worktree', 'list', '--porcelain'),
    }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
