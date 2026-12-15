import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultGit, type GitRunner } from '../factory-release-git.js';
import { readApprovalStandsAtHead } from '../merge-gate.js';
import { emptyPrFacts, type GitHubReviewsAtHead, type PrFacts } from '../pr-facts.js';
import { findWorkBeyondPrHead } from '../work-beyond-pr-head.js';

let root: string;
let workspace: string;
let upstream: string;
let origin: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8' }).trim();
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

function commitFile(cwd: string, relPath: string, content: string): string {
  const full = join(cwd, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(cwd, 'add', relPath);
  git(cwd, 'commit', '-q', '-m', relPath);
  return git(cwd, 'rev-parse', 'HEAD');
}

const roots = () => [{ repoKey: 'pan-1', dir: workspace, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false }];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-beyond-pr-head-'));
  origin = join(root, 'origin.git');
  workspace = join(root, 'workspace');
  upstream = join(root, 'upstream');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, upstream], { stdio: 'ignore' });
  git(upstream, 'checkout', '-q', '-b', 'main');
  commit(upstream, 'base');
  git(upstream, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, workspace], { stdio: 'ignore' });
  git(workspace, 'checkout', '-q', '-b', 'feature/pan-1');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Advance origin/main from another clone and fetch it into the workspace. */
function advanceMain(): void {
  commit(upstream, `main-${Date.now()}-${Math.random()}`);
  git(upstream, 'push', '-q', 'origin', 'main');
  git(workspace, 'fetch', '-q', 'origin', 'main');
}

describe('findWorkBeyondPrHead (PAN-6527)', () => {
  it("reports a commit pushed after the forge head", async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    const tip = commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toEqual({ kind: 'pushed', branch: 'feature/pan-1', tip });
  });

  it('reports a pushed merge of the target branch', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    advanceMain();
    git(workspace, 'merge', '-q', '--no-edit', 'origin/main');
    const tip = git(workspace, 'rev-parse', 'HEAD');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toEqual({ kind: 'pushed', branch: 'feature/pan-1', tip });
  });

  it('reports a force-push that rewrote the head', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    writeFileSync(join(workspace, 'a'), 'a-changed');
    git(workspace, 'add', 'a');
    git(workspace, 'commit', '-q', '--amend', '-m', 'a-amended');
    const tip = git(workspace, 'rev-parse', 'HEAD');
    git(workspace, 'push', '-q', '--force', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toEqual({ kind: 'pushed', branch: 'feature/pan-1', tip });
  });

  it('is null when the pushed tip is the forge head', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toBeNull();
  });

  it('is null when the workspace is behind the forge head', async () => {
    commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    const first = git(workspace, 'rev-parse', 'HEAD');
    const head = commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    git(workspace, 'update-ref', 'refs/remotes/origin/feature/pan-1', first);

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toBeNull();
  });

  it('is null when the forge head is not in this clone', async () => {
    commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: '1'.repeat(40), headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(result).toBeNull();
  });

  it('is null for a PR on another branch', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'strike/pan-1' }, {}, { roots: roots() });
    expect(result).toBeNull();
  });

  it.each(['present', 'absent'])('reports unpushed code only with includeUnpushed when the target ref is %s', async (target) => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    const tip = commit(workspace, 'b');
    if (target === 'absent') git(workspace, 'update-ref', '-d', 'refs/remotes/origin/main');

    const withoutOption = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots() });
    expect(withoutOption).toBeNull();

    const withOption = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, { includeUnpushed: true }, { roots: roots() });
    expect(withOption).toEqual({ kind: 'unpushed', branch: 'feature/pan-1', tip });
  });

  it('rejects the approval marker over unpushed code when the target ref is missing', async () => {
    const headSha = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    commit(workspace, 'b');
    git(workspace, 'update-ref', '-d', 'refs/remotes/origin/main');

    const facts: PrFacts = {
      ...emptyPrFacts('PAN-1'),
      forge: 'github',
      url: 'https://github.com/eltmon/overdeck/pull/1',
      number: 1,
      exists: true,
      open: true,
      headSha,
      headBranch: 'feature/pan-1',
      approvedAtHead: true,
    };
    const result = await readApprovalStandsAtHead('PAN-1', {
      getFacts: async () => facts,
      readReviews: async () => ({ headRefOid: headSha, reviews: [] }),
      findWorkBeyondPrHead: (id, pr, options) => findWorkBeyondPrHead(id, pr, options, { roots: roots() }),
    }, { includeUnpushed: true });
    expect(result).toBe(false);
  });

  it('ignores unpushed review-free bookkeeping commits and unpushed merges of the target branch', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    commitFile(workspace, '.pan/continues/PAN-1.xbrief.json', 'x');
    advanceMain();
    git(workspace, 'merge', '-q', '--no-edit', 'origin/main');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, { includeUnpushed: true }, { roots: roots() });
    expect(result).toBeNull();
  });

  it('finds the polyrepo member that holds the head', async () => {
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' });

    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    const tip = commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const polyrepoRoots = [
      { repoKey: 'other', dir: other, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
      { repoKey: 'pan-1', dir: workspace, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
    ];
    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: polyrepoRoots });
    expect(result).toEqual({ kind: 'pushed', branch: 'feature/pan-1', tip });
  });

  it('is null when git cannot compare the commits', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const flakyGit: GitRunner = (args, cwd, timeoutMs) =>
      args[0] === 'merge-base' ? Promise.resolve({ stdout: '', code: 128 }) : defaultGit(args, cwd, timeoutMs);

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, {}, { roots: roots(), git: flakyGit });
    expect(result).toBeNull();
  });

  it('returns null when the Git runner rejects', async () => {
    const headSha = commit(workspace, 'a');
    const reject: GitRunner = async () => { throw new Error('Git unavailable'); };
    const result = await findWorkBeyondPrHead('PAN-1', { headSha, headBranch: 'feature/pan-1' }, {}, { roots: roots(), git: reject });
    expect(result).toBeNull();
  });

  it('reports an unpushed commit that touches only .pan/skills/', async () => {
    const head = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    const tip = commitFile(workspace, '.pan/skills/foo.md', 'x');

    const result = await findWorkBeyondPrHead('PAN-1', { headSha: head, headBranch: 'feature/pan-1' }, { includeUnpushed: true }, { roots: roots() });
    expect(result).toEqual({ kind: 'unpushed', branch: 'feature/pan-1', tip });
  });

  it('replays PAN-6512: an approved old head right after a push is not standing', async () => {
    const headA = commit(workspace, 'a');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
    commit(workspace, 'b');
    git(workspace, 'push', '-q', 'origin', 'feature/pan-1');

    const facts: PrFacts = {
      ...emptyPrFacts('PAN-1'),
      forge: 'github',
      url: 'https://github.com/eltmon/overdeck/pull/6512',
      number: 6512,
      exists: true,
      open: true,
      headSha: headA,
      headBranch: 'feature/pan-1',
      reviewDecision: 'APPROVED',
      approved: true,
      approvedAtHead: undefined,
    };
    const reviews: GitHubReviewsAtHead = {
      headRefOid: headA,
      reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: headA } }],
    };

    const result = await readApprovalStandsAtHead('PAN-1', {
      getFacts: async () => facts,
      readReviews: async () => reviews,
      overdeckLogins: async () => [],
      findWorkBeyondPrHead: (id, pr, options) => findWorkBeyondPrHead(id, pr, options, { roots: roots() }),
    });
    expect(result).toBe(false);
  });
});
