/**
 * PAN-5995: `uatBranchHead` against real git. A resumed promote compares this
 * head with the one assembly recorded, and trialMerge then merges the local
 * `origin/<branch>` ref, so the read must refresh that ref from origin rather
 * than answer from a stale one, and trialMerge must merge the SHA it was given.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPolyrepoUatPromoteGitDeps } from '../../../../src/lib/cloister/uat-promote.js';

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd })).stdout.trim();
const BRANCH = 'uat/min-otter-1203';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uat-resume-git-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function commit(repo: string, file: string): Promise<string> {
  await writeFile(join(repo, file), file);
  await git(repo, 'add', file);
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file);
  return git(repo, 'rev-parse', 'HEAD');
}

describe('PAN-5995: uatBranchHead', () => {
  it('reads the head from a fresh fetch and refreshes the ref trialMerge merges', async () => {
    const origin = join(root, 'origin.git');
    await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const assembler = join(root, 'assembler');
    await git(root, 'clone', '-q', origin, assembler);
    await commit(assembler, 'base.txt');
    await git(assembler, 'push', '-q', 'origin', 'HEAD:main');
    await git(assembler, 'checkout', '-q', '-b', BRANCH);
    const assembled = await commit(assembler, 'batch.txt');
    await git(assembler, 'push', '-q', 'origin', BRANCH);

    // The promoting checkout fetched the branch at assembly time...
    const promoter = join(root, 'promoter');
    await git(root, 'clone', '-q', origin, promoter);
    // A real promoting checkout has a committer identity; the trial merge commits.
    await git(promoter, 'config', 'user.name', 't');
    await git(promoter, 'config', 'user.email', 't@t');
    expect(await git(promoter, 'rev-parse', `origin/${BRANCH}`)).toBe(assembled);
    // ...and then someone pushed to it.
    const later = await commit(assembler, 'late.txt');
    await git(assembler, 'push', '-q', 'origin', BRANCH);

    const deps = buildPolyrepoUatPromoteGitDeps([{ repoKey: 'api', repoPath: promoter }]).get('api')!;

    expect(await deps.uatBranchHead!(BRANCH)).toBe(later);
    expect(await git(promoter, 'rev-parse', `origin/${BRANCH}`)).toBe(later);

    // Given the verified SHA, the trial merge merges that commit, not what the ref names now.
    const prepared = await deps.trialMerge(BRANCH, 'Merge UAT batch', assembled);
    try {
      expect(await git(promoter, 'rev-parse', `${prepared.mergeSha}^2`)).toBe(assembled);
    } finally {
      await deps.discardPrepared(prepared);
    }
  });

  it('findLandedMerge judges the recorded head: a rewritten uat tip that landed is not the tested batch', async () => {
    const origin = join(root, 'origin.git');
    await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const work = join(root, 'work');
    await git(root, 'clone', '-q', origin, work);
    await git(work, 'config', 'user.name', 't');
    await git(work, 'config', 'user.email', 't@t');
    await commit(work, 'base.txt');
    await git(work, 'push', '-q', 'origin', 'HEAD:main');
    // Assembly pushed the batch at A and recorded A.
    await git(work, 'checkout', '-q', '-b', BRANCH);
    const assembled = await commit(work, 'batch.txt');
    await git(work, 'push', '-q', 'origin', BRANCH);
    // The uat branch is force-pushed to an unrelated B, and B lands on main.
    await git(work, 'checkout', '-q', 'main');
    await git(work, 'checkout', '-q', '-b', 'rewrite');
    const rewritten = await commit(work, 'other.txt');
    await git(work, 'push', '-q', '--force', 'origin', `HEAD:${BRANCH}`);
    await git(work, 'checkout', '-q', 'main');
    await git(work, 'merge', '-q', '--no-ff', '-m', 'land B', rewritten);
    await git(work, 'push', '-q', 'origin', 'main');

    const promoter = join(root, 'promoter');
    await git(root, 'clone', '-q', origin, promoter);
    const deps = buildPolyrepoUatPromoteGitDeps([{ repoKey: 'api', repoPath: promoter }]).get('api')!;

    // A is not in main, and the tip is not A: not landed.
    expect(await deps.findLandedMerge(BRANCH, assembled)).toBeNull();
    // Control: judged at B, the same branch does read as landed.
    expect(await deps.findLandedMerge(BRANCH, rewritten)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('answers null when the branch is gone from origin', async () => {
    const origin = join(root, 'origin.git');
    await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const clone = join(root, 'clone');
    await git(root, 'clone', '-q', origin, clone);
    await commit(clone, 'base.txt');
    await git(clone, 'push', '-q', 'origin', 'HEAD:main');

    const deps = buildPolyrepoUatPromoteGitDeps([{ repoKey: 'api', repoPath: clone }]).get('api')!;

    expect(await deps.uatBranchHead!(BRANCH)).toBeNull();
  });
});
