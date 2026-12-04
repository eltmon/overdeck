/**
 * PAN-5963: ensureMergeSetForIssue adds configured repos the stored merge set
 * lacks. MIN-1169's set was stored with 8 repos; myn-public-docs was added to
 * the project later, review approved it, and the merge door skipped it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoKeys: [] as string[],
}));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'myn', projectPath: '/repo/myn' })),
}));

vi.mock('../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/project-repos.js')>()),
  resolveProjectReposFromResolvedIssue: vi.fn(() => mocks.repoKeys.map((repoKey, index) => ({
    projectKey: 'myn',
    projectPath: '/repo/myn',
    repoKey,
    repoPath: `/repo/myn/${repoKey}`,
    forge: 'gitlab',
    sourceBranch: 'feature/min-1169',
    targetBranch: 'main',
    mergeOrder: index,
    required: true,
  }))),
}));

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../helpers/overdeck-test-db.js';
import { ensureMergeSetForIssue, getMergeSet, upsertMergeSet, withRepoState } from '../../../src/lib/merge-set.js';

let odb: OverdeckTestDb;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  odb.raw().prepare(
    "INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)",
  ).run('MIN-1169', Date.now());
});
afterEach(() => { teardownOverdeckTestDb(odb); });

describe('ensureMergeSetForIssue (PAN-5963)', () => {
  it('adds a repo configured after the merge set was stored, as pending, and persists it', () => {
    mocks.repoKeys = ['api', 'fe'];
    const created = ensureMergeSetForIssue('MIN-1169')!;
    upsertMergeSet(withRepoState(created, 'api', { repoMerge: 'merged', artifactUrl: 'https://gitlab.com/org/api/-/merge_requests/7' }));

    mocks.repoKeys = ['api', 'fe', 'myn-public-docs'];
    const reconciled = ensureMergeSetForIssue('MIN-1169')!;

    expect(reconciled.repos.map(repo => repo.repoKey)).toEqual(['api', 'fe', 'myn-public-docs']);
    expect(reconciled.repos[0]).toEqual(expect.objectContaining({ repoKey: 'api', repoMerge: 'merged' }));
    expect(reconciled.repos[2]).toEqual(expect.objectContaining({
      repoKey: 'myn-public-docs',
      repoReview: 'pending',
      repoMerge: 'pending',
      required: true,
    }));
    expect(getMergeSet('MIN-1169')!.repos.map(repo => repo.repoKey)).toEqual(['api', 'fe', 'myn-public-docs']);
  });

  it('keeps a stored repo the config no longer lists', () => {
    mocks.repoKeys = ['api', 'fe'];
    ensureMergeSetForIssue('MIN-1169');

    mocks.repoKeys = ['api'];
    const reconciled = ensureMergeSetForIssue('MIN-1169')!;

    expect(reconciled.repos.map(repo => repo.repoKey)).toEqual(['api', 'fe']);
  });
});
