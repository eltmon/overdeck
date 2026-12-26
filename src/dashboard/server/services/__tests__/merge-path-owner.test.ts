/**
 * PAN-4970: the one merge-path owner per ready feature. Every dependency is
 * injected — no `vi.mock` — so each test drives exactly the rule it names.
 * The exception is the "default prOf" describe block (PAN-5042): those tests
 * exercise rule 8's *default* dependency, the dynamic import of the server
 * adapter, so they mock it instead of injecting `prOf`.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { PendingAutoMerge, PendingAutoMergeStatus } from '../../../../lib/overdeck/merge-sync.js';
import { mergePathOwner, perPrTrainActiveForProject, type MergePathOwnerDeps } from '../merge-path-owner.js';
import { manualMergeReason } from '../../../../lib/cloister/manual-merge-reason.js';

const derivedIssueStateMocks = vi.hoisted(() => ({
  readOpenRepoPullRequests: vi.fn(),
}));
vi.mock('../derived-issue-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../derived-issue-state.js')>();
  return { ...actual, readOpenRepoPullRequests: derivedIssueStateMocks.readOpenRepoPullRequests };
});

// PAN-6070: rule 8's default for a polyrepo project reads the merge set's identity.
const mergeSetMocks = vi.hoisted(() => ({ mergeSetPrOf: vi.fn() }));
vi.mock('../merge-set-gate.js', () => ({ mergeSetPrOf: mergeSetMocks.mergeSetPrOf }));

const PROJECT_PATH = '/repos/overdeck';
const ISSUE_ID = 'PAN-4970';
const PR_URL = 'https://github.com/eltmon/overdeck/pull/42';

const GITHUB_MONOREPO: ProjectConfig = { name: 'Overdeck', path: PROJECT_PATH };
const POLYREPO: ProjectConfig = { name: 'Poly', path: PROJECT_PATH, workspace: { type: 'polyrepo' } };
/** PAN-6070 review: a polyrepo project auto-merges only once it opts in. */
const POLYREPO_OPTED_IN: ProjectConfig = { ...POLYREPO, auto_merge_polyrepo: true };

function row(status: PendingAutoMergeStatus, overrides: Partial<PendingAutoMerge> = {}): PendingAutoMerge {
  return {
    id: 1,
    issueId: ISSUE_ID,
    prUrl: PR_URL,
    projectKey: 'overdeck',
    forge: 'github',
    status,
    scheduledMergeAt: '2026-11-04T00:00:00Z',
    scheduledAt: '2026-11-04T00:00:00Z',
    headSha: 'abc123',
    ...overrides,
  };
}

function deps(overrides: MergePathOwnerDeps = {}): MergePathOwnerDeps {
  return {
    env: {},
    forgeOf: () => 'github',
    latestAutoMerge: () => null,
    policyRefusal: () => null,
    deftHold: async () => null,
    prOf: async () => ({ url: PR_URL, headSha: 'abc123' }),
    ...overrides,
  };
}

describe('mergePathOwner', () => {
  // owner-rule.ac1
  it('returns per-pr for a pending or merging row in a GitHub monorepo, and for the same row in GitLab or polyrepo', async () => {
    for (const status of ['pending', 'merging'] as const) {
      const d = deps({ latestAutoMerge: () => row(status) });
      await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, d)).resolves.toBe('per-pr');
      await expect(
        mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ ...d, forgeOf: () => 'gitlab' })),
      ).resolves.toBe('per-pr');
      await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, POLYREPO, d)).resolves.toBe('per-pr');
    }
  });

  // owner-rule.ac2
  it('rules 1-3 override a pending row: kill switch, policy refusal, and Deft hold all force batch', async () => {
    const pending = row('pending');

    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({ latestAutoMerge: () => pending, env: { OVERDECK_DISABLE_AUTO_MERGE: '1' } }),
      ),
    ).resolves.toBe('batch');

    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({ latestAutoMerge: () => pending, env: {} }),
      ),
    ).resolves.toBe('per-pr');

    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({
          latestAutoMerge: () => pending,
          policyRefusal: () => ({ status: 412, body: { error: 'UAT is still required before merge' } }),
        }),
      ),
    ).resolves.toBe('batch');

    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({ latestAutoMerge: () => pending, deftHold: async () => `${ISSUE_ID} runs on Deft` }),
      ),
    ).resolves.toBe('batch');
  });

  // owner-rule.ac3
  it('batches a single-repo GitLab forge, a polyrepo project not opted in, or a cancelled row; per-pr for an opted-in polyrepo, merged or no row', async () => {
    await expect(
      mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ forgeOf: () => 'gitlab' })),
    ).resolves.toBe('batch');

    // PAN-6070: a polyrepo merge set auto-merges once its project opts in, so the scheduler owns it.
    await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, POLYREPO, deps())).resolves.toBe('batch');
    await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, POLYREPO_OPTED_IN, deps())).resolves.toBe('per-pr');

    await expect(
      mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ latestAutoMerge: () => row('cancelled') })),
    ).resolves.toBe('batch');

    await expect(
      mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ latestAutoMerge: () => row('merged') })),
    ).resolves.toBe('per-pr');

    await expect(
      mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ latestAutoMerge: () => null })),
    ).resolves.toBe('per-pr');
  });

  it('batches a cancelled PR at any head, and gives a later PR of the issue to the scheduler (PAN-7352)', async () => {
    const owner = (d: MergePathOwnerDeps) => mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps(d));
    await expect(owner({ latestAutoMerge: () => row('cancelled', { headSha: 'old999' }) })).resolves.toBe('batch');
    await expect(owner({ latestAutoMerge: () => row('cancelled', { prUrl: `${PR_URL}0` }) })).resolves.toBe('per-pr');
    // The PR cannot be named: it may be the cancelled one.
    await expect(owner({ latestAutoMerge: () => row('cancelled', { prUrl: `${PR_URL}0` }), prOf: async () => null })).resolves.toBe('batch');
    // A newer row of another PR does not hide the cancel.
    await expect(owner({
      latestAutoMerge: (_id, prUrl) => (prUrl === PR_URL ? row('cancelled') : row('merged', { prUrl: `${PR_URL}0` })),
    })).resolves.toBe('batch');
    // The scheduler wrote its row while the PR was read: it owns the feature, so no batch may take it.
    await expect(owner({
      latestAutoMerge: (_id, prUrl) => (prUrl ? row('pending') : row('cancelled', { prUrl: `${PR_URL}0` })),
    })).resolves.toBe('per-pr');
  });

  // owner-rule.ac4
  it('re-arms a failed/blocked row only at a new PR head', async () => {
    // failed at the same head as the current PR => batch.
    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({
          latestAutoMerge: () => row('failed', { headSha: 'abc123' }),
          prOf: async () => ({ url: PR_URL, headSha: 'abc123' }),
        }),
      ),
    ).resolves.toBe('batch');

    // failed with no recorded head => batch, can't tell old from new.
    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({
          latestAutoMerge: () => row('failed', { headSha: undefined }),
          prOf: async () => ({ url: PR_URL, headSha: 'abc123' }),
        }),
      ),
    ).resolves.toBe('batch');

    // failed, but the PR head moved on => per-pr, the push re-arms it.
    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({
          latestAutoMerge: () => row('failed', { headSha: 'abc123' }),
          prOf: async () => ({ url: PR_URL, headSha: 'def456' }),
        }),
      ),
    ).resolves.toBe('per-pr');

    // blocked at the same head => per-pr, the gate passing now clears the block.
    await expect(
      mergePathOwner(
        ISSUE_ID,
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({
          latestAutoMerge: () => row('blocked', { headSha: 'abc123' }),
          prOf: async () => ({ url: PR_URL, headSha: 'abc123' }),
        }),
      ),
    ).resolves.toBe('per-pr');
  });

  it('upper-cases the issue id before every dependency call', async () => {
    const seen: string[] = [];
    await mergePathOwner(
      'pan-4970',
      PROJECT_PATH,
      GITHUB_MONOREPO,
      deps({
        policyRefusal: (id) => {
          seen.push(id);
          return null;
        },
        deftHold: async (id) => {
          seen.push(id);
          return null;
        },
        latestAutoMerge: (id) => {
          seen.push(id);
          return null;
        },
      }),
    );
    expect(seen).toEqual([ISSUE_ID, ISSUE_ID, ISSUE_ID]);
  });
});

describe('mergePathOwner default prOf (PAN-5042)', () => {
  it('reads the open listing and resolves the PR by headRefName (ac1)', async () => {
    derivedIssueStateMocks.readOpenRepoPullRequests.mockResolvedValue([
      { number: 9, state: 'OPEN', headRefName: 'feature/pan-9', url: 'u', headRefOid: 'abc' },
    ]);
    const d = deps({ latestAutoMerge: () => row('failed', { headSha: 'old-sha', prUrl: 'u' }) });
    delete d.prOf;

    await expect(mergePathOwner('PAN-9', PROJECT_PATH, GITHUB_MONOREPO, d)).resolves.toBe('per-pr');
    expect(derivedIssueStateMocks.readOpenRepoPullRequests).toHaveBeenCalledWith(PROJECT_PATH);
  });

  it('returns batch, never throws, when the open listing read fails (ac2)', async () => {
    derivedIssueStateMocks.readOpenRepoPullRequests.mockResolvedValue(null);
    const d = deps({ latestAutoMerge: () => row('failed', { headSha: 'old-sha' }) });
    delete d.prOf;

    await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, d)).resolves.toBe('batch');
  });

  it('reads a polyrepo row by its merge-set identity, not the wrapper listing (PAN-6070)', async () => {
    mergeSetMocks.mergeSetPrOf.mockResolvedValue({ url: 'https://gitlab.com/org/fe/-/merge_requests/7', headSha: 'new-merge-set-head' });
    derivedIssueStateMocks.readOpenRepoPullRequests.mockClear();
    const d = deps({ latestAutoMerge: () => row('blocked', { headSha: 'old-merge-set-head', prUrl: 'https://gitlab.com/org/fe/-/merge_requests/7' }) });
    delete d.prOf;

    await expect(mergePathOwner(ISSUE_ID, PROJECT_PATH, POLYREPO_OPTED_IN, d)).resolves.toBe('per-pr');
    expect(mergeSetMocks.mergeSetPrOf).toHaveBeenCalledWith(ISSUE_ID);
    expect(derivedIssueStateMocks.readOpenRepoPullRequests).not.toHaveBeenCalled();
  });
});

describe('perPrTrainActiveForProject', () => {
  it('is false when the kill switch is set or a single-repo forge is GitLab; true for polyrepo (PAN-6070)', async () => {
    await expect(
      perPrTrainActiveForProject(PROJECT_PATH, GITHUB_MONOREPO, deps({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' } })),
    ).resolves.toBe(false);
    await expect(
      perPrTrainActiveForProject(PROJECT_PATH, GITHUB_MONOREPO, deps({ forgeOf: () => 'gitlab' })),
    ).resolves.toBe(false);
    await expect(perPrTrainActiveForProject(PROJECT_PATH, POLYREPO_OPTED_IN, deps())).resolves.toBe(true);
    await expect(perPrTrainActiveForProject(PROJECT_PATH, POLYREPO, deps())).resolves.toBe(false);
    await expect(perPrTrainActiveForProject(PROJECT_PATH, POLYREPO_OPTED_IN, deps({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' } }))).resolves.toBe(false);
  });

  it('is true for an unheld GitHub, single-repo project', async () => {
    await expect(perPrTrainActiveForProject(PROJECT_PATH, GITHUB_MONOREPO, deps())).resolves.toBe(true);
  });

  it('never calls a throwing forgeOf when the kill switch or polyrepo already decides', async () => {
    const forgeOf = vi.fn(() => {
      throw new Error('forgeOf must not be called');
    });
    await expect(
      perPrTrainActiveForProject(
        PROJECT_PATH,
        GITHUB_MONOREPO,
        deps({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' }, forgeOf }),
      ),
    ).resolves.toBe(false);
    await expect(perPrTrainActiveForProject(PROJECT_PATH, POLYREPO_OPTED_IN, deps({ forgeOf }))).resolves.toBe(true);
    await expect(perPrTrainActiveForProject(PROJECT_PATH, POLYREPO, deps({ forgeOf }))).resolves.toBe(false);
    expect(forgeOf).not.toHaveBeenCalled();
  });
});

describe('manualMergeReason (PAN-5965)', () => {
  const github = () => 'github' as const;
  const gitlab = () => 'gitlab' as const;

  it('returns disabled when the kill switch is set, even with polyrepo and a GitLab forge', () => {
    expect(
      manualMergeReason({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' }, workspaceType: 'polyrepo', forge: gitlab }),
    ).toBe('disabled');
  });

  it('returns polyrepo for a polyrepo workspace that has not opted in, null once it has (PAN-6070)', () => {
    expect(manualMergeReason({ env: {}, workspaceType: 'polyrepo', forge: gitlab })).toBe('polyrepo');
    expect(manualMergeReason({ env: {}, workspaceType: 'polyrepo', forge: gitlab, polyrepoAutoMerge: true })).toBeNull();
  });

  it('returns null for a GitHub monorepo', () => {
    expect(manualMergeReason({ env: {}, workspaceType: undefined, forge: github })).toBeNull();
  });

  it('returns gitlab for a GitLab monorepo', () => {
    expect(manualMergeReason({ env: {}, workspaceType: undefined, forge: gitlab })).toBe('gitlab');
  });

  it('never calls forge when the kill switch or polyrepo already decides', () => {
    const forge = vi.fn(() => {
      throw new Error('forge must not be called');
    });
    expect(manualMergeReason({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' }, workspaceType: undefined, forge })).toBe(
      'disabled',
    );
    expect(manualMergeReason({ env: {}, workspaceType: 'polyrepo', forge })).toBe('polyrepo');
    expect(manualMergeReason({ env: {}, workspaceType: 'polyrepo', forge, polyrepoAutoMerge: true })).toBeNull();
    expect(forge).not.toHaveBeenCalled();
  });
});

describe('mergePathOwner with the PAN-4753 D4 route rule', () => {
  async function ownerWith(opts: { trainOn: boolean; labels?: string[] }) {
    const { autoMergePolicyRefusal } = await import('../auto-merge-door-policy.js');
    const policyRefusal = (issueId: string) => autoMergePolicyRefusal(issueId, {
      getIssueLabels: () => opts.labels ?? [],
      getProjectAutoMergeDefault: () => 'auto',
      isRequireUatBeforeMerge: () => false,
      isIssueClosed: () => false,
      isTrainOn: () => opts.trainOn,
      droppedFromBatch: () => false,
    });
    return mergePathOwner(ISSUE_ID, PROJECT_PATH, GITHUB_MONOREPO, deps({ policyRefusal }));
  }

  it('gives every normal feature to the per-PR path while the train is off', async () => {
    await expect(ownerWith({ trainOn: false })).resolves.toBe('per-pr');
  });

  it('gives a normal feature to the batch while the train is on', async () => {
    await expect(ownerWith({ trainOn: true })).resolves.toBe('batch');
  });

  it('keeps a high-priority feature on the per-PR path while the train is on', async () => {
    await expect(ownerWith({ trainOn: true, labels: ['blocks-main'] })).resolves.toBe('per-pr');
  });
});
