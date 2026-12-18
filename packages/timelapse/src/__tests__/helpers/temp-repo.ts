import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * A throwaway git repository for builder tests. Every git call gets a
 * hermetic environment: a fixed identity, no global or system config, and
 * none of the variables (GIT_DIR, ...) that could point it at the workspace.
 */
export class TempRepo {
  /** The author and committer email of every test commit. */
  static readonly EMAIL = 'author@example.invalid';
  readonly dir: string;
  private time: number;

  constructor(startTime = 1_700_000_000) {
    this.dir = mkdtempSync(join(tmpdir(), 'timelapse-test-'));
    this.time = startTime;
    this.git('init', '-q', '-b', 'main');
  }

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[name];
    const date = `@${this.time} +0000`;
    return {
      ...env,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: TempRepo.EMAIL,
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: TempRepo.EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    };
  }

  git(...args: string[]): string {
    return execFileSync('git', ['-C', this.dir, '-c', 'commit.gpgsign=false', ...args], { env: this.env(), encoding: 'utf8' });
  }

  write(path: string, content: string): void {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  /** Commits everything staged or changed, `seconds` after the previous commit, as `author`. */
  commit(message: string, options: { seconds?: number; author?: string } = {}): string {
    this.time += options.seconds ?? 60;
    this.git('add', '-A');
    const authorArgs = options.author ? ['--author', `${options.author} <${TempRepo.EMAIL}>`] : [];
    this.git('commit', '-q', '--allow-empty', '-m', message, ...authorArgs);
    return this.git('rev-parse', 'HEAD').trim();
  }

  /** Merges `branch` into the current branch with a merge commit. */
  merge(branch: string, seconds = 60): string {
    this.time += seconds;
    this.git('merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
    return this.git('rev-parse', 'HEAD').trim();
  }

  get now(): number {
    return this.time;
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
