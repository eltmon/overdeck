import { describe, expect, it } from 'vitest';
import { dirtyTreeRefusal, guardedHeadPin, manualMergeStart, polyrepoHeadMoved, polyrepoMergeHeads, readRepoHeads, resolveMergeTarget, sameKnownCommit, verifiedHeadMoved, verifiedTreeRefusal, WORKSPACE_REMEDY, type GitRun } from '../merge-target.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

// PAN-5773: the one SHA a merge verifies, stamps and lands.
describe('merge-target (PAN-5773)', () => {
  it('never treats an empty or missing SHA as a match', () => {
    expect(sameKnownCommit('', A)).toBe(false);
    expect(sameKnownCommit(A, '  ')).toBe(false);
    expect(sameKnownCommit(null, null)).toBe(false);
    expect(sameKnownCommit(A.slice(0, 8), A.toUpperCase())).toBe(true);
  });

  it('targets the workspace HEAD for a manual merge, and the verified head for an automatic one', () => {
    expect(resolveMergeTarget(false, A, `${A}\n`)).toEqual({ sha: A });
    expect(resolveMergeTarget(false, undefined, A)).toEqual({ sha: A });
    expect(resolveMergeTarget(true, B, null)).toEqual({ sha: B });
  });

  it('refuses a manual merge whose workspace HEAD is not the PR head, or cannot be read', () => {
    expect(resolveMergeTarget(false, A, B)).toEqual({ refusal: expect.stringContaining(`workspace HEAD ${B.slice(0, 12)} is not the PR head ${A.slice(0, 12)}`) });
    expect(resolveMergeTarget(false, A, '')).toEqual({ refusal: 'Cannot merge: the server could not read the workspace HEAD it would verify' });
    expect(resolveMergeTarget(true, '', A)).toEqual({ refusal: 'Cannot merge automatically: the server could not name the commit it verified' });
  });

  it('refuses a verification tree that is not the target', () => {
    expect(verifiedTreeRefusal(A, A, 'start')).toBeNull();
    expect(verifiedTreeRefusal(A, null, 'start')).toContain('workspace HEAD unknown');
    expect(verifiedTreeRefusal(A, B, 'start')).toContain('push the workspace (it needs a new review) or reset it to the PR head, then retry');
    expect(resolveMergeTarget(false, A, B)).toEqual({ refusal: expect.stringContaining('push the workspace (it needs a new review) or reset it to the PR head, then retry') });
    expect(verifiedTreeRefusal(A, B, 'end')).toContain(`moved to ${B.slice(0, 12)}`);
  });

  it('names a moved PR head, and stays silent on an equal or unknown one', () => {
    expect(verifiedHeadMoved(A, A)).toBeNull();
    expect(verifiedHeadMoved(A, '')).toBeNull();
    expect(verifiedHeadMoved(A, B)).toBe(`PR head moved since verification; retry the merge (verified ${A.slice(0, 12)}, the PR head is now ${B.slice(0, 12)})`);
  });

  it('checks every polyrepo repo before returning any head', async () => {
    const read = async ({ repoKey }: { repoKey: string }) => (repoKey === 'fe' ? { workspace: A, remote: A } : { workspace: A, remote: B });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], read)).toEqual({ heads: new Map([['fe', A]]) });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }, { repoKey: 'api' }], read)).toEqual({ refusal: expect.stringContaining("api's workspace HEAD") });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], async () => ({ workspace: null, remote: null }))).toEqual({ refusal: expect.stringContaining('HEAD unknown') });
  });

  it('reads no heads when the fetch fails, even with empty output on success', async () => {
    const ok = async (args: string) => ({ stdout: args === 'rev-parse HEAD' || args === 'rev-parse origin/b' ? `${A}\n` : '' });
    expect(await readRepoHeads(ok, 'b')).toEqual({ workspace: A, remote: A });
    const failedFetch = async (args: string) => {
      if (args.startsWith('fetch')) throw new Error('network down');
      return ok(args);
    };
    expect(await readRepoHeads(failedFetch, 'b')).toEqual({ workspace: null, remote: null, unreadable: 'git fetch origin b failed: network down' });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], () => readRepoHeads(failedFetch, 'b'))).toEqual({ refusal: expect.stringContaining("could not read fe's pushed branch") });
  });

  it('refuses after the gates when any recorded workspace HEAD moved or cannot be read', async () => {
    const heads = new Map([['fe', A], ['api', B]]);
    expect(await polyrepoHeadMoved(heads, async key => (key === 'fe' ? A : B))).toBeNull();
    expect(await polyrepoHeadMoved(heads, async key => (key === 'fe' ? A : A))).toContain(`api's workspace HEAD moved to ${A.slice(0, 12)}`);
    expect(await polyrepoHeadMoved(heads, async () => null)).toContain('moved to unknown');
  });

  it('pins /forge-merge only to the guarded head of the same PR', () => {
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: A }, 'https://github.com/O/r/pull/1/')).toEqual({ matchHeadCommit: A });
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: A }, 'https://github.com/o/r/pull/2')).toEqual({});
    expect(guardedHeadPin({ url: null, headSha: A }, 'https://github.com/o/r/pull/1')).toEqual({});
    expect(guardedHeadPin({ url: 'https://github.com/o/r/pull/1', headSha: null }, 'https://github.com/o/r/pull/1')).toEqual({});
  });
});

// PAN-5776: what a manual merge starts from, and the tree local verification checks.
describe('merge-target (PAN-5776)', () => {
  const C = 'c'.repeat(40);
  /** A fake `git`: HEAD, `origin/<branch>`, the porcelain status, and an optional failing fetch. */
  const git = (heads: { workspace: string; pushed: string; status?: string; fetchFails?: boolean; statusFails?: boolean }): GitRun => async (args) => {
    if (args.startsWith('fetch') && heads.fetchFails) throw new Error('network down');
    if (args === 'rev-parse HEAD') return { stdout: `${heads.workspace}\n` };
    if (args.startsWith('rev-parse origin/')) return { stdout: `${heads.pushed}\n` };
    if (args === 'status --porcelain') {
      if (heads.statusFails) throw new Error('index locked');
      return { stdout: heads.status ?? '' };
    }
    return { stdout: '' };
  };

  it('starts a manual merge from the gated PR head when the workspace and the pushed branch are both at it', async () => {
    expect(await manualMergeStart(git({ workspace: A, pushed: A }), 'feature/x', A)).toEqual({ head: A });
  });

  it('refuses a workspace ahead of the PR head, which holds commits nobody reviewed', async () => {
    const start = await manualMergeStart(git({ workspace: B, pushed: A }), 'feature/x', A);
    expect(start).toEqual({
      refusal: `Cannot merge: the workspace HEAD ${B.slice(0, 12)} is not the PR head ${A.slice(0, 12)}, so the merge would push or verify commits nobody reviewed. ${WORKSPACE_REMEDY}`,
    });
  });

  it('refuses when the pushed branch moved after the merge gate passed', async () => {
    const start = await manualMergeStart(git({ workspace: C, pushed: C }), 'feature/x', A);
    expect(start).toEqual({ refusal: `Cannot merge: the PR head moved to ${C.slice(0, 12)} after the merge gate passed ${A.slice(0, 12)}; merge again to check the new head` });
  });

  it('fails closed when the pushed branch cannot be fetched or read', async () => {
    expect(await manualMergeStart(git({ workspace: A, pushed: A, fetchFails: true }), 'feature/x', A))
      .toEqual({ refusal: 'Cannot merge: could not read the pushed branch feature/x (git fetch origin feature/x failed: network down); merge again' });
    expect(await manualMergeStart(git({ workspace: A, pushed: '' }), 'feature/x', A)).toEqual({ refusal: expect.stringContaining('the PR head moved to unknown') });
    expect(await manualMergeStart(git({ workspace: A, pushed: '' }), 'feature/x', null)).toEqual({ refusal: expect.stringContaining('is not the PR head unknown') });
  });

  it('takes the pushed branch as the PR head when the gate named none', async () => {
    expect(await manualMergeStart(git({ workspace: B, pushed: B }), 'feature/x', undefined)).toEqual({ head: B });
    expect(await manualMergeStart(git({ workspace: A, pushed: B }), 'feature/x', '')).toEqual({ refusal: expect.stringContaining(WORKSPACE_REMEDY) });
  });

  it('passes a clean tree, and one whose only changes are Overdeck-owned files', async () => {
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A }))).toBeNull();
    const owned = [' M .pan/continues/PAN-1.xbrief.json', '?? .pan/drafts/pan-1.md', '?? .overdeck/continue.json', ''].join('\n');
    // `git status --porcelain` collapses a wholly untracked directory to one line.
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: '?? .overdeck/\n?? .pan/\n' }))).toBeNull();
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: owned }))).toBeNull();
  });

  it('refuses tracked changes and untracked files outside Overdeck-owned paths, naming them', async () => {
    const status = [' M src/a.ts', '?? scratch.ts', ' M .pan/continues/PAN-1.xbrief.json', ''].join('\n');
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status }))).toBe(
      'Cannot merge: the workspace has uncommitted changes (src/a.ts, scratch.ts), which local verification would check but the merge would not land; '
        + 'commit and push them (they need a new review) or discard them, then merge again',
    );
    const many = Array.from({ length: 7 }, (_, i) => `?? f${i}.ts`).join('\n');
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: many }), "fe's workspace")).toContain("fe's workspace has uncommitted changes (f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, and 2 more)");
  });

  // PAN-5780: the .planning/ strip leaves its files untracked. CodeRabbit on #5781: git quotes some paths.
  it('ignores paths under an exempt prefix, quoted ones included, and nothing else', async () => {
    const stripped = ['?? .planning/', '?? ".planning/note draft.txt"', ' M ".planning/caf\\303\\251.md"', ''].join('\n');
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: stripped }), undefined, ['.planning/'])).toBeNull();
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: stripped }))).toContain('has uncommitted changes');
    const renamedOut = 'R  .planning/a.md -> src/a.md\n';
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, status: renamedOut }), undefined, ['.planning/'])).toContain('has uncommitted changes');
  });

  it('refuses when the status cannot be read', async () => {
    expect(await dirtyTreeRefusal(git({ workspace: A, pushed: A, statusFails: true }))).toContain('could not read the status of the workspace (index locked)');
  });

  it('refuses a polyrepo set with a dirty repo, but reads no status unless asked', async () => {
    const dirty = git({ workspace: A, pushed: A, status: ' M src/a.ts\n' });
    expect(await readRepoHeads(dirty, 'b')).toEqual({ workspace: A, remote: A });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], () => readRepoHeads(dirty, 'b', "fe's workspace")))
      .toEqual({ refusal: expect.stringContaining("fe's workspace has uncommitted changes (src/a.ts)") });
    expect(await polyrepoMergeHeads([{ repoKey: 'fe' }], () => readRepoHeads(git({ workspace: A, pushed: A }), 'b', "fe's workspace")))
      .toEqual({ heads: new Map([['fe', A]]) });
  });
});
