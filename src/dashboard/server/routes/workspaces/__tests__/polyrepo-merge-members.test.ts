import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { MergeCompletenessRepoResult } from '../../../../../lib/cloister/merge-completeness.js';
import type { MergeSet, MergeSetRepoState } from '../../../../../lib/merge-set.js';
import { mergeSetHead, resolveMergeSetMembers, unknownReviewedRepos } from '../polyrepo-merge-members.js';

function repo(repoKey: string, patch: Partial<MergeSetRepoState> = {}): MergeSetRepoState {
  return {
    repoKey,
    repoPath: `/project/${repoKey}`,
    forge: 'github',
    sourceBranch: 'feature/pan-6070',
    targetBranch: 'main',
    repoReview: 'passed',
    repoTests: 'passed',
    rebaseStatus: 'passed',
    repoVerification: 'passed',
    repoMerge: 'pending',
    mergeOrder: 0,
    required: true,
    ...patch,
  };
}

function mergeSet(repos: MergeSetRepoState[]): MergeSet {
  return {
    issueId: 'PAN-6070',
    projectKey: 'mind-your-now',
    projectPath: '/project',
    workspaceType: 'polyrepo',
    status: 'ready',
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T00:00:00Z',
    repos,
  };
}

const unmerged = (repoKey: string, reason = `${repoKey} has no review artifact`): MergeCompletenessRepoResult =>
  ({ repoKey, state: 'unmerged', aheadCount: 1, reason });

describe('resolveMergeSetMembers (PAN-6070)', () => {
  it('reports a missing merge set', async () => {
    const result = await resolveMergeSetMembers('PAN-6070', { ensureMergeSet: () => null });
    expect(result).toEqual({ missing: 'No merge set found for PAN-6070' });
  });

  it('fills a discovered artifact URL and sorts active repos by mergeOrder', async () => {
    const assess = vi.fn(async (r: MergeSetRepoState) => unmerged(r.repoKey));
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([
        repo('api', { mergeOrder: 2, artifactUrl: 'https://gitlab.com/org/api/-/merge_requests/3' }),
        repo('fe', { mergeOrder: 1 }),
      ]),
      discoverArtifact: async r => (r.repoKey === 'fe' ? { url: 'https://gitlab.com/org/fe/-/merge_requests/7', id: '7' } : null),
      assess,
    });
    if ('missing' in result) throw new Error('expected members');
    expect(result.mergeSet.repos.find(r => r.repoKey === 'fe')).toEqual(expect.objectContaining({
      artifactUrl: 'https://gitlab.com/org/fe/-/merge_requests/7',
      artifactId: '7',
    }));
    expect(result.activeRepos.map(r => r.repoKey)).toEqual(['fe', 'api']);
    expect(result.blockers).toEqual([]);
    expect(result.alreadyLanded.size).toBe(0);
    // A discovered artifact skips the completeness assessment for that repo.
    expect(assess).toHaveBeenCalledTimes(1);
    expect(assess).toHaveBeenCalledWith(expect.objectContaining({ repoKey: 'api' }));
  });

  it('puts a merged repo in alreadyLanded and excludes it from activeRepos', async () => {
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([
        repo('fe', { mergeOrder: 0, artifactUrl: 'https://github.com/org/fe/pull/1' }),
        repo('api', { mergeOrder: 1, artifactUrl: 'https://github.com/org/api/pull/2' }),
      ]),
      discoverArtifact: async () => null,
      assess: async r => (r.repoKey === 'fe'
        ? { repoKey: 'fe', state: 'merged', aheadCount: 0, reason: 'merged', artifactUrl: 'https://github.com/org/fe/pull/1', artifactId: '1' }
        : unmerged(r.repoKey)),
    });
    if ('missing' in result) throw new Error('expected members');
    expect([...result.alreadyLanded]).toEqual(['fe']);
    expect(result.activeRepos.map(r => r.repoKey)).toEqual(['api']);
    expect(result.mergeSet.repos.find(r => r.repoKey === 'fe')?.repoMerge).toBe('merged');
  });

  it('marks a no-changes repo skipped and landed', async () => {
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([repo('docs')]),
      discoverArtifact: async () => null,
      assess: async () => ({ repoKey: 'docs', state: 'no-changes', aheadCount: 0, reason: 'no changes' }),
    });
    if ('missing' in result) throw new Error('expected members');
    expect([...result.alreadyLanded]).toEqual(['docs']);
    expect(result.activeRepos).toEqual([]);
    expect(result.mergeSet.repos[0]?.repoMerge).toBe('skipped');
  });

  it('blocks on a required repo with no artifact that is not merged', async () => {
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([repo('api')]),
      discoverArtifact: async () => null,
      assess: async () => unmerged('api', 'api has commits but no review artifact'),
    });
    if ('missing' in result) throw new Error('expected members');
    expect(result.blockers).toEqual(['api has commits but no review artifact']);
    expect(result.activeRepos).toEqual([]);
  });

  it('blocks when artifact discovery throws', async () => {
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([repo('api')]),
      discoverArtifact: async () => { throw new Error('glab timed out'); },
      assess: async r => unmerged(r.repoKey),
    });
    if ('missing' in result) throw new Error('expected members');
    expect(result.blockers).toEqual(['api artifact discovery is unverifiable: glab timed out']);
  });

  it('never assesses an optional repo', async () => {
    const assess = vi.fn(async (r: MergeSetRepoState) => unmerged(r.repoKey));
    const result = await resolveMergeSetMembers('PAN-6070', {
      ensureMergeSet: () => mergeSet([repo('extra', { required: false })]),
      discoverArtifact: async () => null,
      assess,
    });
    if ('missing' in result) throw new Error('expected members');
    expect(assess).not.toHaveBeenCalled();
    expect(result.blockers).toEqual([]);
  });
});

describe('unknownReviewedRepos (PAN-6070)', () => {
  const set = mergeSet([repo('fe'), repo('api')]);

  it('returns reviewed repo keys the merge set lacks', () => {
    expect(unknownReviewedRepos({ heads: { fe: 'a', api: 'b', docs: 'c' } }, set)).toEqual(['docs']);
    expect(unknownReviewedRepos({ heads: { fe: 'a' } }, set)).toEqual([]);
  });

  it('returns nothing for a refusal', () => {
    expect(unknownReviewedRepos({ refusal: 'no approval recorded' }, set)).toEqual([]);
  });
});

describe('mergeSetHead (PAN-6070)', () => {
  it('is sha1(anchor) as 40 lowercase hex', () => {
    const head = mergeSetHead('fe@a api@b');
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(head.startsWith(createHash('sha1').update('fe@a api@b').digest('hex').slice(0, 8))).toBe(true);
  });
});
