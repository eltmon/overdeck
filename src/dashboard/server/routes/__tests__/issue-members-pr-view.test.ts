/**
 * PAN-6979 W1: each member's PR view carries the PR's review decision and
 * forge mergeability, read straight from the member's PR facts.
 */
import { describe, expect, it } from 'vitest';

import type { MergeSet } from '../../../../lib/merge-set.js';
import type { LoadedPr } from '../../../../lib/overdeck/gitlab-mr-listing.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { ResolvedIssueMember } from '../../../../lib/workspace-manager/issue-members.js';
import { issueMemberStatus, type MemberStatusReaders } from '../issue-members-status.js';

function member(key: string, isHome: boolean): ResolvedIssueMember {
  return {
    key,
    isHome,
    config: { name: key, path: `/repos/${key}` } as ProjectConfig,
    checkout: `/repos/${key}`,
    entry: { key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready' },
  };
}

function pr(number: number, extra: Partial<LoadedPr> = {}): LoadedPr {
  return { url: `https://github.com/acme/x/pull/${number}`, number, reviewState: 'none', checks: 'green', mergeable: true, merged: false, ...extra };
}

function readers(memberPrFacts: MemberStatusReaders['memberPrFacts']): MemberStatusReaders {
  return {
    compare: async () => null,
    memberPrFacts,
    bookReleases: () => [],
    planReleases: () => ({ waits: [], pinned: new Set<string>() }),
    releaseState: () => undefined,
  };
}

function mergeSet(repos: MergeSet['repos']): MergeSet {
  return {
    issueId: 'SVC-42',
    projectKey: 'service',
    projectPath: '/repos/service',
    workspaceType: 'monorepo',
    layout: 'members',
    status: 'pending',
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    repos,
  } as MergeSet;
}

describe('member PR view review and mergeable (PAN-6979)', () => {
  const members = [member('service', true), member('deploy', false)];
  const heads = new Map<string, string | null>([['service', null], ['deploy', null]]);

  it('passes a listed PR review state and mergeability through', async () => {
    const status = await issueMemberStatus(
      { issueId: 'SVC-42', members, heads, homeWorkspace: '/w', mergeSet: null },
      readers(async () => [
        { key: 'service', pr: pr(5, { reviewState: 'approved', mergeable: true }) },
        { key: 'deploy', pr: pr(9, { reviewState: 'changes-requested', mergeable: null, isDraft: true }) },
      ]),
    );
    expect(status.members.get('service')?.pr).toMatchObject({ number: '5', state: 'open', review: 'approved', mergeable: true });
    expect(status.members.get('service')?.pr).not.toHaveProperty('isDraft');
    expect(status.members.get('deploy')?.pr).toMatchObject({ isDraft: true });
    expect(status.members.get('deploy')?.pr).toMatchObject({ number: '9', review: 'changes-requested', mergeable: null });
  });

  it('gives a merge-set-only row review unknown and mergeable null', async () => {
    const set = mergeSet([
      { repoKey: 'deploy', artifactUrl: 'https://github.com/acme/deploy/pull/9', repoMerge: 'pending' },
    ] as MergeSet['repos']);
    const status = await issueMemberStatus(
      { issueId: 'SVC-42', members, heads, homeWorkspace: '/w', mergeSet: set },
      readers(async () => [
        { key: 'service', pr: pr(5, { reviewState: 'approved' }) },
        { key: 'deploy', pr: undefined },
      ]),
    );
    expect(status.members.get('deploy')?.pr).toEqual({
      url: 'https://github.com/acme/deploy/pull/9',
      state: 'unknown',
      checks: 'unknown',
      review: 'unknown',
      mergeable: null,
    });
  });

  it('keeps a member the merge set calls merged while its listing is partial, and does not call a PR missing', async () => {
    const set = mergeSet([
      { repoKey: 'deploy', artifactUrl: 'https://github.com/acme/deploy/pull/9', repoMerge: 'merged' },
    ] as MergeSet['repos']);
    const facts = async () => [
      { key: 'service', pr: undefined, olderUnread: true as const },
      { key: 'deploy', pr: undefined, olderUnread: true as const, repoMerge: 'merged' as const },
    ];
    const status = await issueMemberStatus(
      { issueId: 'SVC-42', members, heads, homeWorkspace: '/w', mergeSet: set },
      readers(facts),
    );

    expect(status.members.get('deploy')?.pr).toMatchObject({ state: 'merged' });
    expect(status.landedCount).toBe(1);
    expect(status.members.get('service')?.blockers).not.toContainEqual(expect.objectContaining({ kind: 'pr-missing' }));
  });
});
