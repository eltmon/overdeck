/**
 * PAN-8090: a project whose tickets are in a repository of their own, with real git. The code has a bare origin, the
 * registered checkout is in projects.yaml of this Vitest worker's own home, and the ticket has a workspace.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../src/lib/projects.js';
import { writeTicketsMark } from '../../src/lib/projects/tickets-mark.js';
import { localPlanDir } from '../../src/lib/xbrief/local-plan-store.js';

export const TICKET = {
  title: 'Quokka ledger loses the seventh entry',
  body: 'When a person opens the marmalade drawer on a rainy Tuesday the ledger forgets one line.\n\nExpected: nothing is lost.',
  comments: [{ body: 'My neighbour Zebulon saw the very same thing happen in their own kitchen last week.', createdAt: '2020-01-01T00:00:00Z' }],
};
/** What `gh issue view --json title,body,comments` prints. */
export const ticketJson = (extra: Partial<typeof TICKET> = {}): string => JSON.stringify({ ...TICKET, ...extra });

export interface PrivateTicketRepo {
  readonly id: string;
  readonly root: string;
  readonly origin: string;
  readonly source: string;
  readonly workspace: string;
  readonly branch: string;
  git(cwd: string, ...args: string[]): string;
  /** Commits `files` in the workspace and returns the commit. */
  commit(message: string, files?: Record<string, string>): string;
  /** A commit on origin's main that the workspace does not have. */
  mainMovesOn(): void;
  /** The commit of the ticket's branch on origin, or null. */
  published(): string | null;
  register(extra?: Partial<ProjectConfig>): void;
  remove(): void;
}

export function privateTicketRepo(id = 'ABC-12'): PrivateTicketRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'private-ticket-')));
  const [origin, source] = [join(root, 'origin.git'), join(root, 'app')];
  const branch = `feature/${id.toLowerCase()}`;
  const workspace = join(source, 'workspaces', `feature-${id.toLowerCase()}`);
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (dir: string, files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
  };
  const register = (extra: Partial<ProjectConfig> = {}): void => {
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    saveProjectsConfig({ projects: { app: { name: 'App', path: source, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/hidden-tickets', ...extra } } });
  };

  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', source);
  // For the merges and rebases that Overdeck makes itself.
  git(source, 'config', 'user.email', 'a@b');
  git(source, 'config', 'user.name', 'n');
  write(source, { 'README.md': 'seed\n', '.gitignore': 'workspaces/\n' });
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'seed');
  git(source, 'remote', 'add', 'origin', origin);
  git(source, 'push', '-q', 'origin', 'main');
  git(source, 'worktree', 'add', '-q', '-b', branch, workspace, 'main');
  register();
  writeTicketsMark(workspace, 'o/hidden-tickets');

  return {
    id, root, origin, source, workspace, branch, git, register,
    commit(message, files = { [`src/file-${Date.now()}-${Math.random()}.ts`]: 'export const one = 1;\n' }) {
      write(workspace, files);
      git(workspace, 'add', '-f', '--', ...Object.keys(files));
      git(workspace, 'commit', '-q', '-m', message);
      return git(workspace, 'rev-parse', 'HEAD');
    },
    mainMovesOn() {
      const other = join(root, 'other');
      if (!existsSync(other)) git(root, 'clone', '-q', origin, other);
      write(other, { [`main-${Date.now()}.txt`]: `${'main '.repeat(20)}\n` });
      git(other, 'add', '-A');
      git(other, 'commit', '-q', '-m', 'main moves on');
      git(other, 'push', '-q', 'origin', 'HEAD:main');
    },
    published() {
      try {
        return git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
      } catch {
        return null;
      }
    },
    remove() {
      rmSync(PROJECTS_CONFIG_FILE, { force: true });
      rmSync(localPlanDir(id), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}
