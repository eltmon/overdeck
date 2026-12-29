import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canStartUatTrainReconciler,
  getUatCandidatePayload,
  getUatGenerationsPayload,
  PROMOTE_MEMBER_READ_DEADLINE_MS,
  postUatGenerationPromotePayload,
  resolveUatProjectRoot,
  runUatTrainReconcile,
  runUatTrainReconcileAllProjects,
  startUatTrainReconciler,
  stopUatTrainReconciler,
} from '../uat-train.js';
import { ReadySetUnavailableError } from '../../../../lib/overdeck/ready-set.js';
import { recordGitHubRefusal } from '../../../../lib/github-quota/pause-gate.js';
import type { UatReconcilerDeps } from '../../../../lib/cloister/uat-reconciler.js';
import type { UatGeneration } from '../../../../lib/overdeck/merge-types.js';
import type { PromoteResult } from '../../../../lib/cloister/uat-promote.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  findProjectByPath: vi.fn(),
  getDashboardIdentity: vi.fn(),
  listUatGenerations: vi.fn(),
  probeUatStack: vi.fn(),
  teardownUatStack: vi.fn(),
  promoteUatGeneration: vi.fn(),
  buildUatPromoteGitDeps: vi.fn(),
  buildUatGenerationStore: vi.fn(),
  getUatGeneration: vi.fn(),
  findXBriefByIssue: vi.fn(),
  readXBriefDocument: vi.fn(),
  invalidateXBriefIndex: vi.fn(),
  getWorkspaceInfoForIssue: vi.fn(),
  reviewRecordEligibility: vi.fn(),
  isMergeTrainEnabledForProject: vi.fn(),
  listReadyIssuesForProject: vi.fn(),
  reconcileUatGenerations: vi.fn(),
  assemblePolyrepoUatGeneration: vi.fn(),
  buildPolyrepoGitDeps: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  resolveProjectReposFromResolvedIssue: vi.fn(),
  hasUncleanedTerminalUatGeneration: vi.fn(),
  runAutoMergeSchedulerTick: vi.fn(),
  evaluateIssueMergeGate: vi.fn(),
  getDerivedIssueState: vi.fn(),
  mergePathOwner: vi.fn(),
  requireUat: vi.fn(() => false),
  cachedIssueLabels: vi.fn((): readonly string[] => []),
  appendPipelineEntry: vi.fn(),
  memberReviewedHeadsRefusal: vi.fn(async (): Promise<string | null> => null),
  pinReadySetToReviewedHeads: vi.fn(async (features: unknown[]) => features),
  reportDroppedMember: vi.fn(),
  orderPolyrepoQueue: vi.fn(),
  listProjectsSync: vi.fn(),
  readOpenRepoPullRequests: vi.fn(),
  gitHubOnlyContributions: vi.fn((): unknown[] | null => null),
  gitHubOnlyMemberRefusal: vi.fn(async (): Promise<string | null> => null),
}));

// PAN-5641: the GitHub-only member check has its own tests (uat-promote-github-members.test.ts).
vi.mock('../uat-promote-github-members.js', () => ({
  gitHubOnlyContributions: mocks.gitHubOnlyContributions,
  gitHubOnlyMemberRefusal: mocks.gitHubOnlyMemberRefusal,
}));

// PAN-5786: the reviewed-heads checks have their own tests (uat-reviewed-heads.test.ts); here
// they pass every member through unless a test says otherwise, and no import touches the database.
vi.mock('../uat-reviewed-heads.js', async (importOriginal) => ({
  keepPinnedFeatures: (await importOriginal<typeof import('../uat-reviewed-heads.js')>()).keepPinnedFeatures,
  memberReviewedHeadsRefusal: mocks.memberReviewedHeadsRefusal,
  pinReadySetToReviewedHeads: mocks.pinReadySetToReviewedHeads,
  reportDroppedMember: mocks.reportDroppedMember,
}));
// The real queue unless a test hands the reconciler its own.
vi.mock('../polyrepo-queue.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../polyrepo-queue.js')>();
  mocks.orderPolyrepoQueue.mockImplementation(original.orderPolyrepoQueue);
  return { ...original, orderPolyrepoQueue: mocks.orderPolyrepoQueue };
});
vi.mock('../../../../lib/cloister/review-records-legacy-import.js', () => ({ ensureLegacyReviewImport: vi.fn(async () => undefined) }));

// PAN-4753 WI-9: the promote stack gate reads the global UAT setting, the cached
// issue labels, and journals an override; pin all three so no host state leaks in.
vi.mock('../../../../lib/overdeck/control-settings.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/overdeck/control-settings.js')>(),
  isFlywheelRequireUatBeforeMerge: () => mocks.requireUat(),
}));

vi.mock('../auto-merge-door-policy.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../auto-merge-door-policy.js')>(),
  cachedIssueLabels: (issueId: string) => mocks.cachedIssueLabels(issueId),
}));

vi.mock('../../../../lib/cloister/pipeline-journal.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/cloister/pipeline-journal.js')>(),
  appendPipelineEntry: (...args: unknown[]) => mocks.appendPipelineEntry(...args),
}));

vi.mock('../../../../lib/cloister/merge-gate.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/cloister/merge-gate.js')>(),
  evaluateIssueMergeGate: (...args: unknown[]) => mocks.evaluateIssueMergeGate(...args),
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/projects.js')>();
  mocks.listProjectsSync.mockImplementation(original.listProjectsSync);
  return {
    ...original,
    findProjectByPath: mocks.findProjectByPath,
    resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
    listProjectsSync: mocks.listProjectsSync,
  };
});

vi.mock('../../../../lib/project-repos.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/project-repos.js')>();
  return {
    ...original,
    resolveProjectReposFromResolvedIssue: mocks.resolveProjectReposFromResolvedIssue,
  };
});

vi.mock('../../../../lib/cloister/uat-reconciler.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/cloister/uat-reconciler.js')>();
  return {
    ...original,
    reconcileUatGenerations: mocks.reconcileUatGenerations,
  };
});

vi.mock('../merge-path-owner.js', () => ({
  mergePathOwner: mocks.mergePathOwner,
}));

vi.mock('../../../../lib/cloister/uat-polyrepo-engine.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/cloister/uat-polyrepo-engine.js')>();
  return {
    ...original,
    assemblePolyrepoUatGeneration: mocks.assemblePolyrepoUatGeneration,
  };
});

vi.mock('../../identity.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../identity.js')>();
  return {
    ...original,
    getDashboardIdentity: mocks.getDashboardIdentity,
  };
});

// uat-train.ts now imports listUatGenerations from overdeck/merge-sync (not database/uat-generations-db)
vi.mock('../../../../lib/overdeck/merge-sync.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/overdeck/merge-sync.js')>();
  return {
    ...original,
    getUatGeneration: mocks.getUatGeneration,
    listUatGenerations: mocks.listUatGenerations,
    isMergeTrainEnabledForProject: mocks.isMergeTrainEnabledForProject,
    hasUncleanedTerminalUatGeneration: mocks.hasUncleanedTerminalUatGeneration,
  };
});

vi.mock('../../../../lib/cloister/uat-stack.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/cloister/uat-stack.js')>();
  return {
    ...original,
    probeUatStack: mocks.probeUatStack,
    teardownUatStack: mocks.teardownUatStack,
  };
});

vi.mock('../../../../lib/cloister/uat-promote.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/cloister/uat-promote.js')>();
  return {
    ...original,
    promoteUatGeneration: mocks.promoteUatGeneration,
    buildUatPromoteGitDeps: mocks.buildUatPromoteGitDeps,
  };
});


// PAN-3917: the candidate list is the forge's — every open PR that is
// approved, green, and mergeable — not a record-backed eligibility scan.
vi.mock('../derived-issue-state.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../derived-issue-state.js')>();
  return {
    ...original,
    listReadyIssuesForProject: async (...args: unknown[]) => mocks.listReadyIssuesForProject(...args),
    getDerivedIssueState: (...args: unknown[]) => mocks.getDerivedIssueState(...args),
  };
});

vi.mock('../../../../lib/overdeck/pr-listing.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/overdeck/pr-listing.js')>();
  mocks.readOpenRepoPullRequests.mockImplementation(original.readOpenRepoPullRequests);
  return { ...original, readOpenRepoPullRequests: mocks.readOpenRepoPullRequests };
});

vi.mock('../../../../lib/flywheel-merge-order.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/flywheel-merge-order.js')>();
  return {
    ...original,
    reviewRecordEligibility: mocks.reviewRecordEligibility,
    listReadyIssuesForProject: mocks.listReadyIssuesForProject,
  };
});

vi.mock('../../../../lib/cloister/uat-generation-deps.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/cloister/uat-generation-deps.js')>();
  return {
    ...original,
    buildUatGenerationStore: mocks.buildUatGenerationStore,
    buildPolyrepoGitDeps: mocks.buildPolyrepoGitDeps,
  };
});

vi.mock('../../../../lib/xbrief/xbrief-index.js', () => ({
  findXBriefByIssue: mocks.findXBriefByIssue,
  readXBriefDocument: mocks.readXBriefDocument,
  invalidateXBriefIndex: mocks.invalidateXBriefIndex,
}));

vi.mock('../../routes/workspaces.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../routes/workspaces.js')>();
  return {
    ...original,
    getWorkspaceInfoForIssue: mocks.getWorkspaceInfoForIssue,
  };
});

function gen(members: UatGeneration['members']): UatGeneration {
  return {
    name: 'uat/pan-otter-0610',
    worktreePath: '/proj/workspaces/uat-pan-otter-0610',
    projectRoot: process.cwd(),
    baseSha: 'main-sha',
    status: 'ready',
    members,
    heldOut: [],
    resolutions: [],
    stackStartedAt: null,
    cleanedAt: null,
    createdAt: '2026-06-10T00:00:00.000Z',
    updatedAt: '2026-06-10T00:00:00.000Z',
  };
}

function doc(title: string) {
  return {
    xBRIEFInfo: {},
    plan: {
      id: 'PAN-X',
      title: 'Plan',
      status: 'proposed',
      items: [{
        id: 'item',
        title: 'Item',
        status: 'pending',
        subItems: [{
          id: 'item.ac',
          title,
          status: 'pending',
          metadata: { kind: 'acceptance_criterion' },
        }],
      }],
    },
  };
}

describe('getUatGenerationsPayload', () => {
  let tmp: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findProjectByPath.mockReturnValue(null);
    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: process.cwd(), mode: 'primary' });
    mocks.probeUatStack.mockResolvedValue({ status: 'absent', frontendUrl: 'https://uat-pan-otter-0610.overdeck.localhost' });
    mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: false, isRemote: false });
  });

  afterEach(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  // PAN-3093: the payload gains per-repo detail additively so the follow-up
  // presentation work has data to render.
  it('projects per-repo generation detail onto the payload', async () => {
    const polyGen = {
      ...gen([]),
      repos: [
        {
          repoKey: 'fe', repoPath: '/repos/myn/fe', branch: 'uat/min-otter-0727',
          baseSha: 'aaa1111', targetBranch: 'main',
          worktreePath: '/repos/myn/workspaces/uat-min-otter-0727/fe',
          mergeOrder: 0, promotedAt: null, mergeSha: null,
        },
      ],
    } as UatGeneration;
    mocks.listUatGenerations.mockReturnValue([polyGen]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload[0]!.repos).toEqual([{
      repoKey: 'fe',
      branch: 'uat/min-otter-0727',
      baseSha: 'aaa1111',
      targetBranch: 'main',
      mergeOrder: 0,
      promotedAt: null,
      mergeSha: null,
    }]);
    // Absolute server paths must not leave the process.
    expect(JSON.stringify(payload[0]!.repos)).not.toContain('/repos/myn');
  });

  // PAN-4753 WI-3: the train UI shows why a batch was voided or superseded.
  it('carries the stored status reason, and null when none was stored', async () => {
    mocks.listUatGenerations.mockReturnValue([
      { ...gen([]), name: 'uat/pan-voided-1114', status: 'invalidated', statusReason: 'PAN-1 was merged on its own, outside the batch' } as UatGeneration,
      { ...gen([]), name: 'uat/pan-live-1114', status: 'ready' } as UatGeneration,
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload.map((p) => [p.name, p.statusReason])).toEqual([
      ['uat/pan-voided-1114', 'PAN-1 was merged on its own, outside the batch'],
      ['uat/pan-live-1114', null],
    ]);
  });

  it('says "partially promoted: resume promote" for a ready batch with a landed repo (PAN-5995)', async () => {
    const landed = { repoKey: 'fe', repoPath: '/repos/myn/fe', branch: 'uat/pan-half-1203', baseSha: 'a', targetBranch: 'main', worktreePath: '/repos/myn/workspaces/uat-pan-half-1203/fe', mergeOrder: 0, promotedAt: '2026-12-03T10:00:00.000Z', mergeSha: 'm1' };
    const pending = { ...landed, repoKey: 'api', repoPath: '/repos/myn/api', mergeOrder: 1, promotedAt: null, mergeSha: null };
    mocks.listUatGenerations.mockReturnValue([
      { ...gen([]), name: 'uat/pan-half-1203', status: 'ready', repos: [landed, pending] } as UatGeneration,
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload.map((p) => [p.name, p.statusReason])).toEqual([['uat/pan-half-1203', 'partially promoted: resume promote']]);
  });

  it('scans 50 rows for the board and 10 rows otherwise (PAN-5364)', async () => {
    mocks.listUatGenerations.mockReturnValue([]);

    await getUatGenerationsPayload('/repos/myn', { board: { now: Date.parse('2026-11-15T12:00:00.000Z') } });
    expect(mocks.listUatGenerations).toHaveBeenLastCalledWith({ projectRoot: '/repos/myn', limit: 50 });

    await getUatGenerationsPayload('/repos/myn');
    expect(mocks.listUatGenerations).toHaveBeenLastCalledWith({ projectRoot: '/repos/myn', limit: 10 });
  });

  it('carries voidedBy for an invalidated batch only (PAN-5364)', async () => {
    mocks.listUatGenerations.mockReturnValue([
      { ...gen([]), name: 'uat/pan-voided-1115', status: 'invalidated', voidedBy: 'uat/a' } as UatGeneration,
      { ...gen([]), name: 'uat/pan-merged-1115', status: 'promoted', voidedBy: 'uat/b' } as UatGeneration,
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload.map((p) => [p.name, p.voidedBy])).toEqual([
      ['uat/pan-voided-1115', 'uat/a'],
      ['uat/pan-merged-1115', null],
    ]);
  });

  it('projects the synthesized single repo for a monorepo generation', async () => {
    // The store always yields at least one entry, so the payload shape is the
    // same whether or not the project is polyrepo.
    const monoGen = {
      ...gen([]),
      repos: [{
        repoKey: 'overdeck', repoPath: '/proj', branch: 'uat/pan-otter-0610',
        baseSha: 'main-sha', targetBranch: 'main',
        worktreePath: '/proj/workspaces/uat-pan-otter-0610',
        mergeOrder: 0, promotedAt: null, mergeSha: null,
      }],
    } as UatGeneration;
    mocks.listUatGenerations.mockReturnValue([monoGen]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload[0]!.repos).toHaveLength(1);
    expect(payload[0]!.repos[0]!.repoKey).toBe('overdeck');
  });

  // PAN-1696 review finding: once this payload started serving every tracked
  // project, resolving each member's xBRIEF against the DASHBOARD's repo left
  // every non-PAN batch with an empty "What to UAT" checklist.
  it("resolves acceptance criteria in the generation's own project, not the dashboard's", async () => {
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'MIN-831', title: 'Compass', branch: 'feature/min-831', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    await getUatGenerationsPayload('/repos/myn');

    // The lookup root must be the MYN repo the caller asked for.
    expect(mocks.findXBriefByIssue).toHaveBeenCalledWith('/repos/myn', 'MIN-831');
    expect(mocks.listUatGenerations).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: '/repos/myn' }),
    );
  });

  // PAN-3165: an unresolvable spec must not be reported as a plan that listed
  // no criteria — the UAT panel renders that as a factual claim and deletes the
  // operator's checklist.
  it('marks a member whose spec cannot be resolved as planResolved: false', async () => {
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'PAN-3158', title: 'Cedar', branch: 'feature/pan-3158', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload[0]!.members[0]!.planResolved).toBe(false);
    expect(payload[0]!.members[0]!.acceptanceCriteria).toEqual([]);
  });

  it('marks a member whose spec resolves as planResolved: true', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pan-uat-train-'));
    const specPath = join(tmp, 'PAN-3158.xbrief.json');
    await writeFile(specPath, '{}');
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'PAN-3158', title: 'Cedar', branch: 'feature/pan-3158', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed({
      path: specPath,
      lifecycleDir: 'proposed',
      issueId: 'PAN-3158',
      slug: 'cedar',
      date: '2026-07-26',
      filename: 'PAN-3158.xbrief.json',
    }));
    mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('Given a member, when read, then 14 criteria') as never));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload[0]!.members[0]!.planResolved).toBe(true);
    expect(payload[0]!.members[0]!.acceptanceCriteria).toEqual([
      { title: 'Given a member, when read, then 14 criteria', status: 'pending' },
    ]);
  });

  it('returns generations without flywheel run active (PAN-1696: reconciler-decouple.ac4)', async () => {
    // With reconciler-decouple, generations are visible regardless of flywheel run state
    const generation = gen([
      { issueId: 'PAN-1', title: 'One', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 },
    ]);
    mocks.listUatGenerations.mockReturnValue([generation]);
    // For a ready generation, probeUatStack succeeds; AC items get cached empty list
    mocks.probeUatStack.mockResolvedValue({ status: 'running', frontendUrl: 'http://test' });

    const result = await getUatGenerationsPayload();

    // Should return the generation even without a flywheel run
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe(generation.name);
    expect(mocks.listUatGenerations).toHaveBeenCalled();
  });

  it('bounds member xBRIEF reads and reuses unchanged checklist summaries', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pan-uat-train-'));
    const pathByIssue = new Map<string, string>();
    const members = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const issueId = `PAN-${index + 1}`;
      const path = join(tmp!, `${issueId}.xbrief.json`);
      await writeFile(path, '{}');
      pathByIssue.set(issueId, path);
      return { issueId, title: issueId, branch: `feature/pan-${index + 1}`, headSha: `h${index + 1}`, mergeOrder: index + 1 };
    }));
    let activeReads = 0;
    let maxActiveReads = 0;

    mocks.listUatGenerations.mockReturnValue([gen(members)]);
    mocks.findXBriefByIssue.mockImplementation((_root: string, issueId: string) => Effect.succeed({
      path: pathByIssue.get(issueId)!,
      lifecycleDir: 'proposed',
      issueId,
      slug: issueId.toLowerCase(),
      date: '2026-06-10',
      filename: `${issueId}.xbrief.json`,
    }));
    mocks.readXBriefDocument.mockImplementation((path: string) => Effect.promise(async () => {
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await new Promise((resolve) => setTimeout(resolve, 1));
      activeReads -= 1;
      return doc(`AC for ${path}`) as never;
    }));

    const first = await getUatGenerationsPayload();
    const second = await getUatGenerationsPayload();

    expect(first[0]!.members).toHaveLength(8);
    expect(second[0]!.members[0]!.acceptanceCriteria).toEqual(first[0]!.members[0]!.acceptanceCriteria);
    expect(maxActiveReads).toBeLessThanOrEqual(4);
    expect(mocks.findXBriefByIssue).toHaveBeenCalledTimes(8);
    expect(mocks.readXBriefDocument).toHaveBeenCalledTimes(8);
  });

  // PAN-4799: a batch member's spec is committed on its feature branch and
  // reaches the project root only once its PR merges, so the batch worktree
  // (every member merged in) is tried before the project root.
  it("reads a member's spec from the batch worktree when it exists", async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pan-uat-train-'));
    const specPath = join(tmp, 'PAN-9000.xbrief.json');
    await writeFile(specPath, '{}');
    const batchGen = { ...gen([{ issueId: 'PAN-9000', title: 'Batch', branch: 'feature/pan-9000', headSha: 'h1', mergeOrder: 1 }]), worktreePath: tmp };
    mocks.listUatGenerations.mockReturnValue([batchGen]);
    mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(root === tmp
      ? { path: specPath, lifecycleDir: 'proposed', issueId: 'PAN-9000', slug: 'batch', date: '2026-11-02', filename: 'PAN-9000.xbrief.json' }
      : null));
    mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('From the batch worktree') as never));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(mocks.findXBriefByIssue).toHaveBeenNthCalledWith(1, tmp, 'PAN-9000');
    expect(payload[0]!.members[0]!.planResolved).toBe(true);
    expect(payload[0]!.members[0]!.acceptanceCriteria).toEqual([{ title: 'From the batch worktree', status: 'pending' }]);
  });

  it('falls back to the member\'s feature workspace when no batch worktree exists', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pan-uat-train-'));
    const specPath = join(tmp, 'PAN-9001.xbrief.json');
    await writeFile(specPath, '{}');
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'PAN-9001', title: 'Workspace', branch: 'feature/pan-9001', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: tmp });
    mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(root === tmp
      ? { path: specPath, lifecycleDir: 'proposed', issueId: 'PAN-9001', slug: 'workspace', date: '2026-11-02', filename: 'PAN-9001.xbrief.json' }
      : null));
    mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('From the feature workspace') as never));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(mocks.findXBriefByIssue).toHaveBeenCalledWith(tmp, 'PAN-9001');
    expect(payload[0]!.members[0]!.planResolved).toBe(true);
  });

  it('falls back to the project root for an already-merged member', async () => {
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'PAN-9002', title: 'Merged', branch: 'feature/pan-9002', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    await getUatGenerationsPayload('/repos/myn');

    expect(mocks.findXBriefByIssue).toHaveBeenCalledTimes(1);
    expect(mocks.findXBriefByIssue).toHaveBeenCalledWith('/repos/myn', 'PAN-9002');
  });

  it('keeps planResolved false when no root has the spec', async () => {
    mocks.listUatGenerations.mockReturnValue([
      gen([{ issueId: 'PAN-9003', title: 'Missing', branch: 'feature/pan-9003', headSha: 'h1', mergeOrder: 1 }]),
    ]);
    mocks.findXBriefByIssue.mockReturnValue(Effect.succeed(null));

    const payload = await getUatGenerationsPayload('/repos/myn');

    expect(payload[0]!.members[0]!.planResolved).toBe(false);
    expect(payload[0]!.members[0]!.acceptanceCriteria).toEqual([]);
  });

  // PAN-4799 W2b (D4): a fallback hit is never cached, so a spec that later
  // shows up in a higher-priority root always wins on the next poll.
  it('prefers a spec that appears in the batch worktree over a cached fallback', async () => {
    const batchDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-batch-'));
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-ws-'));
    try {
      const workspaceSpecPath = join(workspaceDir, 'PAN-9100.xbrief.json');
      await writeFile(workspaceSpecPath, '{}');
      const batchSpecPath = join(batchDir, 'PAN-9100.xbrief.json');
      const batchGen = { ...gen([{ issueId: 'PAN-9100', title: 'Prefer', branch: 'feature/pan-9100', headSha: 'h1', mergeOrder: 1 }]), worktreePath: batchDir };
      mocks.listUatGenerations.mockReturnValue([batchGen]);
      mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspaceDir });

      let batchHasSpec = false;
      mocks.findXBriefByIssue.mockImplementation((root: string) => {
        if (root === batchDir) {
          return Effect.succeed(batchHasSpec
            ? { path: batchSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9100', slug: 'prefer', date: '2026-11-02', filename: 'PAN-9100.xbrief.json' }
            : null);
        }
        if (root === workspaceDir) {
          return Effect.succeed({ path: workspaceSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9100', slug: 'prefer', date: '2026-11-02', filename: 'PAN-9100.xbrief.json' });
        }
        return Effect.succeed(null);
      });
      mocks.readXBriefDocument.mockImplementation((path: string) => Effect.succeed(
        doc(path === batchSpecPath ? 'From the batch worktree' : 'From the workspace fallback') as never,
      ));

      const poll1 = await getUatGenerationsPayload('/repos/myn');
      expect(poll1[0]!.members[0]!.acceptanceCriteria).toEqual([{ title: 'From the workspace fallback', status: 'pending' }]);

      await writeFile(batchSpecPath, '{}');
      batchHasSpec = true;
      const poll2 = await getUatGenerationsPayload('/repos/myn');
      expect(poll2[0]!.members[0]!.acceptanceCriteria).toEqual([{ title: 'From the batch worktree', status: 'pending' }]);
    } finally {
      await rm(batchDir, { recursive: true, force: true });
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('falls through to the next root on the same poll once a cached workspace is reaped', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-ws-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-proj-'));
    try {
      const workspaceSpecPath = join(workspaceDir, 'PAN-9101.xbrief.json');
      await writeFile(workspaceSpecPath, '{}');
      const projectSpecPath = join(projectDir, 'PAN-9101.xbrief.json');
      await writeFile(projectSpecPath, '{}');
      mocks.listUatGenerations.mockReturnValue([
        gen([{ issueId: 'PAN-9101', title: 'Reaped', branch: 'feature/pan-9101', headSha: 'h1', mergeOrder: 1 }]),
      ]);
      mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspaceDir });
      mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(root === workspaceDir
        ? { path: workspaceSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9101', slug: 'reaped', date: '2026-11-02', filename: 'PAN-9101.xbrief.json' }
        : null));
      mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('From the workspace') as never));

      const poll1 = await getUatGenerationsPayload(projectDir);
      expect(poll1[0]!.members[0]!.planResolved).toBe(true);

      await rm(workspaceDir, { recursive: true, force: true });
      mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(root === projectDir
        ? { path: projectSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9101', slug: 'reaped', date: '2026-11-02', filename: 'PAN-9101.xbrief.json' }
        : null));
      mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('From the project root') as never));

      const poll2 = await getUatGenerationsPayload(projectDir);
      expect(poll2[0]!.members[0]!.planResolved).toBe(true);
      expect(poll2[0]!.members[0]!.acceptanceCriteria).toEqual([{ title: 'From the project root', status: 'pending' }]);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('recovers from a stale index entry for a deleted spec', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-ws-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-proj-'));
    try {
      // Never written: the index still points at it, but the file is gone.
      const staleSpecPath = join(workspaceDir, 'PAN-9102.xbrief.json');
      const realSpecPath = join(projectDir, 'PAN-9102.xbrief.json');
      await writeFile(realSpecPath, '{}');
      mocks.listUatGenerations.mockReturnValue([
        gen([{ issueId: 'PAN-9102', title: 'Stale', branch: 'feature/pan-9102', headSha: 'h1', mergeOrder: 1 }]),
      ]);
      mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspaceDir });
      mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(
        root === workspaceDir
          ? { path: staleSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9102', slug: 'stale', date: '2026-11-02', filename: 'PAN-9102.xbrief.json' }
          : root === projectDir
            ? { path: realSpecPath, lifecycleDir: 'proposed', issueId: 'PAN-9102', slug: 'stale', date: '2026-11-02', filename: 'PAN-9102.xbrief.json' }
            : null,
      ));
      mocks.readXBriefDocument.mockReturnValue(Effect.succeed(doc('Recovered from the project root') as never));

      const payload = await getUatGenerationsPayload(projectDir);

      expect(mocks.invalidateXBriefIndex).toHaveBeenCalledWith(workspaceDir);
      expect(payload[0]!.members[0]!.planResolved).toBe(true);
      expect(payload[0]!.members[0]!.acceptanceCriteria).toEqual([{ title: 'Recovered from the project root', status: 'pending' }]);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('stops at a broken spec instead of falling through', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pan-uat-train-ws-'));
    try {
      const specPath = join(workspaceDir, 'PAN-9103.xbrief.json');
      await writeFile(specPath, '{}');
      mocks.listUatGenerations.mockReturnValue([
        gen([{ issueId: 'PAN-9103', title: 'Broken', branch: 'feature/pan-9103', headSha: 'h1', mergeOrder: 1 }]),
      ]);
      mocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspaceDir });
      mocks.findXBriefByIssue.mockImplementation((root: string) => Effect.succeed(root === workspaceDir
        ? { path: specPath, lifecycleDir: 'proposed', issueId: 'PAN-9103', slug: 'broken', date: '2026-11-02', filename: 'PAN-9103.xbrief.json' }
        : null));
      mocks.readXBriefDocument.mockReturnValue(Effect.fail(new Error('malformed xBRIEF JSON')) as never);

      const payload = await getUatGenerationsPayload('/repos/myn');

      expect(payload[0]!.members[0]!.planResolved).toBe(false);
      expect(mocks.findXBriefByIssue).toHaveBeenCalledTimes(1);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('getUatCandidatePayload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findProjectByPath.mockReturnValue(null);
    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: process.cwd(), mode: 'primary' });
  });

  it('returns the newest ready generation as the active UAT candidate', async () => {
    mocks.listUatGenerations.mockReturnValue([gen([
      { issueId: 'PAN-1', title: 'One', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 },
      { issueId: 'PAN-2', title: 'Two', branch: 'feature/pan-2', headSha: 'h2', mergeOrder: 2 },
    ])]);

    await expect(getUatCandidatePayload()).resolves.toEqual({
      branchName: 'uat/pan-otter-0610',
      bundled: ['PAN-1', 'PAN-2'],
      status: 'ready',
    });
    expect(mocks.listUatGenerations).toHaveBeenCalledWith({
      projectRoot: resolveUatProjectRoot(),
      statuses: ['ready'],
      limit: 1,
    });
  });

  it('returns null when no ready UAT candidate exists', async () => {
    mocks.listUatGenerations.mockReturnValue([]);

    await expect(getUatCandidatePayload()).resolves.toBeNull();
  });
});

describe('UAT train project root and startup gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findProjectByPath.mockReturnValue(null);
  });

  it('resolves feature workspace cwd back to the project root', () => {
    expect(resolveUatProjectRoot('/repo/workspaces/feature-pan-2148')).toBe('/repo');
    expect(resolveUatProjectRoot('/repo/workspaces/feature-pan-2148/workspaces/uat-pan-cobalt-0703')).toBe('/repo');
  });

  it('prefers the registered project root when the registry matches the cwd', () => {
    mocks.findProjectByPath.mockReturnValue({ path: '/registered/repo' });

    expect(resolveUatProjectRoot('/registered/repo/workspaces/feature-pan-2148')).toBe('/registered/repo');
  });

  it('lets only the primary dashboard process start the UAT reconciler', () => {
    mocks.findProjectByPath.mockReturnValue({ path: '/repo' });

    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: '/repo', mode: 'primary' });
    expect(canStartUatTrainReconciler()).toBe(true);

    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: '/repo/workspaces/feature-pan-2148', mode: 'primary' });
    expect(canStartUatTrainReconciler()).toBe(false);

    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: '/repo', mode: 'peer' });
    expect(canStartUatTrainReconciler()).toBe(false);
  });

  it('runs its tick hook at start and on every reconciler tick (#3983)', async () => {
    vi.useFakeTimers();
    try {
      mocks.findProjectByPath.mockReturnValue({ path: '/repo' });
      mocks.getDashboardIdentity.mockReturnValue({ repoRoot: '/repo', mode: 'primary' });
      mocks.runAutoMergeSchedulerTick.mockResolvedValue([]);

      expect(startUatTrainReconciler({ onTick: mocks.runAutoMergeSchedulerTick })).toBe(true);
      expect(mocks.runAutoMergeSchedulerTick).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.runAutoMergeSchedulerTick).toHaveBeenCalledTimes(2);
    } finally {
      stopUatTrainReconciler();
      vi.useRealTimers();
    }
  });

  it('runs no tick hook from a peer dashboard (#3983)', () => {
    mocks.findProjectByPath.mockReturnValue({ path: '/repo' });
    mocks.getDashboardIdentity.mockReturnValue({ repoRoot: '/repo', mode: 'peer' });

    expect(startUatTrainReconciler({ onTick: mocks.runAutoMergeSchedulerTick })).toBe(false);
    expect(mocks.runAutoMergeSchedulerTick).not.toHaveBeenCalled();
  });
});

describe('postUatGenerationPromotePayload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUat.mockReturnValue(false);
    mocks.cachedIssueLabels.mockReturnValue([]);
    mocks.findProjectByPath.mockReturnValue(null);
    mocks.buildUatPromoteGitDeps.mockReturnValue({ git: 'deps' });
    mocks.buildUatGenerationStore.mockReturnValue({ listChain: vi.fn(), update: vi.fn() });
    mocks.memberReviewedHeadsRefusal.mockResolvedValue(null);
    mocks.gitHubOnlyContributions.mockReturnValue(null);
    mocks.gitHubOnlyMemberRefusal.mockResolvedValue(null);
  });

  // PAN-3917: promotion used to stamp a verification verdict onto every
  // member's record. The merge is the evidence — the generation row carries the
  // merge sha and readiness is re-derived from each PR — so there is no
  // recordVerification dependency left to wire.

  it('returns the exact promote result object unchanged for success and failure results', async () => {
    // PAN-4970: postUatGenerationPromotePayload now refuses before the
    // mocked promoteUatGeneration is ever reached unless the generation
    // reads as promotable.
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [] });
    const success: PromoteResult = {
      success: true,
      generation: 'uat/pan-cobalt-0703',
      mergeSha: 'abc123',
      members: ['PAN-2294'],
      postMergeStarted: ['PAN-2294'],
      invalidated: [],
    };
    const failure: PromoteResult = {
      success: false,
      reason: 'member-not-ready',
      message: 'not ready',
    };

    mocks.promoteUatGeneration.mockResolvedValueOnce(success).mockResolvedValueOnce(failure);

    await expect(postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn())).resolves.toBe(success);
    await expect(postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn())).resolves.toBe(failure);
  });

  // PAN-5680: each member's eligibility is the merge gate's own verdict. The
  // derived state cannot say `ready` for a GitLab MR (its listing row has no
  // pipeline and no approval), so promote no longer reads it.
  it("takes each member's eligibility from the merge gate's verdict", async () => {
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'pan-1' }, { issueId: 'PAN-2' }] });
    mocks.evaluateIssueMergeGate.mockImplementation(async (issueId: string) => (
      issueId === 'PAN-1' ? { ready: true } : { ready: false, reason: 'CI checks pending' }
    ));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(mocks.evaluateIssueMergeGate).toHaveBeenCalledWith('PAN-1');
    expect(mocks.evaluateIssueMergeGate).toHaveBeenCalledWith('PAN-2');
    expect(mocks.getDerivedIssueState).not.toHaveBeenCalled();
    expect(eligibility?.('PAN-1')).toEqual({ eligible: true });
    expect(eligibility?.('PAN-2')).toEqual({ eligible: false, reason: 'is not ready to merge: CI checks pending' });
  });

  it('is one event of the promotion (PAN-7520)', async () => {
    const { currentGitHubEvent } = await import('../../../../lib/github-quota/event.js');
    const seen: string[] = [];
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }] });
    mocks.evaluateIssueMergeGate.mockImplementation(async () => { seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`); return { ready: true }; });
    mocks.promoteUatGeneration.mockImplementation(async () => {
      seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`);
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });
    await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());
    expect(seen).toEqual(['promote uat/pan-cobalt-0703', 'promote uat/pan-cobalt-0703']);
  });

  it('a gate read that throws makes the member ineligible with the error as the reason', async () => {
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }] });
    mocks.evaluateIssueMergeGate.mockRejectedValue(new Error('glab: HTTP 429'));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(eligibility?.('PAN-1')).toEqual({ eligible: false, reason: 'state could not be read (glab: HTTP 429)' });
  });

  // PAN-5641: the gate judges one MR; a polyrepo member must also still be in
  // the ready set, which requires every one of its member MRs to be ready.
  it('a polyrepo member the gate passes is refused when it has left the ready set', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'MIN-1' }, { issueId: 'MIN-2' }], repos: [] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1', title: 'one', pr: 1 }]);
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1128-3', vi.fn());

    expect(eligibility?.('MIN-1')).toEqual({ eligible: true });
    expect(eligibility?.('MIN-2')).toEqual({ eligible: false, reason: 'is not ready to merge: one of its member-repo PRs or MRs is not ready' });
  });

  // PAN-5641: the gate cannot see a GitHub member PR of a Linear-tracked
  // polyrepo project, so it reads such a member as having no PR at all.
  it('a polyrepo member whose contributions are all on GitHub is judged per contribution', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'MIN-1' }, { issueId: 'MIN-2' }], repos: [] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: false, reason: 'no pull request for this issue', facts: { exists: false } });
    mocks.listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1' }, { issueId: 'MIN-2' }]);
    const contributions = [{ repo: { repoKey: 'skills' }, branch: 'feature/min-1', headSha: 's1' }];
    mocks.gitHubOnlyContributions.mockReturnValue(contributions);
    mocks.gitHubOnlyMemberRefusal.mockImplementation(async (issueId: string) => (issueId === 'MIN-2' ? 'skills: PR is not approved' : null));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1219', vi.fn());

    expect(mocks.gitHubOnlyMemberRefusal).toHaveBeenCalledWith('MIN-1', contributions);
    expect(eligibility?.('MIN-1')).toEqual({ eligible: true });
    expect(eligibility?.('MIN-2')).toEqual({ eligible: false, reason: 'is not ready to merge: skills: PR is not approved' });
  });

  it("keeps the gate's refusal for a GitLab contribution, a failed gate read, and a monorepo member", async () => {
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'MIN-1' }], repos: [] });
    mocks.listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1' }]);

    // Not every contribution is in a GitHub member repo.
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: false, reason: 'no pull request for this issue', facts: { exists: false } });
    mocks.gitHubOnlyContributions.mockReturnValue(null);
    await postUatGenerationPromotePayload('uat/min-dune-1219', vi.fn());
    expect(eligibility?.('MIN-1')).toEqual({ eligible: false, reason: 'is not ready to merge: no pull request for this issue' });

    // The gate's read failed.
    mocks.gitHubOnlyContributions.mockClear();
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: false, reason: 'glab: HTTP 429', facts: { exists: false, error: 'glab: HTTP 429' } });
    await postUatGenerationPromotePayload('uat/min-dune-1219', vi.fn());
    expect(mocks.gitHubOnlyContributions).not.toHaveBeenCalled();
    expect(eligibility?.('MIN-1')).toEqual({ eligible: false, reason: 'is not ready to merge: glab: HTTP 429' });

    // A monorepo member with no PR.
    mocks.findProjectByPath.mockReturnValue({ name: 'overdeck', path: '/overdeck' });
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: false, reason: 'no pull request for this issue', facts: { exists: false } });
    await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());
    expect(mocks.gitHubOnlyContributions).not.toHaveBeenCalled();
    expect(mocks.gitHubOnlyMemberRefusal).not.toHaveBeenCalled();
    expect(eligibility?.('PAN-1')).toEqual({ eligible: false, reason: 'is not ready to merge: no pull request for this issue' });
  });

  // PAN-5786: a polyrepo member lands only at the heads its review approved.
  it('a polyrepo member that moved after approval is refused with the re-review reason; the others stay eligible', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    const members = [{ issueId: 'MIN-1', repos: [] }, { issueId: 'MIN-2', repos: [] }];
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members, repos: [] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1' }, { issueId: 'MIN-2' }]);
    mocks.memberReviewedHeadsRefusal.mockImplementation(async (member: { issueId: string }) => (
      member.issueId === 'MIN-2' ? 'needs re-review: api moved after approval (the batch merged 333333333333, the review approved 111111111111)' : null
    ));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1201', vi.fn());

    expect(mocks.memberReviewedHeadsRefusal).toHaveBeenCalledWith(members[0]);
    expect(eligibility?.('MIN-1')).toEqual({ eligible: true });
    expect(eligibility?.('MIN-2')).toEqual({ eligible: false, reason: 'needs re-review: api moved after approval (the batch merged 333333333333, the review approved 111111111111)' });
  });

  // PAN-5926: the reviewed-heads check runs git; a check that fails reads as unreadable, never eligible.
  it('a polyrepo member whose reviewed heads cannot be checked is refused as unreadable', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    const members = [{ issueId: 'MIN-1', repos: [] }];
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members, repos: [] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1' }]);
    mocks.memberReviewedHeadsRefusal.mockRejectedValue(new Error('[uat-train] MIN-1: api at 555555555555 could not be checked'));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1219', vi.fn());

    expect(eligibility?.('MIN-1')).toEqual({ eligible: false, reason: 'state could not be read ([uat-train] MIN-1: api at 555555555555 could not be checked)' });
  });

  // PAN-5995: a partially promoted batch's members read as merged, so the
  // normal gate would refuse its resume; the resume gate replaces it.
  it('never asks the merge gate or the ready set for a partially promoted batch', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe' }] } });
    mocks.getUatGeneration.mockReturnValue({
      status: 'ready',
      members: [{ issueId: 'MIN-1', repos: [{ repoKey: 'fe', branch: 'feature/min-1', headSha: 'f1', mergeOrderInRepo: 0 }] }],
      repos: [{ repoKey: 'fe', branch: 'uat/min-dune-1203', promotedAt: '2026-12-03T10:00:00.000Z', mergeSha: 'm1' }],
    });
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'myn', projectName: 'MYN', projectPath: '/myn' });
    mocks.resolveProjectReposFromResolvedIssue.mockReturnValue([{ repoKey: 'fe', repoPath: '/myn/fe', required: true }]);
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'merge-failed', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1203', vi.fn());

    expect(mocks.evaluateIssueMergeGate).not.toHaveBeenCalled();
    expect(mocks.listReadyIssuesForProject).not.toHaveBeenCalled();
    // MIN-1 contributed only to fe, which already landed.
    expect(eligibility?.('MIN-1')).toEqual({ eligible: true });
  });

  it('never asks a monorepo member for polyrepo reviewed heads', async () => {
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.promoteUatGeneration.mockResolvedValue({ success: false, reason: 'member-not-ready', message: 'x' });

    await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(mocks.memberReviewedHeadsRefusal).not.toHaveBeenCalled();
  });

  it('a polyrepo ready set that cannot be read refuses every member with the read error', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
    mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'MIN-1' }], repos: [] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.listReadyIssuesForProject.mockRejectedValue(new Error('ready set unavailable for /myn/api: the GitLab MR listing could not be read'));
    let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
    mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
      eligibility = deps.memberEligibility;
      return { success: false, reason: 'member-not-ready', message: 'x' };
    });

    await postUatGenerationPromotePayload('uat/min-dune-1128-3', vi.fn());

    expect(eligibility?.('MIN-1')).toEqual({
      eligible: false,
      reason: 'state could not be read (ready set unavailable for /myn/api: the GitLab MR listing could not be read)',
    });
  });

  describe('member read deadline', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    // CodeRabbit: the polyrepo path must not read the ready set again after
    // the deadline (the writable-repo check resolves through a member).
    it('a polyrepo ready set that never answers refuses at the deadline without a second read', async () => {
      mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } });
      mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'MIN-1' }], repos: [] });
      mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
      mocks.listReadyIssuesForProject.mockReturnValue(new Promise(() => {}));
      let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
      mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
        eligibility = deps.memberEligibility;
        return { success: false, reason: 'member-not-ready', message: 'x' };
      });

      let settled = false;
      const pending = postUatGenerationPromotePayload('uat/min-dune-1128-3', vi.fn()).then((result) => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(PROMOTE_MEMBER_READ_DEADLINE_MS);
      await pending;

      expect(settled).toBe(true);
      expect(mocks.listReadyIssuesForProject).toHaveBeenCalledTimes(1);
      expect(eligibility?.('MIN-1')).toEqual({
        eligible: false,
        reason: `state could not be read (the forge reads did not answer within ${PROMOTE_MEMBER_READ_DEADLINE_MS / 1000} s)`,
      });
    });

    it('names a burst pause of GitHub beside the reason, not as the reason (PAN-7636)', async () => {
      const home = mkdtempSync(join(tmpdir(), 'uat-pause-'));
      vi.stubEnv('OVERDECK_HOME', home);
      try {
        await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'other', refusal: { kind: 'secondary', family: 'search', retryAfterSec: 600 } as never });
        mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }] });
        mocks.evaluateIssueMergeGate.mockReturnValue(new Promise(() => {}));
        let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
        mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
          eligibility = deps.memberEligibility;
          return { success: false, reason: 'member-not-ready', message: 'x' };
        });
        const pending = postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());
        await vi.advanceTimersByTimeAsync(PROMOTE_MEMBER_READ_DEADLINE_MS);
        await pending;
        expect(eligibility?.('PAN-1').reason).toMatch(/did not answer within 60 s; meanwhile, GitHub asked for a pause until \d\d:\d\d /);
      } finally {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('a gate read that never answers refuses the member once the deadline passes', async () => {
      mocks.getUatGeneration.mockReturnValue({ status: 'ready', members: [{ issueId: 'PAN-1' }, { issueId: 'PAN-2' }] });
      mocks.evaluateIssueMergeGate.mockImplementation((issueId: string) => (
        issueId === 'PAN-1' ? Promise.resolve({ ready: true }) : new Promise(() => {})
      ));
      let eligibility: ((issueId: string) => { eligible: boolean; reason?: string }) | undefined;
      mocks.promoteUatGeneration.mockImplementation(async (_name: string, _root: string, deps: { memberEligibility: typeof eligibility }) => {
        eligibility = deps.memberEligibility;
        return { success: false, reason: 'member-not-ready', message: 'x' };
      });

      let settled = false;
      const pending = postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn()).then((result) => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(PROMOTE_MEMBER_READ_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(settled).toBe(true);
      expect(eligibility?.('PAN-1')).toEqual({ eligible: true });
      expect(eligibility?.('PAN-2')).toEqual({
        eligible: false,
        reason: `state could not be read (the forge reads did not answer within ${PROMOTE_MEMBER_READ_DEADLINE_MS / 1000} s)`,
      });
    });
  });

  // promote-fast-refusal.ac2
  it('refuses before any forge read when the generation is not promotable', async () => {
    mocks.getUatGeneration.mockReturnValue({ status: 'invalidated', members: [{ issueId: 'PAN-1' }] });

    const result = await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(result).toEqual({
      success: false,
      reason: 'wrong-status',
      message: 'uat/pan-cobalt-0703 is invalidated — only the current ready batch can be merged to main',
    });
    expect(mocks.evaluateIssueMergeGate).not.toHaveBeenCalled();
    expect(mocks.getDerivedIssueState).not.toHaveBeenCalled();
    expect(mocks.promoteUatGeneration).not.toHaveBeenCalled();
  });

  // PAN-5966: the Merge batch route refuses a superseded batch too, before any forge read.
  it('refuses a superseded generation before any forge read', async () => {
    mocks.getUatGeneration.mockReturnValue({ status: 'superseded', members: [{ issueId: 'PAN-1' }] });

    const result = await postUatGenerationPromotePayload('uat/min-dune-1128-2', vi.fn());

    expect(result).toMatchObject({ success: false, reason: 'wrong-status' });
    expect(mocks.evaluateIssueMergeGate).not.toHaveBeenCalled();
    expect(mocks.promoteUatGeneration).not.toHaveBeenCalled();
  });
});

/** PAN-4753 WI-9 (#3176): promote refuses an unhealthy UAT stack when UAT is required. */
describe('postUatGenerationPromotePayload stack-health gate', () => {
  const success: PromoteResult = {
    success: true, generation: 'uat/pan-cobalt-0703', mergeSha: 'abc', members: ['PAN-1', 'PAN-2'], postMergeStarted: [], invalidated: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUat.mockReturnValue(false);
    mocks.cachedIssueLabels.mockReturnValue([]);
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: '/myn', auto_merge_default: 'hold' });
    mocks.buildUatPromoteGitDeps.mockReturnValue({ git: 'deps' });
    mocks.buildUatGenerationStore.mockReturnValue({ listChain: vi.fn(), update: vi.fn() });
    mocks.getUatGeneration.mockReturnValue({ ...gen([]), name: 'uat/pan-cobalt-0703', members: [{ issueId: 'PAN-1' }, { issueId: 'pan-2' }] });
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true });
    mocks.promoteUatGeneration.mockResolvedValue(success);
    mocks.getWorkspaceInfoForIssue.mockImplementation((issueId: string) => ({ exists: true, isRemote: false, localPath: `/myn/workspaces/feature-${issueId.toLowerCase()}` }));
  });

  it.each(['degraded', 'unknown', 'absent'] as const)('a %s stack in a hold project refuses with stack-unhealthy before any forge read', async (status) => {
    mocks.probeUatStack.mockResolvedValue({ status, frontendUrl: 'http://uat' });

    const result = await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(result).toEqual({
      success: false,
      reason: 'stack-unhealthy',
      message: `UAT stack is ${status}; start it and test, or merge anyway with a reason`,
    });
    expect(mocks.evaluateIssueMergeGate).not.toHaveBeenCalled();
    expect(mocks.promoteUatGeneration).not.toHaveBeenCalled();
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });

  it('a running stack promotes', async () => {
    mocks.probeUatStack.mockResolvedValue({ status: 'running', frontendUrl: 'http://uat' });
    await expect(postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn())).resolves.toBe(success);
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });

  it('an override with a reason promotes and journals each member', async () => {
    mocks.probeUatStack.mockResolvedValue({ status: 'degraded', frontendUrl: 'http://uat' });

    const result = await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn(), undefined, { reason: 'tested on a teammate stack' });

    expect(result).toBe(success);
    expect(mocks.appendPipelineEntry).toHaveBeenCalledTimes(2);
    for (const issueId of ['PAN-1', 'PAN-2']) {
      expect(mocks.appendPipelineEntry).toHaveBeenCalledWith(`/myn/workspaces/feature-${issueId.toLowerCase()}`, {
        type: 'merge.attempted',
        issueId,
        source: 'batch-promote',
        data: { batch: 'uat/pan-cobalt-0703', overrideStackHealth: true, reason: 'tested on a teammate stack', stackStatus: 'degraded' },
      });
    }
  });

  it('an auto project with no Hold member skips the probe, even with the global setting on', async () => {
    mocks.requireUat.mockReturnValue(true);
    mocks.findProjectByPath.mockReturnValue({ name: 'overdeck', path: '/repo', auto_merge_default: 'auto' });

    await expect(postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn())).resolves.toBe(success);
    expect(mocks.probeUatStack).not.toHaveBeenCalled();
  });

  it('an auto project with a Hold member probes, and refuses an absent stack', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'overdeck', path: '/repo', auto_merge_default: 'auto' });
    mocks.cachedIssueLabels.mockImplementation((issueId: string) => (issueId === 'PAN-2' ? ['hold-for-uat'] : []));
    mocks.probeUatStack.mockResolvedValue({ status: 'absent', frontendUrl: 'http://uat' });

    const result = await postUatGenerationPromotePayload('uat/pan-cobalt-0703', vi.fn());

    expect(result).toMatchObject({ success: false, reason: 'stack-unhealthy' });
  });
});

// PAN-3093: polyrepo projects used to be skipped outright by a guard in
// runUatTrainReconcileForProject. Now they route to the polyrepo ready set,
// polyrepo assembly, and composite staleness anchors.
describe('runUatTrainReconcile — polyrepo routing', () => {
  const POLY_ROOT = '/repos/myn';
  const MONO_ROOT = '/repos/overdeck';

  /** Deps handed to the (mocked) reconciler by the last call. */
  function capturedDeps(): UatReconcilerDeps {
    return mocks.reconcileUatGenerations.mock.calls.at(-1)![1] as UatReconcilerDeps;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMergeTrainEnabledForProject.mockReturnValue(true);
    mocks.listReadyIssuesForProject.mockReturnValue([
      { issueId: 'MIN-901', title: 'MIN-901' },
    ]);
    mocks.listUatGenerations.mockReturnValue([]);
    mocks.buildUatGenerationStore.mockReturnValue({});
    mocks.buildPolyrepoGitDeps.mockReturnValue(new Map());
    mocks.reconcileUatGenerations.mockResolvedValue({ action: 'idle', invalidated: [] });
    mocks.resolveProjectFromIssueSync.mockReturnValue({
      projectKey: 'mind-your-now', projectName: 'MYN', projectPath: POLY_ROOT,
    });
    mocks.resolveProjectReposFromResolvedIssue.mockReturnValue([
      {
        projectKey: 'mind-your-now', projectPath: POLY_ROOT, repoKey: 'fe',
        repoPath: `${POLY_ROOT}/fe`, forge: 'github', sourceBranch: 'feature/min-901',
        targetBranch: 'main', mergeOrder: 0, required: true,
      },
    ]);
    mocks.mergePathOwner.mockResolvedValue('batch');
  });

  // The removed guard returned no-queue before any git work; reaching the
  // reconciler at all is the runtime proof that it is gone.
  it('reconciles a polyrepo project instead of skipping it', async () => {
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });

    const result = await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    expect(mocks.reconcileUatGenerations).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ action: 'idle', invalidated: [] });
  });

  it('gives the polyrepo path composite anchor deps', async () => {
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    const deps = capturedDeps();
    expect(deps.getBaseAnchor).toBeTypeOf('function');
    expect(deps.getFeatureAnchor).toBeTypeOf('function');
  });

  it('checks containment for read-only generation repositories', async () => {
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });
    const isBranchContainedInMain = vi.fn().mockResolvedValue(true);
    mocks.buildPolyrepoGitDeps.mockReturnValue(new Map([
      ['docs', { isBranchContainedInMain }],
    ]));

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });
    const contained = await capturedDeps().isGenerationContainedInMain!({
      name: 'uat/min-otter-0727',
      repos: [{ repoKey: 'docs', branch: 'feature/min-901' }],
    } as UatGeneration);

    expect(mocks.buildPolyrepoGitDeps).toHaveBeenCalledWith(expect.any(Array), { includeReadOnly: true });
    expect(isBranchContainedInMain).toHaveBeenCalledWith('feature/min-901');
    expect(contained).toBe(true);
  });

  it('invokes polyrepo assembly, not the monorepo engine, for a polyrepo project', async () => {
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });
    mocks.assemblePolyrepoUatGeneration.mockResolvedValue({ name: 'uat/min-otter-0727' });

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    // Drive the assemble hook the reconciler was handed.
    await capturedDeps().assemble([
      {
        issueId: 'MIN-901',
        title: 'One',
        branch: 'feature/min-901',
        repoContributions: [{
          repoKey: 'fe', repoPath: `${POLY_ROOT}/fe`, branch: 'feature/min-901',
          targetBranch: 'main', mergeOrder: 0, reviewedSha: 'f'.repeat(40),
        }],
      },
    ]);

    expect(mocks.assemblePolyrepoUatGeneration).toHaveBeenCalledTimes(1);
    const [assembleInput] = mocks.assemblePolyrepoUatGeneration.mock.calls[0]!;
    expect(assembleInput.projectRoot).toBe(POLY_ROOT);
    expect(assembleInput.repos.map((r: { repoKey: string }) => r.repoKey)).toEqual(['fe']);
  });

  // PAN-5786: the polyrepo ready set is the reviewed-heads pin's answer.
  it('hands the reconciler only the members the reviewed-heads pin keeps', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' } });
    const contribution = { repoKey: 'fe', repoPath: `${POLY_ROOT}/fe`, branch: 'feature/min-901', targetBranch: 'main', mergeOrder: 0 };
    mocks.orderPolyrepoQueue.mockResolvedValueOnce([
      { issueId: 'MIN-901', title: 'One', branchName: 'feature/min-901', conflictsWith: [], repoContributions: [contribution] },
      { issueId: 'MIN-902', title: 'Two', branchName: 'feature/min-902', conflictsWith: [], repoContributions: [{ ...contribution, branch: 'feature/min-902' }] },
    ]);
    mocks.pinReadySetToReviewedHeads.mockImplementationOnce(async (features: Array<{ issueId: string }>) => features.filter((f) => f.issueId === 'MIN-901'));

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });
    const ready = await capturedDeps().getReadySet();

    expect(mocks.pinReadySetToReviewedHeads).toHaveBeenCalledWith(
      [expect.objectContaining({ issueId: 'MIN-901' }), expect.objectContaining({ issueId: 'MIN-902' })],
      mocks.reportDroppedMember,
    );
    expect(ready!.map((f) => f.issueId)).toEqual(['MIN-901']);
  });

  it('never assembles a polyrepo feature that is not pinned to its reviewed heads', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' } });
    mocks.assemblePolyrepoUatGeneration.mockResolvedValue({ name: 'uat/min-otter-1201' });
    const contribution = { repoKey: 'fe', repoPath: `${POLY_ROOT}/fe`, branch: 'feature/min-901', targetBranch: 'main', mergeOrder: 0 };

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });
    await capturedDeps().assemble([
      { issueId: 'MIN-901', title: 'One', branch: 'feature/min-901', repoContributions: [{ ...contribution, reviewedSha: 'f'.repeat(40) }] },
      { issueId: 'MIN-902', title: 'Two', branch: 'feature/min-902', repoContributions: [{ ...contribution, branch: 'feature/min-902' }] },
    ]);

    const [assembleInput] = mocks.assemblePolyrepoUatGeneration.mock.calls.at(-1)!;
    expect(assembleInput.features.map((f: { issueId: string }) => f.issueId)).toEqual(['MIN-901']);
    expect(mocks.reportDroppedMember).toHaveBeenCalledWith('MIN-902', expect.stringContaining('without a reviewed head'));
  });

  it('leaves the monorepo path on single-SHA staleness with no anchor deps', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'overdeck', path: MONO_ROOT });

    await runUatTrainReconcile({ projectRoot: MONO_ROOT });

    const deps = capturedDeps();
    expect(deps.getBaseAnchor).toBeUndefined();
    expect(deps.getFeatureAnchor).toBeUndefined();
    expect(mocks.assemblePolyrepoUatGeneration).not.toHaveBeenCalled();
  });

  // reconciler-wiring.ac1
  it('wires mergePathOwner into the monorepo route\'s mergesPerPr dep', async () => {
    const monoConfig = { name: 'overdeck', path: MONO_ROOT };
    mocks.findProjectByPath.mockReturnValue(monoConfig);
    mocks.mergePathOwner.mockImplementation(async (issueId: string) =>
      issueId === 'MIN-901' ? 'per-pr' : 'batch');

    await runUatTrainReconcile({ projectRoot: MONO_ROOT });

    const deps = capturedDeps();
    await expect(deps.mergesPerPr!({ issueId: 'MIN-901', title: 'One', branch: 'feature/min-901' })).resolves.toBe(true);
    await expect(deps.mergesPerPr!({ issueId: 'PAN-2', title: 'Two', branch: 'feature/pan-2' })).resolves.toBe(false);
    expect(mocks.mergePathOwner).toHaveBeenCalledWith('MIN-901', MONO_ROOT, monoConfig);
  });

  // reconciler-wiring.ac2
  it('wires mergePathOwner into the polyrepo route with the polyrepo project config', async () => {
    const polyConfig = { name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' } };
    mocks.findProjectByPath.mockReturnValue(polyConfig);

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    const deps = capturedDeps();
    await deps.mergesPerPr!({ issueId: 'MIN-901', title: 'One', branch: 'feature/min-901' });

    expect(mocks.mergePathOwner).toHaveBeenCalledWith('MIN-901', POLY_ROOT, polyConfig);
  });
});

// PAN-3093 review: terminal generations still own branches, worktrees, and a
// wrapper folder. Promoting the last ready batch leaves zero candidates and
// zero live rows, which used to return early and leak every artifact.
describe('runUatTrainReconcile — terminal generation cleanup', () => {
  const POLY_ROOT = '/repos/myn';

  function terminalGen(overrides: Partial<UatGeneration> = {}): UatGeneration {
    return {
      name: 'uat/min-otter-0727',
      worktreePath: `${POLY_ROOT}/workspaces/uat-min-otter-0727`,
      projectRoot: POLY_ROOT,
      baseSha: 'fe@aaa1111',
      status: 'promoted',
      members: [],
      heldOut: [],
      resolutions: [],
      stackStartedAt: null,
      cleanedAt: null,
      createdAt: '2026-07-27T00:00:00.000Z',
      updatedAt: '2026-07-27T00:00:00.000Z',
      ...overrides,
    } as UatGeneration;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMergeTrainEnabledForProject.mockReturnValue(true);
    mocks.listReadyIssuesForProject.mockReturnValue([]);
    mocks.buildUatGenerationStore.mockReturnValue({
      insert: vi.fn(), update: vi.fn(), listNames: () => [], listChain: () => [],
    });
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });
  });

  it('cleans an uncleaned promoted generation even with no candidates and no live rows', async () => {
    mocks.listUatGenerations.mockReturnValue([]);
    mocks.hasUncleanedTerminalUatGeneration.mockReturnValue(true);

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    // Reaching the cleanup path at all is the proof; it builds its store here.
    expect(mocks.buildUatGenerationStore).toHaveBeenCalled();
    expect(mocks.reconcileUatGenerations).not.toHaveBeenCalled();
  });

  it('does no cleanup work when every terminal generation is already cleaned', async () => {
    mocks.listUatGenerations.mockReturnValue([]);
    // The idle tick must answer this with a single existence query, never by
    // hydrating the retained terminal history.
    mocks.hasUncleanedTerminalUatGeneration.mockReturnValue(false);

    const result = await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    expect(mocks.buildUatGenerationStore).not.toHaveBeenCalled();
    expect(result).toEqual({ action: 'idle', invalidated: [] });
  });
});

// PAN-5966: turning the merge train off used to freeze live generations — the
// 60 s tick skipped train-off projects entirely, so a batch whose members had
// merged elsewhere stayed `ready` and promotable, and nothing was cleaned up.
describe('runUatTrainReconcileAllProjects — merge train off', () => {
  const POLY_ROOT = '/repos/myn';
  const MONO_ROOT = '/repos/overdeck';
  const polyConfig = { name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' } };
  const monoConfig = { name: 'overdeck', path: MONO_ROOT };
  const live = { ...gen([{ issueId: 'MIN-1142', title: 'One', branch: 'feature/min-1142', headSha: 'h1', mergeOrder: 1 }]), name: 'uat/min-dune-1128-3', projectRoot: POLY_ROOT };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMergeTrainEnabledForProject.mockReturnValue(false);
    mocks.listReadyIssuesForProject.mockReturnValue([]);
    mocks.buildUatGenerationStore.mockReturnValue({ insert: vi.fn(), update: vi.fn(), listNames: () => [], listChain: () => [] });
    mocks.buildPolyrepoGitDeps.mockReturnValue(new Map());
    mocks.reconcileUatGenerations.mockResolvedValue({ action: 'disabled', invalidated: ['uat/min-dune-1128-3'] });
    mocks.hasUncleanedTerminalUatGeneration.mockReturnValue(false);
  });

  it('reaches a train-off project with a live generation and reconciles it with isEnabled false', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'myn', config: polyConfig }]);
    mocks.findProjectByPath.mockReturnValue(polyConfig);
    mocks.listUatGenerations.mockReturnValue([live]);

    const results = await runUatTrainReconcileAllProjects();

    expect(results).toEqual([{ projectKey: 'myn', result: { action: 'disabled', invalidated: ['uat/min-dune-1128-3'] } }]);
    expect(mocks.reconcileUatGenerations).toHaveBeenCalledTimes(1);
    const deps = mocks.reconcileUatGenerations.mock.calls[0]![1] as UatReconcilerDeps;
    expect(deps.isEnabled()).toBe(false);
    expect(typeof deps.departureEvidence).toBe('function');
  });

  it('runs one unfiltered pass for a train-off monorepo, never the batch-window lanes', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: monoConfig }]);
    mocks.findProjectByPath.mockReturnValue(monoConfig);
    mocks.listUatGenerations.mockReturnValue([{ ...live, projectRoot: MONO_ROOT }]);

    await runUatTrainReconcileAllProjects({ force: true });

    expect(mocks.reconcileUatGenerations).toHaveBeenCalledTimes(1);
    const deps = mocks.reconcileUatGenerations.mock.calls[0]![1] as UatReconcilerDeps;
    expect(deps.isEnabled()).toBe(false);
    expect(deps.laneKey).toBeUndefined();
    expect(typeof deps.departureEvidence).toBe('function');
  });

  it('treats an unreadable GitHub PR listing as an unavailable ready set, never an empty one', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: monoConfig }]);
    mocks.findProjectByPath.mockReturnValue(monoConfig);
    mocks.listUatGenerations.mockReturnValue([{ ...live, projectRoot: MONO_ROOT }]);
    await runUatTrainReconcileAllProjects();
    const deps = mocks.reconcileUatGenerations.mock.calls[0]![1] as UatReconcilerDeps;
    mocks.readOpenRepoPullRequests.mockResolvedValueOnce(null);
    // The real reader calls the listing override uat-train hands it.
    mocks.listReadyIssuesForProject.mockImplementationOnce(async (path: string, readDeps: { listPullRequests: (p: string) => Promise<unknown> }) => {
      await readDeps.listPullRequests(path);
      return [];
    });

    await expect(deps.getReadySet()).rejects.toThrow('ready set unavailable');
  });

  it('makes no forge read for a train-off project with nothing live', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'myn', config: polyConfig }]);
    mocks.findProjectByPath.mockReturnValue(polyConfig);
    mocks.listUatGenerations.mockReturnValue([]);

    const results = await runUatTrainReconcileAllProjects();

    expect(results).toEqual([{ projectKey: 'myn', result: { action: 'disabled', invalidated: [] } }]);
    expect(mocks.listReadyIssuesForProject).not.toHaveBeenCalled();
    expect(mocks.reconcileUatGenerations).not.toHaveBeenCalled();
    expect(mocks.buildUatGenerationStore).not.toHaveBeenCalled();
  });

  it('still cleans up uncleaned terminal generations of a train-off project', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'myn', config: polyConfig }]);
    mocks.findProjectByPath.mockReturnValue(polyConfig);
    mocks.listUatGenerations.mockReturnValue([]);
    mocks.hasUncleanedTerminalUatGeneration.mockReturnValue(true);

    await runUatTrainReconcileAllProjects();

    expect(mocks.buildUatGenerationStore).toHaveBeenCalled();
    expect(mocks.reconcileUatGenerations).not.toHaveBeenCalled();
  });
});

// PAN-3093 cycle 4: an outage refreshing member-repo refs must not read as a
// verified-empty ready set. The reconciler treats [] as authoritative — it
// marks every live member departed, invalidates the generation, and tears down
// its stack — so a transient blip would destroy the current testable batch.
describe('runUatTrainReconcile — ref-refresh outage preserves the live generation', () => {
  const POLY_ROOT = '/repos/myn';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMergeTrainEnabledForProject.mockReturnValue(true);
    mocks.listReadyIssuesForProject.mockReturnValue([{ issueId: 'MIN-901', title: 'MIN-901' }]);
    mocks.listUatGenerations.mockReturnValue([{ name: 'uat/min-otter-0727', status: 'ready' }]);
    mocks.buildUatGenerationStore.mockReturnValue({});
    mocks.buildPolyrepoGitDeps.mockReturnValue(new Map());
    mocks.reconcileUatGenerations.mockResolvedValue({ action: 'no-queue', invalidated: [] });
    mocks.findProjectByPath.mockReturnValue({
      name: 'myn', path: POLY_ROOT, workspace: { type: 'polyrepo' },
    });
    mocks.resolveProjectFromIssueSync.mockReturnValue({
      projectKey: 'mind-your-now', projectName: 'MYN', projectPath: POLY_ROOT,
    });
    mocks.resolveProjectReposFromResolvedIssue.mockReturnValue([
      {
        projectKey: 'mind-your-now', projectPath: POLY_ROOT, repoKey: 'api',
        repoPath: `${POLY_ROOT}/api`, forge: 'github', sourceBranch: 'feature/min-901',
        targetBranch: 'main', mergeOrder: 0, required: true,
      },
    ]);
  });

  it('lets a failed ready-set read reject the tick, never answer an empty set (PAN-4753 WI-4)', async () => {
    mocks.listReadyIssuesForProject
      .mockReturnValueOnce([{ issueId: 'MIN-901', title: 'MIN-901' }])
      .mockImplementationOnce(() => { throw new Error('ready set unavailable for /repos/myn/api'); });

    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    const deps = mocks.reconcileUatGenerations.mock.calls.at(-1)![1] as UatReconcilerDeps;
    await expect(deps.getReadySet()).rejects.toThrow(/ready set unavailable/);
  });

  it('hands the reconciler null, not an empty ready set, when a repo refresh fails', async () => {
    // computePolyrepoMergeQueueFromCandidates is the real implementation here;
    // no ChildProcessSpawner is provided, so every git call fails — exactly the
    // shape of a transport/auth outage.
    await runUatTrainReconcile({ projectRoot: POLY_ROOT });

    const deps = mocks.reconcileUatGenerations.mock.calls.at(-1)![1] as UatReconcilerDeps;
    await expect(deps.getReadySet()).resolves.toBeNull();
  });
});

describe('runUatTrainReconcileAllProjects and projects that rest (PAN-7684)', () => {
  afterEach(() => setResting(NOTHING_RESTS, 0));

  it('leaves them out of the tick, and takes them when a person asked', async () => {
    mocks.listProjectsSync.mockReturnValue(['resting', 'awake'].map((key) => ({ key, config: { name: key, path: `/repos/${key}` } })));
    mocks.findProjectByPath.mockImplementation((path: string) => ({ name: path, path }));
    mocks.listUatGenerations.mockReturnValue([]);
    setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
    expect((await runUatTrainReconcileAllProjects()).map(({ projectKey }) => projectKey)).toEqual(['awake']);
    expect((await runUatTrainReconcileAllProjects({ force: true })).map(({ projectKey }) => projectKey)).toEqual(['resting', 'awake']);
  });
});

describe('runUatTrainReconcileAllProjects and a project that cannot be read (PAN-7746)', () => {
  const ROOT = '/repos/overdeck';
  const config = { name: 'overdeck', path: ROOT };
  const HOUR = 60 * 60_000;
  const unread = (detail = 'the GitHub PR listing could not be read') => new ReadySetUnavailableError(ROOT, detail);
  let logged: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
    logged = [];
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.join(' ')); });
    }
    mocks.listProjectsSync.mockReturnValue([{ key: 'od', config }]);
    mocks.findProjectByPath.mockReturnValue(config);
    mocks.isMergeTrainEnabledForProject.mockReturnValue(true);
    mocks.listUatGenerations.mockReturnValue([]);
    mocks.buildUatGenerationStore.mockReturnValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const pass = async (error?: Error) => {
    mocks.reconcileUatGenerations.mockImplementation(async () => {
      if (error) throw error;
      return { action: 'no-queue', invalidated: [] };
    });
    await runUatTrainReconcileAllProjects();
  };
  const lines = () => logged.filter((line) => line.startsWith('[uat-train]'));
  const skipped = '[uat-train] the merge train skips od: the GitHub PR listing could not be read';

  it('logs one line for ten passes, one for a new reason, one after a day and one at the end', async () => {
    for (let count = 0; count < 10; count += 1) await pass(unread());
    expect(lines()).toEqual([skipped]);

    await pass(unread('the checks of PR #7 were not read yet'));
    expect(lines().slice(1)).toEqual(['[uat-train] the merge train skips od: the checks of PR #7 were not read yet']);

    await pass(unread());
    vi.advanceTimersByTime(24 * HOUR - 1);
    await pass(unread());
    expect(lines()).toHaveLength(3);
    vi.advanceTimersByTime(1);
    await pass(unread());
    expect(lines()).toHaveLength(4);
    expect(lines()[3]).toBe(skipped);

    await pass();
    await pass();
    expect(lines().slice(4)).toEqual(['[uat-train] the merge train reads od again']);
  });

  it('keeps the text of another error, and logs it once too', async () => {
    await pass(new Error('the worktree is locked'));
    await pass(new Error('the worktree is locked'));
    expect(lines()).toEqual([`[uat-train] project ${ROOT} failed to reconcile: the worktree is locked`]);
    await pass();
  });

  it('leaves a live batch as it is', async () => {
    const real = await vi.importActual<typeof import('../../../../lib/cloister/uat-reconciler.js')>('../../../../lib/cloister/uat-reconciler.js');
    const live = { ...gen([{ issueId: 'PAN-1', title: 'One', branch: 'feature/pan-1', headSha: 'h1', mergeOrder: 1 }]), projectRoot: ROOT };
    const store = { insert: vi.fn(), update: vi.fn(), listNames: () => [live.name], listChain: () => [live] };
    mocks.buildUatGenerationStore.mockReturnValue(store);
    mocks.listUatGenerations.mockReturnValue([live]);
    mocks.reconcileUatGenerations.mockImplementation(real.reconcileUatGenerations);
    mocks.listReadyIssuesForProject.mockRejectedValue(unread());

    const [result] = await runUatTrainReconcileAllProjects();

    expect(result).toEqual({ projectKey: 'od', error: `ready set unavailable for ${ROOT}: the GitHub PR listing could not be read` });
    expect(store.update).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();
    expect(mocks.teardownUatStack).not.toHaveBeenCalled();
    expect(lines()).toEqual([skipped]);
    await pass();
  });
});

it("reconciles no batch of another dashboard's project, also when a person asks for all (PAN-7850)", async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.listProjectsSync.mockReturnValue([{ key: 'theirs', config: { name: 'theirs', path: '/repos/theirs' } }]);
  const restore = usersHomeInUse();
  try {
    expect(await runUatTrainReconcileAllProjects()).toEqual([]);
    expect(await runUatTrainReconcileAllProjects({ force: true })).toEqual([]);
  } finally {
    restore();
  }
});
