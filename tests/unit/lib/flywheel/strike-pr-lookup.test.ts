/**
 * `readStrikePrFromListings` (PAN-5789 WI-3): the Flywheel strike lookup
 * reads the issue's open strike PR/MR across the project's member repos,
 * never the (non-git) polyrepo wrapper root.
 */
import { describe, expect, it, vi } from 'vitest';

import { readStrikePrFromListings } from '../../../../src/lib/flywheel/derive-status.js';
import type { GhPrRow } from '../../../../src/lib/overdeck/pr-listing.js';
import type { GlabMrRow } from '../../../../src/lib/overdeck/gitlab-mr-listing.js';
import type { ProjectPrListingDeps } from '../../../../src/lib/overdeck/project-pr-listing.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';
import type { ReadySetRepo } from '../../../../src/lib/overdeck/ready-set.js';

function mr(branch: string, iid: number, overrides: Partial<GlabMrRow> = {}): GlabMrRow {
  return {
    iid, web_url: `https://gitlab.com/eltmon/x/-/merge_requests/${iid}`, state: 'opened',
    source_branch: branch, draft: false, has_conflicts: false, detailed_merge_status: 'mergeable',
    sha: `mrsha-${iid}`, title: `MR ${iid}`, merged_at: null, ...overrides,
  };
}

function ghRow(branch: string, number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/eltmon/x/pull/${number}`, state: 'OPEN', title: `PR ${number}`,
    headRefName: branch, headRefOid: `sha-${number}`, isDraft: false, mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED', mergedAt: null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

const POLY = { name: 'p', path: '/p', workspace: { type: 'polyrepo' } } as ProjectConfig;
const POLY_REPOS: readonly ReadySetRepo[] = [
  { repoKey: 'fe', repoPath: '/p/fe', forge: 'gitlab', branchPrefix: 'feature/' },
  { repoKey: 'skills', repoPath: '/p/skills', forge: 'github', branchPrefix: 'feature/' },
];

describe('readStrikePrFromListings (PAN-5789 WI-3)', () => {
  it('a polyrepo strike MR in a GitLab member is found, and no reader is called with the project root (ac1)', async () => {
    const readMergeRequests = vi.fn(async (repoPath: string) => (repoPath === '/p/fe' ? [mr('strike/min-9', 9)] : null));
    const readAllPullRequests = vi.fn(async (repoPath: string) => (repoPath === '/p/skills' ? [] : null));
    const deps: ProjectPrListingDeps = { projectConfig: () => POLY, memberRepos: () => POLY_REPOS, readMergeRequests, readAllPullRequests };

    const result = await readStrikePrFromListings('/p', 'MIN-9', deps);

    expect(result).toEqual(expect.objectContaining({ number: 9 }));
    expect(readMergeRequests).not.toHaveBeenCalledWith('/p');
    expect(readAllPullRequests).not.toHaveBeenCalledWith('/p');
  });

  it('a merged MR on the strike branch never counts, so the lookup returns null (ac2)', async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => ({ name: 'gl', path: '/gl' } as ProjectConfig),
      forgeOf: () => 'gitlab',
      readMergeRequests: async () => [mr('strike/min-9', 9, { state: 'merged', merged_at: '2026-11-01T00:00:00Z' })],
    };

    await expect(readStrikePrFromListings('/gl', 'MIN-9', deps)).resolves.toBeNull();
  });

  it('a non-polyrepo GitHub project reads the strike branch out of its own PR listing (ac3)', async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => ({ name: 'gh', path: '/gh' } as ProjectConfig),
      forgeOf: () => 'github',
      readAllPullRequests: async () => [ghRow('strike/pan-9', 9), ghRow('feature/pan-9', 10)],
    };

    const result = await readStrikePrFromListings('/gh', 'PAN-9', deps);

    expect(result).toEqual(expect.objectContaining({ number: 9 }));
  });

  it('a failed GitLab member read is tolerated — the GitHub member strike PR still answers (ac4)', async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => POLY,
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async () => null,
      readAllPullRequests: async (repoPath: string) => (repoPath === '/p/skills' ? [ghRow('strike/min-9', 11)] : null),
    };

    const result = await readStrikePrFromListings('/p', 'MIN-9', deps);

    expect(result).toEqual(expect.objectContaining({ number: 11 }));
  });
});
