/**
 * #3983: the merge train's scheduling crank. After the PAN-3917 cut nothing
 * called the schedule door, so no pending auto-merge was ever written. These
 * tests drive the pass through the real door policy check, the real merge
 * gate, the real schedule door and the real auto-merge opt-in (the
 * `auto-merge` / `hold-for-uat` label tiers), with only the forge, tracker and
 * database reads stubbed. The global UAT hold is on by default, as in
 * production.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import type {
  PendingAutoMerge,
  ScheduleAutoMergeInput,
  ScheduleAutoMergeResult,
} from '../../../../lib/overdeck/merge-sync.js';
import type { GitHubReviewsAtHead, PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { IssuePullRequestData } from '../../../../lib/overdeck/pull-requests.js';
import type { GhPrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import type { ScheduleCandidates } from '../auto-merge-scheduler.js';
import { resetDecisionReadsForTests } from '../../../../lib/github-state/decision-read.js';
import { noteAnswered, noteUnreachable, resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { currentNetworkLane } from '../../../../lib/network/network-call.js';

vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../../lib/cloister/merge-eligibility.js', () => ({
  gatherMergeEligibility: vi.fn(async () => []),
  isMergeEligible: vi.fn(() => false),
}));
vi.mock('../../../../lib/cloister/merge-blockers.js', () => ({ getMergeBlockersPayload: vi.fn(() => []) }));
// PAN-4852: the SageOx merge guard reads git and projects.yaml; these tests judge forge facts only.
vi.mock('../../../../lib/sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: vi.fn(async () => ({ ok: true })) }));

// PAN-5042: listScheduleCandidates' default dep is this dynamic import; every
// other test here injects `listPullRequests` and never touches it.
const derivedIssueStateMocks = vi.hoisted(() => ({
  readOpenRepoPullRequests: vi.fn(),
  readRepoPullRequests: vi.fn(),
}));
vi.mock('../derived-issue-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../derived-issue-state.js')>();
  return {
    ...actual,
    readOpenRepoPullRequests: derivedIssueStateMocks.readOpenRepoPullRequests,
    readRepoPullRequests: derivedIssueStateMocks.readRepoPullRequests,
  };
});

const {
  gateCandidateFromBranch,
  latestAutoMergeAllowsSchedule,
  listMergeSetCandidates,
  listScheduleCandidates,
  PR_LISTING_UNAVAILABLE_REASON,
  runAutoMergeSchedulerTick,
  scheduleReadyAutoMerges,
} = await import('../auto-merge-scheduler.js');
const { autoMergePolicyRefusal, postAutoMergeSchedulePayload } = await import('../../routes/merge-train.js');
const { rereviewStaleApproval } = await import('../stale-approval-rereview.js');
const { listNotScheduledAutoMerges, resetSchedulerOutcomes } = await import('../auto-merge-skip-reasons.js');
const { evaluateIssueMergeGate } = await import('../../../../lib/cloister/merge-gate.js');
const { getPrFacts } = await import('../../../../lib/cloister/pr-facts.js');
const { isAutoMergeEligible } = await import('../../../../lib/cloister/auto-merge-eligibility.js');
const { evaluateMergeSetGate, mergeSetHead } = await import('../merge-set-gate.js');

type ListedPr = GhPrRow;

/** A listing that names only these feature candidates and rules nothing out. */
function only(...candidates: string[]): ScheduleCandidates {
  return { candidates: candidates.map(feature), dropped: [] };
}

function feature(issueId: string) {
  return { issueId: issueId.toUpperCase(), kind: 'feature' as const, branch: `feature/${issueId.toLowerCase()}` };
}

function strikeCandidate(issueId: string) {
  return { issueId: issueId.toUpperCase(), kind: 'strike' as const, branch: `strike/${issueId.toLowerCase()}` };
}

const PR_URL = 'https://github.com/eltmon/overdeck/pull/42';
const OVERDECK: { key: string; config: ProjectConfig } = {
  key: 'overdeck',
  config: { name: 'Overdeck', path: '/repos/overdeck' },
};

const READY_FACTS: PrFacts = {
  issueId: 'PAN-42',
  forge: 'github',
  url: PR_URL,
  number: 42,
  exists: true,
  open: true,
  merged: false,
  closed: false,
  draft: false,
  headSha: 'abc123',
  headBranch: 'feature/pan-42',
  reviewDecision: 'APPROVED',
  approved: true,
  approvedAtHead: true,
  changesRequested: false,
  mergeable: true,
  mergeableState: 'mergeable',
  checks: 'green',
  testChecks: 'green',
  testJobSucceeded: true,
  uatVerdict: null,
};

function facts(overrides: Partial<PrFacts> = {}): PrFacts {
  return { ...READY_FACTS, ...overrides };
}

interface WorldOptions {
  labels?: string[];
  getFacts?: (issueId: string, options?: { preferBranch?: string }) => Promise<PrFacts>;
  globalRequireUat?: boolean;
  projectDefault?: 'auto' | 'hold';
  /** PAN-4753 D4: the project's merge train; off (per-PR merges) by default. */
  trainOn?: boolean;
  latest?: PendingAutoMerge | null;
  /** The candidate's PR as the listing names it (PAN-7352); unnamed by default, as for a merge set. */
  listedUrl?: string;
  /** The latest row as the insert transaction sees it; `latest` by default. */
  latestAtInsert?: PendingAutoMerge | null;
  /** The cached tracker row says the issue is closed. */
  closed?: boolean;
  /** GitHub's reviews of the PR (`forgeApprovalAtHead`); none by default. */
  readReviews?: (repo: string, number: number) => Promise<GitHubReviewsAtHead>;
}

/**
 * One GitHub project with one candidate (PAN-42). The pass runs through the
 * real policy check, merge gate, schedule door and opt-in; `insert` is the
 * database write.
 */
function world(options: WorldOptions = {}) {
  const getFacts = options.getFacts ?? (async () => facts());
  const factsReads = vi.fn(getFacts);
  const latestAtInsert = options.latestAtInsert !== undefined ? options.latestAtInsert : (options.latest ?? null);
  // The database write, including the in-transaction re-check of the latest row.
  const insert = vi.fn((input: ScheduleAutoMergeInput): ScheduleAutoMergeResult => {
    if (latestAtInsert && input.canSchedule && !input.canSchedule(latestAtInsert)) {
      return { created: false, entry: latestAtInsert };
    }
    return { created: true, entry: row('pending', input.headSha ? { headSha: input.headSha } : {}) };
  });
  const listCandidates = vi.fn(async (_projectPath: string): Promise<ScheduleCandidates | null> => (options.listedUrl
    ? { candidates: [{ ...feature('pan-42'), url: options.listedUrl }], dropped: [] }
    : only('pan-42')));
  const globalRequireUat = options.globalRequireUat ?? true;
  const trainOn = options.trainOn ?? false;
  const labels = options.labels ?? [];
  const projectDefault = () => options.projectDefault;
  const policy = {
    getIssueLabels: () => labels,
    getProjectAutoMergeDefault: projectDefault,
    isRequireUatBeforeMerge: () => globalRequireUat,
    isTrainOn: () => trainOn,
    droppedFromBatch: () => false,
    isIssueClosed: () => options.closed ?? false,
  };
  // As in production: every merge door needs an approval bound to the head.
  // GitHub's reviews are read only when no marker proves it; none approve here
  // unless a test says so.
  const readReviews = vi.fn(options.readReviews ?? (async () => ({ headRefOid: null, reviews: [] })));
  const mergeGate = (issueId: string, options?: { preferBranch?: string; whileChecksRun?: boolean }) => evaluateIssueMergeGate(
    issueId,
    { getFacts: factsReads, ciTestsRequired: () => false, readReviews },
    options,
  );

  const deps = {
    listProjects: () => [OVERDECK],
    forgeOf: (): 'github' | 'gitlab' => 'github',
    listCandidates,
    policyRefusal: (issueId: string, options?: { branch?: string }) => autoMergePolicyRefusal(issueId, policy, options),
    latestAutoMerge: () => options.latest ?? null,
    mergeGate,
    schedule: (issueId: string, canSchedule: (latest: PendingAutoMerge) => boolean, kind?: 'feature' | 'strike') => postAutoMergeSchedulePayload({ issueId, ...(kind ? { kind } : {}) }, {
      ...policy,
      now: () => new Date('2026-09-24T12:00:00Z'),
      mergeGate,
      isEligible: (id, eligibilityOptions) => isAutoMergeEligible(id, {
        getFacts: factsReads,
        getIssueLabels: async () => labels,
        getProjectDefault: projectDefault,
        isGlobalUatRequired: () => globalRequireUat,
        ciTestsRequired: () => false,
        readReviews,
        isTrainOn: () => trainOn,
        droppedFromBatch: () => false,
      }, eligibilityOptions),
      resolveProject: () => ({ projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/repos/overdeck' }),
      schedule: (input) => insert({ ...input, canSchedule }),
      announce: vi.fn(),
    }),
    // PAN-4772: no stale-approval re-review unless a test wires one.
    rereview: vi.fn(async (): Promise<string | null> => null),
    log: vi.fn(),
    env: {},
  };
  return { deps, insert, listCandidates, factsReads };
}

function row(status: PendingAutoMerge['status'], overrides: Partial<PendingAutoMerge> = {}): PendingAutoMerge {
  return {
    id: 7,
    issueId: 'PAN-42',
    prUrl: PR_URL,
    projectKey: 'overdeck',
    forge: 'github',
    status,
    scheduledMergeAt: '2026-09-24T11:00:00.000Z',
    scheduledAt: '2026-09-24T10:55:00.000Z',
    ...overrides,
  };
}

const MARKER_HEAD = 'a7b64f7c0000000000000000000000000000abcd';

/** A `gh pr view` payload: approved only by a trusted verdict marker comment. */
function markerApprovedPr(marker = `<!-- overdeck-verdict: APPROVED sha=${MARKER_HEAD} -->`): IssuePullRequestData {
  return {
    number: 42,
    title: 'feat: forty-two',
    url: PR_URL,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feature/pan-42',
    headRefOid: MARKER_HEAD,
    author: { login: 'eltmon' },
    createdAt: '2026-09-24T09:00:00Z',
    updatedAt: '2026-09-24T11:00:00Z',
    // No branch protection: the forge reaches no review decision.
    reviewDecision: '',
    reviewRequests: [],
    statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    files: [],
    labels: [],
    mergeable: 'MERGEABLE',
    body: 'Closes #42',
    comments: [{
      body: `${marker}\nLooks good.`,
      createdAt: '2026-09-24T11:00:00Z',
      author: { login: 'eltmon' },
      authorAssociation: 'OWNER',
    }],
    commits: [{ oid: MARKER_HEAD, committedDate: '2026-09-24T10:00:00Z' }],
  };
}

function listed(overrides: Partial<ListedPr> = {}): ListedPr {
  return {
    number: 42,
    url: PR_URL,
    title: 'feat: forty-two',
    state: 'OPEN',
    mergedAt: null,
    mergeable: 'MERGEABLE',
    headRefName: 'feature/pan-42',
    headRefOid: 'abc123',
    isDraft: false,
    reviewDecision: '',
    reviewRequests: [],
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

describe('scheduleReadyAutoMerges (#3983)', () => {
  it('schedules a PR opted in by its auto-merge label that passes the merge gate', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'] });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-42',
      prUrl: PR_URL,
      prNumber: 42,
      projectKey: 'overdeck',
      scheduledMergeAt: '2026-09-24T12:05:00.000Z',
      headSha: 'abc123',
    }));
  });

  it('picks in the pulse lane and asks the door in the foreground, so low-data mode stops neither (PAN-7396)', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'] });
    const lanes: Array<string | undefined> = [];
    await scheduleReadyAutoMerges({
      ...deps,
      mergeGate: (...args) => { lanes.push(currentNetworkLane()); return deps.mergeGate(...args); },
      schedule: (...args) => { lanes.push(currentNetworkLane()); return deps.schedule(...args); },
    });
    expect(lanes).toEqual(['pulse', 'foreground']);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('does not remember a door that got no answer as a refusal (PAN-7396)', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'] });
    const schedule = vi.fn(async (...args: Parameters<typeof deps.schedule>) => {
      if (schedule.mock.calls.length > 1) return deps.schedule(...args);
      noteUnreachable('api.github.com');
      return { status: 422, body: { error: 'the pull request could not be read' } };
    });
    try {
      await expect(scheduleReadyAutoMerges({ ...deps, schedule })).resolves.toMatchObject([{ scheduled: false, reason: 'GitHub does not answer now' }]);
      noteAnswered('api.github.com');
      await expect(scheduleReadyAutoMerges({ ...deps, schedule })).resolves.toMatchObject([{ scheduled: true }]);
      expect(insert).toHaveBeenCalledTimes(1);
    } finally {
      resetBreakersForTests();
      resetDecisionReadsForTests();
    }
  });

  it('creates no auto-merge row for a Deft issue that requires a human merge (PAN-4820)', async () => {
    const { deps, insert, factsReads } = world({ labels: ['auto-merge'] });
    const outcomes = await scheduleReadyAutoMerges({
      ...deps,
      deftHold: async (issueId) => `${issueId} runs on Deft and requires a human merge`,
    });
    expect(outcomes).toEqual([
      { projectKey: 'overdeck', issueId: 'PAN-42', scheduled: false, reason: 'PAN-42 runs on Deft and requires a human merge' },
    ]);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
  });

  it('schedules a PR opted in by the project default', async () => {
    const { deps, insert } = world({ projectDefault: 'auto' });
    await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('schedules a PR approved only by a trusted verdict marker that names its head', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: (issueId) => getPrFacts(issueId, {
        fetchGitHubPr: async () => ({ issueId, pr: markerApprovedPr() }),
      }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('schedules a PR approved by a GitHub review of its exact head, with no marker', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: (issueId) => getPrFacts(issueId, {
        fetchGitHubPr: async () => ({ issueId, pr: { ...markerApprovedPr(), comments: [] } }),
      }),
      readReviews: async () => ({ headRefOid: MARKER_HEAD, reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: MARKER_HEAD } }] }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ headSha: MARKER_HEAD }));
  });

  it('schedules on the first tick after the PR turns ready, with no operator action', async () => {
    // Tick 1: green and mergeable, but no approval yet. Tick 2: the reviewer
    // has posted a marker naming the head, so the PR is ready.
    let pr: IssuePullRequestData = { ...markerApprovedPr(), comments: [] };
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: (issueId) => getPrFacts(issueId, { fetchGitHubPr: async () => ({ issueId, pr }) }),
    });
    const before = await scheduleReadyAutoMerges(deps);
    expect(before[0]).toMatchObject({ scheduled: false });
    expect(insert).not.toHaveBeenCalled();

    pr = markerApprovedPr();
    const after = await scheduleReadyAutoMerges(deps);
    expect(after).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a PR whose marker approval names no head (#3983)', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: (issueId) => getPrFacts(issueId, {
        fetchGitHubPr: async () => ({ issueId, pr: markerApprovedPr('<!-- overdeck-verdict: APPROVED -->') }),
      }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: expect.stringContaining(`PR is not approved at PR HEAD ${MARKER_HEAD}`) });
  });

  it('does not schedule a PR whose marker approves an older head (#3983)', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: (issueId) => getPrFacts(issueId, {
        fetchGitHubPr: async () => ({
          issueId,
          pr: markerApprovedPr('<!-- overdeck-verdict: APPROVED sha=b1b2b3b40000000000000000000000000000ffff -->'),
        }),
      }),
    });
    await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
  });

  it('does not schedule a PR whose tracker issue is closed, and reads no forge for it', async () => {
    const { deps, insert, factsReads } = world({ labels: ['auto-merge'], closed: true });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'PAN-42 is closed in the tracker' });
  });

  it('does not schedule a PR nothing opts in, and reads no forge for it', async () => {
    const { deps, insert, factsReads } = world();
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'UAT is still required before merge' });
  });

  it('does not schedule a PR labelled hold-for-uat in an auto project', async () => {
    const { deps, insert, factsReads } = world({ labels: ['hold-for-uat'], projectDefault: 'auto' });
    await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
  });

  it('does not schedule a PR in a project that holds for UAT', async () => {
    const { deps, insert } = world({ projectDefault: 'hold', globalRequireUat: false });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'UAT is still required before merge' });
  });

  it('does not schedule a PR carrying a blocker label', async () => {
    const { deps, insert } = world({ labels: ['auto-merge', 'do-not-merge'] });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'issue carries blocker label: do-not-merge' });
  });

  it('does not schedule when the merge gate says the PR is not ready', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], getFacts: async () => facts({ checks: 'red' }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'CI checks failing on PR HEAD abc123' });
  });

  it('does not schedule when the merge gate holds for a failed UAT the issue requires', async () => {
    const failedUat = facts({ uatVerdict: { status: 'failed', sha: 'abc123', postedAt: null } });
    const { deps, insert } = world({ labels: ['auto-merge'], getFacts: async () => failedUat });
    deps.mergeGate = (issueId: string) => evaluateIssueMergeGate(issueId, {
      getFacts: async () => failedUat,
      ciTestsRequired: () => false,
      uatRequired: async () => true,
    });
    await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
  });

  it('schedules nothing while OVERDECK_DISABLE_AUTO_MERGE=1 is set', async () => {
    const { deps, insert, listCandidates } = world({ labels: ['auto-merge'] });
    const outcomes = await scheduleReadyAutoMerges({ ...deps, env: { OVERDECK_DISABLE_AUTO_MERGE: '1' } });
    expect(outcomes).toEqual([]);
    expect(listCandidates).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it('schedules a ready PR while the merge train is off: off means per-PR merges (PAN-4753 D4)', async () => {
    const { deps, insert, listCandidates } = world({ labels: ['auto-merge'], trainOn: false });
    await scheduleReadyAutoMerges(deps);
    expect(listCandidates).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('leaves a normal-priority PR to the batch while the merge train is on (PAN-4753 D4)', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], trainOn: true });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes).toEqual([expect.objectContaining({
      issueId: 'PAN-42', scheduled: false, reason: expect.stringContaining('the merge train batches this PR'),
    })]);
  });

  it.each([
    [['auto-merge', 'critical']],
    [['auto-merge', 'blocks-main']],
    [['auto-merge', 'substrate-improvement', 'bug']],
  ])('schedules a high-priority PR at once while the merge train is on: %j (PAN-4753 D4)', async (labels) => {
    const { deps, insert } = world({ labels, trainOn: true });
    await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('skips a GitLab project with one log line', async () => {
    const { deps, insert, listCandidates } = world({ labels: ['auto-merge'] });
    const gitlab = { key: 'gitlab-only', config: { name: 'GitLab only', path: '/repos/gitlab-only' } };
    deps.listProjects = () => [gitlab];
    deps.forgeOf = () => 'gitlab';
    await scheduleReadyAutoMerges(deps);
    await scheduleReadyAutoMerges(deps);
    expect(listCandidates).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('gitlab-only is a GitLab project'));
  });

  it.each(['pending', 'merging'] as const)('leaves an issue alone whose auto-merge is already %s', async (status) => {
    const { deps, insert, factsReads } = world({ labels: ['auto-merge'], latest: row(status, { headSha: 'abc123' }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: `auto-merge already ${status}` });
  });

  it('keeps a failed auto-merge for the same PR head', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], latest: row('failed', { headSha: 'abc123' }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'auto-merge failed for this PR head' });
  });

  it.each([
    ['the same head', { headSha: 'abc123' }],
    ['a new head', { headSha: 'old999' }],
  ] as const)('keeps a cancelled PR cancelled at %s until someone re-schedules it, with no forge read', async (_label, where) => {
    const { deps, insert, factsReads } = world({
      labels: ['auto-merge'], listedUrl: PR_URL, latest: row('cancelled', { ...where, cancelledBy: 'operator' }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(factsReads).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({
      scheduled: false,
      reason: 'auto-merge cancelled by the operator; re-schedule it to resume',
    });
  });

  it.each([
    ['named by the listing', PR_URL],
    ['named only by the gate', undefined],
  ] as const)('schedules another PR of an issue whose earlier PR was cancelled, %s (PAN-7352)', async (_label, listedUrl) => {
    const { deps, insert } = world({
      labels: ['auto-merge'], listedUrl, latest: row('cancelled', { prUrl: `${PR_URL}0`, headSha: 'old999' }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ prUrl: PR_URL, headSha: 'abc123' }));
  });

  it('keeps a PR the listing does not name cancelled once the gate names it, and names who cancelled it (PAN-7352)', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'], latest: row('cancelled', { headSha: 'old999', cancelledBy: 'conv-flywheel' }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({
      scheduled: false,
      reason: 'auto-merge cancelled by conv-flywheel; re-schedule it to resume',
    });
  });

  it('matches a cancelled merge set by its stored PR, with no forge read (PAN-7352)', async () => {
    const pass = async (cancelledPr: string) => {
      const { deps, insert, factsReads } = world({ labels: ['auto-merge'], latest: row('cancelled', { prUrl: cancelledPr }) });
      const [outcome] = await scheduleReadyAutoMerges({
        ...deps,
        listProjects: () => [{ key: 'overdeck', config: { ...OVERDECK.config, workspace: { type: 'polyrepo' as const }, auto_merge_polyrepo: true } }],
        listMergeSetCandidates: async () => only('pan-42'),
        mergeSetPr: async () => ({ url: PR_URL }),
      });
      return { outcome, insert, factsReads };
    };
    const held = await pass(PR_URL);
    expect(held.outcome?.reason).toMatch(/^auto-merge cancelled by/);
    expect(held.factsReads).not.toHaveBeenCalled();
    expect(held.insert).not.toHaveBeenCalled();

    // A new merge set of the issue has another PR: the earlier cancel does not hold it.
    const later = await pass(`${PR_URL}0`);
    expect(later.outcome).toMatchObject({ scheduled: true });
  });

  it('asks for the row of the PR it judges, so a newer row of another PR never hides a cancel (PAN-7352)', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], listedUrl: PR_URL });
    deps.latestAutoMerge = vi.fn((_issueId: string, prUrl?: string) => (prUrl === PR_URL
      ? row('cancelled', { id: 7 })
      : row('merged', { id: 8, prUrl: `${PR_URL}0` })));
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]?.reason).toMatch(/^auto-merge cancelled by/);
  });

  it.each(['blocked', 'failed'] as const)('does not re-arm a %s row written before heads were recorded', async (status) => {
    const { deps, insert } = world({ labels: ['auto-merge'], latest: row(status) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).not.toHaveBeenCalled();
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: `auto-merge ${status} for this PR head` });
  });

  it.each(['failed', 'blocked'] as const)('re-arms a %s auto-merge once the PR has a new head', async (status) => {
    const { deps, insert } = world({ labels: ['auto-merge'], latest: row(status, { headSha: 'old999' }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ headSha: 'abc123' }));
  });

  it('re-arms a blocked auto-merge at the same head once the gate passes again', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], latest: row('blocked', { headSha: 'abc123' }) });
    await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['red', 'PAN-42 is not ready to merge: a check failed', 0],
    ['pending', 'PAN-42 waited 60 minutes for its checks: CI checks still pending', 0],
    // PAN-7368: a row stopped for any other reason gets its window while CI runs.
    ['pending', 'PAN-42 is not ready to merge: HTTP 502', 1],
  ] as const)('a blocked auto-merge, checks %s, blocked because "%s": %i new', async (checks, failureReason, count) => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      latest: row('blocked', { headSha: 'abc123', failureReason }),
      getFacts: async () => facts({ checks }),
    });
    await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(count);
  });

  it('does not overwrite a cancel that lands while the pass reads the forge', async () => {
    const { deps, insert } = world({
      labels: ['auto-merge'],
      latest: row('blocked', { headSha: 'abc123' }),
      latestAtInsert: row('cancelled', { headSha: 'abc123' }),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.results[0]?.value).toMatchObject({ created: false });
    expect(outcomes[0]).toMatchObject({ scheduled: false, reason: 'auto-merge became cancelled during the pass' });
  });

  it('schedules again after an earlier auto-merge of the issue merged', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], latest: row('merged') });
    await scheduleReadyAutoMerges(deps);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('keeps going when one project fails to list its candidates', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'] });
    deps.listProjects = () => [{ key: 'broken', config: { name: 'Broken', path: '/repos/broken' } }, OVERDECK];
    deps.listCandidates = vi.fn(async (projectPath: string): Promise<ScheduleCandidates | null> => {
      if (projectPath === '/repos/broken') throw new Error('gh failed');
      return only('PAN-42');
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledTimes(1);
  });
});

describe('latestAutoMergeAllowsSchedule (#3983)', () => {
  const pr = { url: PR_URL, headSha: 'abc123' };

  it('allows a first schedule, and one after a merge', () => {
    expect(latestAutoMergeAllowsSchedule(null, pr)).toBe(true);
    expect(latestAutoMergeAllowsSchedule(row('merged', { headSha: 'abc123' }), pr)).toBe(true);
  });

  it('holds a cancel for the PR it was given for, at any head, and for no other PR (PAN-7352)', () => {
    expect(latestAutoMergeAllowsSchedule(row('cancelled', { headSha: 'abc123' }), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('cancelled'), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('cancelled', { headSha: 'def456' }), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('cancelled', { prUrl: `${PR_URL}/` }), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('cancelled', { prUrl: `${PR_URL}0`, headSha: 'abc123' }), pr)).toBe(true);
    // A PR that cannot be named may be the cancelled one.
    expect(latestAutoMergeAllowsSchedule(row('cancelled', { prUrl: `${PR_URL}0` }), { url: null, headSha: 'abc123' })).toBe(false);
  });

  it('re-arms blocked and failed rows only on a head it can compare', () => {
    expect(latestAutoMergeAllowsSchedule(row('blocked'), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('failed'), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('failed', { headSha: 'abc' }), pr)).toBe(false);
    expect(latestAutoMergeAllowsSchedule(row('failed', { headSha: 'def456' }), pr)).toBe(true);
    expect(latestAutoMergeAllowsSchedule(row('blocked', { headSha: 'abc123' }), pr)).toBe(true);
    expect(latestAutoMergeAllowsSchedule(row('failed', { prUrl: `${PR_URL}0` }), pr)).toBe(true);
  });

  it('re-arms a row blocked by a refusal inside triggerMerge at the same head (PAN-4540)', () => {
    const refused = row('blocked', { headSha: 'abc123', failureReason: 'PAN-1 is not ready to merge: Cannot merge: the forge has not computed mergeability yet' });
    expect(latestAutoMergeAllowsSchedule(refused, pr)).toBe(true);
  });
});

describe('listScheduleCandidates (#3983)', () => {
  it('takes a PR whose only cancelled check belongs to an optional workflow (PAN-8242)', async () => {
    const link = (run: number) => `https://github.com/eltmon/overdeck/actions/runs/${run}/job/9`;
    const rows = [listed({ statusCheckRollup: [
      { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: link(1) },
      { name: 'installer', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: link(2) },
    ] })];
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => rows }))
      .resolves.toMatchObject({ candidates: [{ issueId: 'PAN-42' }], dropped: [] });
  });

  it('lists open green feature PRs without reading the forge review decision', async () => {
    const rows: ListedPr[] = [
      listed(),
      // PAN-4753 WI-6: a strike PR is a candidate too.
      listed({ number: 43, headRefName: 'strike/pan-43' }),
      // Automatic merges land feature/<id> only: nothing links these.
      listed({ number: 44, headRefName: 'fix/pan-3983-merge-train-schedule' }),
      listed({ number: 45, headRefName: 'feat/pan-45' }),
      listed({ number: 46, headRefName: 'feature/pan-46', isDraft: true }),
      listed({ number: 47, headRefName: 'feature/pan-47', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
      listed({ number: 48, headRefName: 'feature/pan-48', statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }] }),
      // PAN-4589: a failing commit status (Dagger Cloud) excludes it too.
      listed({ number: 53, headRefName: 'feature/pan-53', statusCheckRollup: [{ state: 'FAILURE' }] }),
      listed({ number: 49, headRefName: 'feature/pan-49', mergeable: 'CONFLICTING' }),
      listed({ number: 50, headRefName: 'feature/pan-50', state: 'CLOSED' }),
      listed({ number: 51, headRefName: 'feature/pan-51', state: 'MERGED', mergedAt: '2026-09-24T08:00:00Z' }),
      // Mergeability not computed yet: the gate decides.
      listed({ number: 52, headRefName: 'feature/pan-52', mergeable: 'UNKNOWN' }),
    ];
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => rows }))
      .resolves.toEqual({
        candidates: [
          { ...feature('PAN-42'), url: PR_URL },
          { ...strikeCandidate('PAN-43'), url: PR_URL },
          // PAN-7368: checks that run do not rule a PR out; the gate says whether it is approved.
          { ...feature('PAN-48'), url: PR_URL, running: { head: 'abc123', reason: 'checks pending in the PR listing at abc123', state: `${PR_URL} abc123 ` } },
          { ...feature('PAN-52'), url: PR_URL },
        ],
        // PAN-5036: open gate-linked PRs the listing rules out, with the head it judged.
        dropped: [
          { ...feature('PAN-46'), url: PR_URL, head: 'abc123', reason: 'PR is a draft' },
          { ...feature('PAN-47'), url: PR_URL, head: 'abc123', reason: 'checks red in the PR listing at abc123' },
          { ...feature('PAN-53'), url: PR_URL, head: 'abc123', reason: 'checks red in the PR listing at abc123' },
          { ...feature('PAN-49'), url: PR_URL, head: 'abc123', reason: 'PR conflicts with its base in the PR listing at abc123' },
        ],
      });
  });

  it('names the PR of each candidate, so a cancel is matched before any forge read (PAN-7352)', async () => {
    const rows: ListedPr[] = [
      listed({ url: PR_URL }),
      listed({ number: 47, headRefName: 'feature/pan-47', url: `${PR_URL}7`, mergeable: 'CONFLICTING' }),
    ];
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => rows })).resolves.toMatchObject({
      candidates: [{ issueId: 'PAN-42', url: PR_URL }],
      dropped: [{ issueId: 'PAN-47', url: `${PR_URL}7` }],
    });
  });

  it('answers null when the listing read failed, and an empty listing when there are no PRs (PAN-5036)', async () => {
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => null })).resolves.toBeNull();
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => [] }))
      .resolves.toEqual({ candidates: [], dropped: [] });
  });

  it('links an issue by its feature or strike branch only (PAN-4753)', () => {
    expect(gateCandidateFromBranch('feature/pan-3983')).toEqual(feature('PAN-3983'));
    expect(gateCandidateFromBranch('strike/min-1039')).toEqual(strikeCandidate('MIN-1039'));
    expect(gateCandidateFromBranch('Strike/PAN-7')).toEqual({ issueId: 'PAN-7', kind: 'strike', branch: 'Strike/PAN-7' });
    expect(gateCandidateFromBranch('fix/pan-3983-merge-train-schedule')).toBeNull();
    expect(gateCandidateFromBranch('strike/pan-3983-extra')).toBeNull();
    expect(gateCandidateFromBranch(undefined)).toBeNull();
    expect(gateCandidateFromBranch('feature/us100')).toEqual(feature('US100'));
    expect(gateCandidateFromBranch('strike/de100')).toEqual(strikeCandidate('DE100'));
    expect(gateCandidateFromBranch('feature/us100abc')).toBeNull();
  });

  it('keys a strike and a feature PR of the same issue apart', async () => {
    const rows: ListedPr[] = [
      listed({ number: 60, headRefName: 'feature/pan-60' }),
      listed({ number: 61, headRefName: 'strike/pan-60', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    ];
    await expect(listScheduleCandidates('/repos/overdeck', { listPullRequests: async () => rows })).resolves.toEqual({
      candidates: [{ ...feature('PAN-60'), url: PR_URL }],
      dropped: [{ ...strikeCandidate('PAN-60'), url: PR_URL, head: 'abc123', reason: 'checks red in the PR listing at abc123' }],
    });
  });

  it('defaults to the open-only listing, never the combined one (PAN-5042)', async () => {
    derivedIssueStateMocks.readOpenRepoPullRequests.mockResolvedValue([listed()]);
    derivedIssueStateMocks.readRepoPullRequests.mockRejectedValue(new Error('must not be called'));

    await expect(listScheduleCandidates('/repos/overdeck')).resolves.toEqual({ candidates: [{ ...feature('PAN-42'), url: PR_URL }], dropped: [] });
    expect(derivedIssueStateMocks.readOpenRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
    expect(derivedIssueStateMocks.readRepoPullRequests).not.toHaveBeenCalled();
  });

  it('returns null, never throws, when the default open listing read fails (PAN-5042)', async () => {
    derivedIssueStateMocks.readOpenRepoPullRequests.mockResolvedValue(null);

    await expect(listScheduleCandidates('/repos/overdeck')).resolves.toBeNull();
  });
});

describe('runAutoMergeSchedulerTick (#3983)', () => {
  it('reports a streak of abandoned passes once, and its end once (PAN-7164)', async () => {
    vi.useFakeTimers();
    resetSchedulerOutcomes();
    try {
      const notify = vi.fn();
      let hang = false;
      const deps = {
        listProjects: () => [OVERDECK, { ...OVERDECK, key: 'later' }],
        forgeOf: (): 'github' | 'gitlab' => 'github',
        policyRefusal: () => null,
        latestAutoMerge: () => null,
        listCandidates: () => (hang ? new Promise<never>(() => {}) : Promise.resolve(only())),
        log: vi.fn(),
        notify,
        env: {},
      };
      // Ends any streak an earlier test left open.
      await runAutoMergeSchedulerTick(deps, 1_000);
      notify.mockClear();
      hang = true;
      for (let pass = 0; pass < 2; pass += 1) {
        const hung = runAutoMergeSchedulerTick(deps, 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
        await hung;
      }
      expect(notify.mock.calls).toEqual([[{ level: 'warn', message: expect.stringContaining('while it read overdeck') }]]);
      expect(listNotScheduledAutoMerges().map((skip) => skip.projectKey).sort()).toEqual(['later', 'overdeck']);

      hang = false;
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'success' }));
      expect(listNotScheduledAutoMerges()).toEqual([]);
    } finally {
      vi.useRealTimers();
      resetSchedulerOutcomes();
    }
  });

  it('lets an abandoned pass that wakes up later start no forge read and write nothing', async () => {
    vi.useFakeTimers();
    try {
      let releaseList!: (listing: ScheduleCandidates) => void;
      const { deps, insert, factsReads } = world({ labels: ['auto-merge'] });
      let calls = 0;
      deps.listCandidates = vi.fn(async (): Promise<ScheduleCandidates | null> => {
        calls += 1;
        // The first pass hangs on its listing; the next tick's pass lists nothing.
        return calls === 1 ? new Promise((resolve) => { releaseList = resolve; }) : only();
      });

      const stale = runAutoMergeSchedulerTick(deps, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(stale).resolves.toEqual([]);
      const next = runAutoMergeSchedulerTick(deps, 1_000);
      await next;

      // The hung listing finally answers, long after the pass was abandoned.
      releaseList(only('PAN-42'));
      await vi.advanceTimersByTimeAsync(0);
      expect(factsReads).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandons a hung pass with a log line so the next tick runs', async () => {
    vi.useFakeTimers();
    try {
      const log = vi.fn();
      const listProjects = vi.fn(() => [OVERDECK]);
      const deps = {
        listProjects,
        forgeOf: (): 'github' | 'gitlab' => 'github',
        policyRefusal: () => null,
        latestAutoMerge: () => null,
        listCandidates: () => new Promise<never>(() => {}),
        log,
        env: {},
      };
      const hung = runAutoMergeSchedulerTick(deps, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(hung).resolves.toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('abandoning it'));

      const next = runAutoMergeSchedulerTick(deps, 1_000);
      expect(next).not.toBe(hung);
      await vi.advanceTimersByTimeAsync(1_000);
      await next;
      expect(listProjects).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('joins a pass already in flight instead of starting a second one', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const listProjects = vi.fn(() => [OVERDECK]);
    const deps = {
      listProjects,
      forgeOf: (): 'github' | 'gitlab' => 'github',
      policyRefusal: () => null,
      latestAutoMerge: () => null,
      listCandidates: async () => { await gate; return only(); },
      log: vi.fn(),
      env: {},
    };
    const first = runAutoMergeSchedulerTick(deps);
    const second = runAutoMergeSchedulerTick(deps);
    expect(second).toBe(first);
    release();
    await first;
    expect(listProjects).toHaveBeenCalledTimes(1);
    // The finished pass is released: the next tick starts a fresh one.
    await runAutoMergeSchedulerTick(deps);
    expect(listProjects).toHaveBeenCalledTimes(2);
  });
});

/**
 * PAN-4772 (the PAN-4759 / #4768 incident): approved at head A, the agent
 * pushed head B, and the PR sat "approved and green" with no review request
 * and no visible reason.
 */
describe('stale approval re-review and visible skip reasons (PAN-4772)', () => {
  const HEAD_A = '1d360ce2d0000000000000000000000000000000';
  const HEAD_B = '697a05f820000000000000000000000000000000';
  type JournalEntry = import('../../../../lib/cloister/pipeline-journal.js').PipelineJournalEntry;

  function staleWorld() {
    let current = facts({ headSha: HEAD_A });
    const w = world({ labels: ['auto-merge'], getFacts: async () => current });
    const journal: JournalEntry[] = [];
    const requestReview = vi.fn(async () => ({ kind: 'started' as const, autoRequeueCount: 0 }));
    w.deps.rereview = vi.fn((issueId: string, gateFacts: Parameters<typeof rereviewStaleApproval>[1]) => rereviewStaleApproval(issueId, gateFacts, {
      workspacePathFor: () => '/repos/overdeck/workspaces/feature-pan-42',
      exists: () => true,
      readJournal: () => journal,
      appendEntry: (_path, entry) => {
        const stamped = { at: '2026-11-02T02:45:00.000Z', ...entry };
        journal.push(stamped);
        return stamped;
      },
      requestReview,
    }));
    return { ...w, requestReview, journal, setFacts: (next: Partial<PrFacts>) => { current = facts(next); } };
  }

  it('requests exactly one review for head B, then schedules once B is approved', async () => {
    const { deps, insert, requestReview, setFacts } = staleWorld();

    // Approved at A: scheduled as before.
    await expect(scheduleReadyAutoMerges(deps)).resolves.toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    deps.latestAutoMerge = () => row('blocked', { headSha: HEAD_A });

    // Head B pushed after the approval: GitHub still says APPROVED.
    setFacts({ headSha: HEAD_B, approvedAtHead: false });
    const [stale] = await scheduleReadyAutoMerges(deps);
    expect(stale).toMatchObject({
      scheduled: false,
      head: HEAD_B,
      reason: expect.stringContaining('approval is stale at 697a05f8; review re-requested (started)'),
    });
    expect(requestReview).toHaveBeenCalledTimes(1);

    // Every later tick at B asks nothing more.
    for (let tick = 0; tick < 3; tick += 1) {
      const [again] = await scheduleReadyAutoMerges(deps);
      expect(again.reason).toContain('review already re-requested for this head');
    }
    expect(requestReview).toHaveBeenCalledTimes(1);

    // The review approves B: the PR schedules with no human action.
    setFacts({ headSha: HEAD_B, approvedAtHead: true });
    await expect(scheduleReadyAutoMerges(deps)).resolves.toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it('does not ask for review when the gate refuses for another reason', async () => {
    const { deps, requestReview, setFacts } = staleWorld();
    setFacts({ headSha: HEAD_B, checks: 'red' });
    const [outcome] = await scheduleReadyAutoMerges(deps);
    expect(outcome.reason).toBe(`CI checks failing on PR HEAD ${HEAD_B}`);
    expect(requestReview).not.toHaveBeenCalled();
  });

  it('keeps each skip reason from the last completed tick and logs it only when it changes', async () => {
    vi.useFakeTimers();
    resetSchedulerOutcomes();
    try {
      vi.setSystemTime(new Date('2026-11-02T02:45:00.000Z'));
      const { deps, setFacts } = staleWorld();
      setFacts({ headSha: HEAD_B, checks: 'red' });

      await runAutoMergeSchedulerTick(deps, 1_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()).toEqual([{
        issueId: 'PAN-42', projectKey: 'overdeck', head: HEAD_B,
        reason: `CI checks failing on PR HEAD ${HEAD_B}`, at: '2026-11-02T02:45:00.000Z',
      }]);
      const notScheduledLogs = () => deps.log.mock.calls.filter(([line]) => String(line).includes('PAN-42 not scheduled')).length;
      expect(notScheduledLogs()).toBe(1);

      setFacts({ headSha: HEAD_B, mergeable: false });
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()[0].reason).toContain('PR is not mergeable');
      expect(notScheduledLogs()).toBe(2);

      // Scheduled now: nothing left to explain.
      setFacts({ headSha: HEAD_B });
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()).toEqual([]);
    } finally {
      vi.useRealTimers();
      resetSchedulerOutcomes();
    }
  });

  it('does not report an issue that is already pending as not scheduled', async () => {
    vi.useFakeTimers();
    resetSchedulerOutcomes();
    try {
      const { deps } = world({ labels: ['auto-merge'], latest: row('pending') });
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()).toEqual([]);
    } finally {
      vi.useRealTimers();
      resetSchedulerOutcomes();
    }
  });

  it('keeps the previous reasons when a pass is abandoned', async () => {
    vi.useFakeTimers();
    resetSchedulerOutcomes();
    try {
      const { deps, setFacts } = staleWorld();
      setFacts({ headSha: HEAD_B, checks: 'red' });
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()).toHaveLength(1);

      deps.listCandidates = vi.fn(() => new Promise<never>(() => {}));
      const hung = runAutoMergeSchedulerTick(deps, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(hung).resolves.toEqual([]);
      // PAN-7164: they stay, and the project that hung says so where the board shows it.
      expect(listNotScheduledAutoMerges()).toEqual([
        expect.not.objectContaining({ scope: 'project' }),
        expect.objectContaining({ scope: 'project', projectKey: 'overdeck', reason: expect.stringContaining('while it read overdeck') }),
      ]);
    } finally {
      vi.useRealTimers();
      resetSchedulerOutcomes();
    }
  });
});

/**
 * PAN-5036: three approved, green, CLEAN PRs sat unscheduled for 40 minutes
 * with `notScheduled: []` and no log line, because a failed or stale PR
 * listing looked exactly like "nothing to schedule".
 */
describe('a failed or stale PR listing is never silent (PAN-5036)', () => {
  const HEAD = '697a05f820000000000000000000000000000000';

  it('records a project skip reason and one log line while the listing read fails, and logs when it clears', async () => {
    vi.useFakeTimers();
    resetSchedulerOutcomes();
    try {
      vi.setSystemTime(new Date('2026-11-04T15:00:00.000Z'));
      const { deps, insert, factsReads } = world({ labels: ['auto-merge'] });
      let rows: readonly ListedPr[] | null = null;
      deps.listCandidates = vi.fn((projectPath: string) => listScheduleCandidates(projectPath, { listPullRequests: async () => rows }));
      const unavailableLogs = () => deps.log.mock.calls.filter(([line]) => String(line).includes('PR listing unavailable')).length;

      await runAutoMergeSchedulerTick(deps, 1_000);
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(listNotScheduledAutoMerges()).toEqual([{
        issueId: 'overdeck', projectKey: 'overdeck', scope: 'project',
        reason: expect.stringContaining('PR listing unavailable'), at: '2026-11-04T15:00:00.000Z',
      }]);
      expect(unavailableLogs()).toBe(1);
      expect(factsReads).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();

      // The forge answers again: the PR schedules and the project skip clears.
      rows = [listed()];
      await runAutoMergeSchedulerTick(deps, 1_000);
      expect(insert).toHaveBeenCalledTimes(1);
      expect(listNotScheduledAutoMerges()).toEqual([]);
      expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('project overdeck: cleared "PR listing unavailable'));
    } finally {
      vi.useRealTimers();
      resetSchedulerOutcomes();
    }
  });

  it('names the head of a PR that no check has started on, with no forge read', async () => {
    const { deps, insert, factsReads } = world({ labels: ['auto-merge'] });
    deps.listCandidates = vi.fn((projectPath: string) => listScheduleCandidates(projectPath, { listPullRequests: async () => [listed({ headRefOid: HEAD, statusCheckRollup: [] })] }));
    await expect(scheduleReadyAutoMerges(deps)).resolves.toEqual([{
      projectKey: 'overdeck', issueId: 'PAN-42', scheduled: false, head: HEAD, reason: 'checks pending in the PR listing at 697a05f8',
    }]);
    expect(factsReads).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it('runs a ruled-out PR through the free checks first, so policy and pending rows keep their meaning', async () => {
    const conflicting = listed({ headRefOid: HEAD, mergeable: 'CONFLICTING' });
    const listCandidates = vi.fn((projectPath: string) => listScheduleCandidates(projectPath, { listPullRequests: async () => [conflicting] }));

    const notOptedIn = world();
    notOptedIn.deps.listCandidates = listCandidates;
    const [refused] = await scheduleReadyAutoMerges(notOptedIn.deps);
    expect(refused).toMatchObject({ issueId: 'PAN-42', scheduled: false });
    expect(refused.reason).not.toContain('PR listing');

    const alreadyPending = world({ labels: ['auto-merge'], latest: row('pending') });
    alreadyPending.deps.listCandidates = listCandidates;
    await expect(scheduleReadyAutoMerges(alreadyPending.deps)).resolves.toEqual([{
      projectKey: 'overdeck', issueId: 'PAN-42', scheduled: false, reason: 'auto-merge already pending', alreadyScheduled: true,
    }]);

    const optedIn = world({ labels: ['auto-merge'] });
    optedIn.deps.listCandidates = listCandidates;
    await expect(scheduleReadyAutoMerges(optedIn.deps)).resolves.toEqual([{
      projectKey: 'overdeck', issueId: 'PAN-42', scheduled: false, head: HEAD,
      reason: 'PR conflicts with its base in the PR listing at 697a05f8',
    }]);
    expect(optedIn.factsReads).not.toHaveBeenCalled();
  });
});

describe('strike candidates (PAN-4753 WI-6)', () => {
  const strikeFacts = () => facts({ headBranch: 'strike/pan-42' });

  it('gates a green strike on its own branch and schedules it as a strike, keeping the cooldown', async () => {
    // Train on: a normal feature would wait for a batch; a strike is high priority.
    const { deps, insert, factsReads } = world({ labels: ['auto-merge'], trainOn: true, getFacts: async () => strikeFacts() });
    deps.listCandidates = vi.fn(async (): Promise<ScheduleCandidates | null> => ({ candidates: [strikeCandidate('pan-42')], dropped: [] }));
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: true }]);
    expect(factsReads.mock.calls.length).toBeGreaterThan(0);
    for (const call of factsReads.mock.calls) expect(call[1]).toMatchObject({ preferBranch: 'strike/pan-42' });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0]![0]).toMatchObject({
      issueId: 'PAN-42',
      kind: 'strike',
      scheduledAt: '2026-09-24T12:00:00.000Z',
      // D4: high-priority merges keep the 5-minute cancel window.
      scheduledMergeAt: '2026-09-24T12:05:00.000Z',
    });
  });

  it('schedules strikes before features in the same pass', async () => {
    // Each read answers the PR on the branch it asked for.
    const { deps, insert } = world({
      labels: ['auto-merge'],
      getFacts: async (issueId, options) => facts({ headBranch: options?.preferBranch ?? `feature/${issueId.toLowerCase()}` }),
    });
    deps.listCandidates = vi.fn(async (): Promise<ScheduleCandidates | null> => ({
      candidates: [feature('pan-41'), strikeCandidate('pan-42')],
      dropped: [],
    }));
    await scheduleReadyAutoMerges(deps);
    expect(insert.mock.calls.map(([input]) => [input.issueId, input.kind])).toEqual([['PAN-42', 'strike'], ['PAN-41', 'feature']]);
  });

  it('skips a strike held for UAT with the door reason (R4: it waits for the operator)', async () => {
    const { deps, insert } = world({ globalRequireUat: true, trainOn: true, getFacts: async () => strikeFacts() });
    deps.listCandidates = vi.fn(async (): Promise<ScheduleCandidates | null> => ({ candidates: [strikeCandidate('pan-42')], dropped: [] }));
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'overdeck', issueId: 'PAN-42', scheduled: false, reason: 'UAT is still required before merge' }]);
    expect(insert).not.toHaveBeenCalled();
  });

  it('never asks the stale-approval re-review for a strike', async () => {
    const { deps, insert } = world({ labels: ['auto-merge'], getFacts: async () => strikeFacts() });
    deps.listCandidates = vi.fn(async (): Promise<ScheduleCandidates | null> => ({ candidates: [strikeCandidate('pan-42')], dropped: [] }));
    deps.mergeGate = vi.fn(async () => ({ ready: false, reason: 'PR is not approved at PR HEAD abc123', facts: { url: PR_URL, headSha: 'abc123' } }));
    await scheduleReadyAutoMerges(deps);
    expect(deps.rereview).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('polyrepo merge sets (PAN-6070)', () => {
  const MYN: { key: string; config: ProjectConfig } = {
    key: 'mind-your-now',
    config: { name: 'Mind Your Now', path: '/repos/myn', workspace: { type: 'polyrepo' }, auto_merge_polyrepo: true } as ProjectConfig,
  };
  const FE = { repoKey: 'fe', repoPath: '/repos/myn/fe', forge: 'gitlab' as const, branchPrefix: 'feature/' };
  const PLUGINS = { repoKey: 'plugins', repoPath: '/repos/myn/plugins', forge: 'github' as const, branchPrefix: 'feature/' };
  const GREEN = [{ status: 'COMPLETED', conclusion: 'SUCCESS' }];
  const mr = (overrides: Record<string, unknown> = {}) => ({ iid: 7, state: 'opened', source_branch: 'feature/min-1', sha: 'f'.repeat(40), ...overrides });
  const pr = (overrides: Partial<GhPrRow> = {}): GhPrRow => ({
    number: 3, state: 'OPEN', headRefName: 'feature/min-1', headRefOid: 'c'.repeat(40), url: 'https://github.com/org/plugins/pull/3',
    isDraft: false, mergeable: 'MERGEABLE', statusCheckRollup: GREEN, ...overrides,
  } as GhPrRow);

  function listing(options: { mrs?: ReturnType<typeof mr>[] | null; prs?: GhPrRow[] | null; repos?: Array<{ repoKey: string; repoPath: string; forge: 'github' | 'gitlab'; branchPrefix: string; ciNone?: boolean }> } = {}) {
    return (projectPath: string) => listMergeSetCandidates(projectPath, {
      repos: () => options.repos ?? [FE, PLUGINS],
      readMergeRequests: async () => (options.mrs === undefined ? [mr()] : options.mrs),
      readOpenPullRequests: async () => (options.prs === undefined ? [pr()] : options.prs),
    });
  }

  function polyDeps(overrides: Record<string, unknown> = {}) {
    const schedule = vi.fn(async () => ({ status: 200, body: {} }));
    return {
      schedule,
      deps: {
        listProjects: () => [MYN],
        forgeOf: (): 'github' | 'gitlab' => 'gitlab',
        listCandidates: vi.fn(async () => only()),
        listMergeSetCandidates: listing(),
        policyRefusal: () => null,
        deftHold: async () => null,
        latestAutoMerge: () => null,
        mergeGate: vi.fn(async () => ({ ready: true, facts: { url: 'https://gitlab.com/org/fe/-/merge_requests/7', headSha: '1'.repeat(40) } })),
        schedule,
        rereview: vi.fn(async (): Promise<string | null> => null),
        log: vi.fn(),
        env: {},
        ...overrides,
      },
    };
  }

  it('skips a polyrepo project that has not opted in, with one log line (PAN-6070 review)', async () => {
    const listMergeSetCandidates = vi.fn();
    const notOptedIn = { key: 'myn-off', config: { ...MYN.config, auto_merge_polyrepo: undefined } as ProjectConfig };
    const { deps, schedule } = polyDeps({ listProjects: () => [notOptedIn], listMergeSetCandidates });
    expect(await scheduleReadyAutoMerges(deps)).toEqual([]);
    await scheduleReadyAutoMerges(deps);
    expect(listMergeSetCandidates).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith('[auto-merge-scheduler] myn-off is a polyrepo project without auto_merge_polyrepo: true; its merge sets are not auto-scheduled');
  });

  it('schedules a polyrepo issue once when every member listing holds its open PR/MR and the gate is ready', async () => {
    const { deps, schedule } = polyDeps();
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'mind-your-now', issueId: 'MIN-1', scheduled: true }]);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(deps.listCandidates).not.toHaveBeenCalled();
  });

  it('skips the whole project when one member listing cannot be read', async () => {
    const { deps, schedule } = polyDeps({ listMergeSetCandidates: listing({ prs: null }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([{ projectKey: 'mind-your-now', issueId: 'mind-your-now', scope: 'project', scheduled: false, reason: PR_LISTING_UNAVAILABLE_REASON }]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('drops an issue whose member PR is a draft, naming that member', async () => {
    const { deps, schedule } = polyDeps({ listMergeSetCandidates: listing({ prs: [pr({ isDraft: true })] }) });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([expect.objectContaining({ issueId: 'MIN-1', scheduled: false, reason: `plugins: PR is a draft at cccccccc` })]);
    expect(schedule).not.toHaveBeenCalled();
    expect(deps.mergeGate).not.toHaveBeenCalled();
  });

  it('drops on a GitLab member conflict and on failing GitHub checks', async () => {
    const conflicted = await listing({ mrs: [mr({ has_conflicts: true })] })('/repos/myn');
    expect(conflicted?.dropped).toEqual([expect.objectContaining({ issueId: 'MIN-1', reason: 'fe: MR conflicts with its target in the MR listing at ffffffff' })]);
    const red = await listing({ prs: [pr({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] })] })('/repos/myn');
    expect(red?.dropped).toEqual([expect.objectContaining({ issueId: 'MIN-1', reason: 'plugins: checks red in the PR listing at cccccccc' })]);
    expect(red?.candidates).toEqual([]);
  });

  it('keeps a ci: none GitHub member with no checks as a candidate', async () => {
    const result = await listing({ repos: [FE, { ...PLUGINS, ciNone: true }], prs: [pr({ statusCheckRollup: [] })] })('/repos/myn');
    expect(result).toEqual({ candidates: [feature('min-1')], dropped: [] });
  });

  it('leaves a half-landed set whose merge failed alone until a new review (PAN-6070 review)', async () => {
    const anchor = 'fe@' + 'f'.repeat(40) + ' plugins@' + 'c'.repeat(40);
    const feUrl = 'https://gitlab.com/org/fe/-/merge_requests/7';
    const member = (repoKey: string, forge: 'github' | 'gitlab', mergeOrder: number, artifactUrl: string, repoMerge: 'merged' | 'pending') => ({
      repoKey, repoPath: `/repos/myn/${repoKey}`, forge, sourceBranch: 'feature/min-1', targetBranch: 'main', artifactUrl,
      repoReview: 'passed' as const, repoTests: 'passed' as const, rebaseStatus: 'passed' as const, repoVerification: 'passed' as const,
      repoMerge, mergeOrder, required: true,
    });
    const fe = member('fe', 'gitlab', 0, feUrl, 'merged');
    const plugins = member('plugins', 'github', 1, 'https://github.com/org/plugins/pull/3', 'pending');
    const set = { issueId: 'MIN-1', projectKey: 'mind-your-now', projectPath: '/repos/myn', workspaceType: 'polyrepo' as const, status: 'failed' as const, createdAt: '', updatedAt: '', repos: [fe, plugins] };
    // fe landed; plugins is ready again, at its reviewed head.
    const mergeGate = vi.fn((issueId: string) => evaluateMergeSetGate(issueId, {
      optedIn: () => true,
      reviewed: async () => ({ heads: { fe: 'f'.repeat(40), plugins: 'c'.repeat(40) }, runId: 'r', anchor }),
      members: async () => ({ mergeSet: set, alreadyLanded: new Set(['fe']), activeRepos: [plugins], blockers: [] }),
      workspacePath: async () => '/repos/myn/workspaces/feature-min-1',
      memberFacts: async () => ({ ...facts(), url: plugins.artifactUrl, headSha: 'c'.repeat(40), headBranch: 'feature/min-1', approvedAtHead: false }),
      memberCiNone: () => new Set<string>(),
      mergeStart: async () => ({ head: 'c'.repeat(40), reviewedHead: 'c'.repeat(40), workspace: 'c'.repeat(40) }),
      guards: async () => ({ ok: true }),
      ciTestsRequired: () => false,
    }));
    const failed = { ...row('failed', { headSha: mergeSetHead(anchor), prUrl: feUrl }), issueId: 'MIN-1' };
    const { deps, schedule } = polyDeps({ mergeGate, latestAutoMerge: () => failed });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([expect.objectContaining({ issueId: 'MIN-1', scheduled: false, reason: 'auto-merge failed for this PR head' })]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('never asks the stale-approval re-review for a polyrepo candidate the gate refuses', async () => {
    const { deps, schedule } = polyDeps({
      mergeGate: vi.fn(async () => ({ ready: false, reason: 'fe: PR is not approved', facts: { url: null, headSha: null } })),
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([expect.objectContaining({ issueId: 'MIN-1', scheduled: false, reason: 'fe: PR is not approved' })]);
    expect(deps.rereview).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});

it('a project that rests is not listed, and an awake one is (PAN-7684)', async () => {
  setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
  try {
    const listCandidates = vi.fn(async () => ({ candidates: [], dropped: [] }) as unknown as ScheduleCandidates);
    await scheduleReadyAutoMerges({
      listProjects: () => [{ key: 'resting', config: { name: 'Resting', path: '/repos/resting' } }, OVERDECK],
      forgeOf: () => 'github', policyRefusal: () => null, latestAutoMerge: () => null, listCandidates, log: vi.fn(), env: {},
    });
    expect(listCandidates.mock.calls).toEqual([[OVERDECK.config.path]]);
  } finally {
    setResting(NOTHING_RESTS, 0);
  }
});
