import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewReposResponse } from '@overdeck/contracts';
import { runReviewBranch, type ReviewBranchDeps } from '../../../src/cli/commands/review-branch.js';

class ExitError extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};

let root: string;
let repo: string;
let logs: string[];
let errors: string[];
let projects: ReviewReposResponse;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf-8' }).trim();
}

function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', `add ${file}`);
}

function makeDeps(overrides: Partial<ReviewBranchDeps> = {}): ReviewBranchDeps & { openBrowser: ReturnType<typeof vi.fn> } {
  return {
    cwd: () => root,
    listProjects: async () => projects,
    allowedRoots: async () => ({ containing: [root], exact: [] }),
    configuredBaseFor: async () => null,
    dashboardUrl: async () => 'http://localhost:3011/',
    openBrowser: vi.fn(async () => {}),
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    exit: async (code) => {
      throw new ExitError(code);
    },
    ...overrides,
  } as ReviewBranchDeps & { openBrowser: ReturnType<typeof vi.fn> };
}

async function exitCodeOf(run: Promise<void>): Promise<number | null> {
  try {
    await run;
    return null;
  } catch (error) {
    if (error instanceof ExitError) return error.code;
    throw error;
  }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6703-review-branch-')));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'base.txt');
  git(repo, 'checkout', '-q', '-b', 'feat-a');
  commit(repo, 'a1.txt');
  commit(repo, 'a2.txt');
  git(repo, 'checkout', '-q', '-b', 'feat-b');
  commit(repo, 'b1.txt');
  git(repo, 'checkout', '-q', 'main');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  logs = [];
  errors = [];
  projects = { projects: [] };
});

describe('pan review-branch (PAN-6703)', () => {
  it('reviews a stacked branch against its parent and opens the URL', async () => {
    const deps = makeDeps();
    await runReviewBranch('repo', 'feat-b', {}, deps);
    const url = 'http://localhost:3011/review?repo=' + encodeURIComponent(repo) + '&diffBase=feat-a&diffHead=feat-b&diffMode=three-dot';
    expect(logs).toEqual(['feat-b vs feat-a (three-dot): 1 file changed', 'stacked on feat-a', url]);
    expect(deps.openBrowser).toHaveBeenCalledWith(url);
    expect(errors).toEqual([]);
  });

  it('uses --base instead of the stack parent', async () => {
    const deps = makeDeps();
    await runReviewBranch(repo, 'feat-b', { base: 'main', json: true }, deps);
    expect(JSON.parse(logs[0])).toEqual({
      url: expect.stringContaining('diffBase=main&diffHead=feat-b&diffMode=three-dot'),
      repoRoot: repo, base: 'main', head: 'feat-b', mode: 'three-dot', files: 3, stackedOn: null,
    });
  });

  it('exits 1 with the UNKNOWN_REF message for an unknown head', async () => {
    const deps = makeDeps();
    expect(await exitCodeOf(runReviewBranch(repo, 'no-such-branch', {}, deps))).toBe(1);
    expect(errors).toEqual(['Ref does not resolve to a commit: no-such-branch']);
    expect(deps.openBrowser).not.toHaveBeenCalled();
  });

  it('never opens a browser with --no-open', async () => {
    const deps = makeDeps();
    await runReviewBranch(repo, 'feat-a', { open: false }, deps);
    expect(logs[0]).toBe('feat-a vs main (three-dot): 2 files changed');
    expect(deps.openBrowser).not.toHaveBeenCalled();
  });

  it('prints the URL and exits 0 when the browser cannot open', async () => {
    const deps = makeDeps({ openBrowser: vi.fn(async () => { throw new Error('no display'); }) });
    expect(await exitCodeOf(runReviewBranch(repo, 'feat-a', {}, deps))).toBeNull();
    expect(logs.at(-1)).toContain('/review?repo=');
    expect(errors).toEqual(['Could not open a browser: no display. Open the URL above.']);
  });

  it('names both repos of a two-repo project key and exits 1', async () => {
    projects = { projects: [{ key: 'poly', name: 'Poly', repos: [{ name: 'fe', path: '/x/fe' }, { name: 'be', path: '/x/be' }] }] };
    const deps = makeDeps();
    expect(await exitCodeOf(runReviewBranch('poly', 'feat-a', {}, deps))).toBe(1);
    expect(errors).toEqual(['Project poly has several repos: fe, be. Pass poly/<repo>.']);
  });

  it('resolves a <key>/<repo> argument to the member path', async () => {
    projects = { projects: [{ key: 'poly', name: 'Poly', repos: [{ name: 'api', path: repo }, { name: 'web', path: '/x/web' }] }] };
    const deps = makeDeps({ cwd: () => join(root, 'elsewhere') });
    await runReviewBranch('poly/api', 'feat-a', { open: false }, deps);
    expect(logs.at(-1)).toContain(`repo=${encodeURIComponent(repo)}`);
  });

  it('exits 1 for an argument that is neither a path nor a project', async () => {
    const deps = makeDeps();
    expect(await exitCodeOf(runReviewBranch('nowhere', 'feat-a', {}, deps))).toBe(1);
    expect(errors).toEqual(['Not a repository path or project: nowhere']);
  });
});
