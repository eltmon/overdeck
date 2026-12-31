import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { latestAutoMergeAllowsSchedule } from '../../../../lib/cloister/auto-merge-rearm.js';
import { emptyPrFacts, readGitLabMrFacts, type GitLabMrView, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { MergeSet, MergeSetRepoState } from '../../../../lib/merge-set.js';
import {
  automaticMergeEligibility,
  automaticMergeGate,
  evaluateMergeSetGate,
  mergeSetDoorGate,
  mergeSetHead,
  mergeSetPrOf,
  type MergeSetGateDeps,
  type MergeSetGateResult,
} from '../merge-set-gate.js';

const ISSUE = 'MIN-1200';
const ANCHOR = 'api@' + 'a'.repeat(40) + ' fe@' + 'b'.repeat(40);
const FE_URL = 'https://gitlab.com/org/fe/-/merge_requests/7';
const API_URL = 'https://github.com/org/api/pull/3';

function repo(repoKey: string, patch: Partial<MergeSetRepoState> = {}): MergeSetRepoState {
  return {
    repoKey,
    repoPath: `/project/${repoKey}`,
    forge: 'github',
    sourceBranch: 'feature/min-1200',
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
    issueId: ISSUE,
    projectKey: 'mind-your-now',
    projectPath: '/project',
    workspaceType: 'polyrepo',
    status: 'ready',
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T00:00:00Z',
    repos,
  };
}

const FE = repo('fe', { forge: 'gitlab', mergeOrder: 1, artifactUrl: FE_URL });
const API = repo('api', { forge: 'github', mergeOrder: 2, artifactUrl: API_URL });
const HEADS: Record<string, string> = { fe: 'f'.repeat(40), api: 'c'.repeat(40) };

function readyFacts(member: MergeSetRepoState, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts(ISSUE),
    forge: member.forge,
    exists: true,
    open: true,
    url: member.artifactUrl ?? null,
    headSha: HEADS[member.repoKey] ?? null,
    headBranch: 'feature/min-1200',
    approved: true,
    mergeable: true,
    checks: 'green',
    ...overrides,
  };
}

function deps(overrides: Partial<MergeSetGateDeps> = {}): MergeSetGateDeps & { memberFacts: ReturnType<typeof vi.fn>; members: ReturnType<typeof vi.fn> } {
  const set = mergeSet([API, FE]);
  return {
    optedIn: () => true,
    reviewed: async () => ({ heads: HEADS, runId: 'review-x', anchor: ANCHOR }),
    members: vi.fn(async () => ({ mergeSet: set, alreadyLanded: new Set<string>(), activeRepos: [FE, API], blockers: [] })),
    workspacePath: async () => '/project/workspaces/feature-min-1200',
    memberFacts: vi.fn(async (_issueId: string, member: MergeSetRepoState) => readyFacts(member)),
    memberCiNone: () => new Set<string>(),
    mergeStart: async (_dir, member) => ({ head: HEADS[member.repoKey]!, reviewedHead: HEADS[member.repoKey]!, workspace: HEADS[member.repoKey]! }),
    guards: async () => ({ ok: true }),
    ciTestsRequired: () => false,
    ...overrides,
  } as MergeSetGateDeps & { memberFacts: ReturnType<typeof vi.fn>; members: ReturnType<typeof vi.fn> };
}

describe('evaluateMergeSetGate (PAN-6070)', () => {
  it('is ready for a GitHub + GitLab set with every read ready, pinned to the merge-set head', async () => {
    const result = await evaluateMergeSetGate(ISSUE, deps());
    expect(result.ready).toBe(true);
    expect(result.facts).toEqual({ url: FE_URL, headSha: mergeSetHead(ANCHOR), headBranch: 'feature/min-1200', forge: 'gitlab' });
    expect(result.members.map(m => [m.repoKey, m.ready])).toEqual([['fe', true], ['api', true]]);
  });

  it('holds the whole set when one member has red checks, naming the member', async () => {
    const d = deps({ memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'api' ? { checks: 'red' } : {})) });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/^api: CI checks failing/);
  });

  it('holds on an unapproved GitLab member', async () => {
    const d = deps({ memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'fe' ? { approved: false } : {})) });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result).toEqual(expect.objectContaining({ ready: false, reason: 'fe: PR is not approved' }));
  });

  it('propagates a polyrepoMergeStart refusal with the member key', async () => {
    const d = deps({
      mergeStart: async (_dir, m) => (m.repoKey === 'api'
        ? { refusal: "Cannot merge: api's pushed branch is at cccc, not its reviewed head dddd." }
        : { head: HEADS[m.repoKey]!, reviewedHead: HEADS[m.repoKey]!, workspace: HEADS[m.repoKey]! }),
    });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(false);
    expect(result.reason).toBe("api: Cannot merge: api's pushed branch is at cccc, not its reviewed head dddd.");
  });

  it('holds when the forge head is not the pushed branch', async () => {
    const d = deps({ memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'fe' ? { headSha: 'e'.repeat(40) } : {})) });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/^fe: the PR\/MR head eeeeeeee is not the pushed branch ffffffff/);
  });

  it('holds when the workspace is ahead of the pushed branch (unpushed commits)', async () => {
    const d = deps({
      mergeStart: async (_dir, m) => (m.repoKey === 'fe'
        ? { head: '9'.repeat(40), reviewedHead: HEADS.fe!, workspace: '9'.repeat(40), unpushed: true }
        : { head: HEADS[m.repoKey]!, reviewedHead: HEADS[m.repoKey]!, workspace: HEADS[m.repoKey]! }),
    });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/^fe: the workspace HEAD 99999999 holds commits the pushed branch \(PR\/MR head ffffffff\) lacks/);
  });

  it('is ready when a workspace is ahead by notes only (PAN-8279)', async () => {
    const d = deps({
      mergeStart: async (_dir, m) => ({ head: HEADS[m.repoKey]!, reviewedHead: HEADS[m.repoKey]!, ...(m.repoKey === 'fe' ? { workspace: '9'.repeat(40), notes: true as const } : { workspace: HEADS[m.repoKey]! }) }),
    });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(true);
  });

  it('refuses a project that has not opted in, before any read (PAN-6070 review)', async () => {
    const reviewed = vi.fn();
    const d = deps({ optedIn: () => false, reviewed });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result).toEqual(expect.objectContaining({
      ready: false,
      reason: `${ISSUE}'s project has not opted in to automatic merges of changes that span several repos: set auto_merge_polyrepo: true in its projects.yaml entry`,
    }));
    expect(reviewed).not.toHaveBeenCalled();
    expect(d.members).not.toHaveBeenCalled();
  });

  it('returns the reviewed-heads refusal before any preflight or member read', async () => {
    const d = deps({ reviewed: async () => ({ refusal: 'no review approval is recorded for MIN-1200' }) });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result).toEqual(expect.objectContaining({ ready: false, reason: 'no review approval is recorded for MIN-1200' }));
    expect(d.members).not.toHaveBeenCalled();
    expect(d.memberFacts).not.toHaveBeenCalled();
  });

  it('passes a ci: none member whose checks are none', async () => {
    const d = deps({
      memberCiNone: () => new Set(['fe']),
      memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'fe' ? { checks: 'none' } : {})),
    });
    await expect(evaluateMergeSetGate(ISSUE, d)).resolves.toEqual(expect.objectContaining({ ready: true }));
  });

  it('D9: never waives forge approval for a door-advanced head polyrepoMergeStart accepts', async () => {
    const advanced = '7'.repeat(40);
    const d = deps({
      memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'api' ? { headSha: advanced, approved: false } : {})),
      mergeStart: async (_dir, m) => (m.repoKey === 'api'
        ? { head: advanced, reviewedHead: HEADS.api!, workspace: advanced }
        : { head: HEADS[m.repoKey]!, reviewedHead: HEADS[m.repoKey]!, workspace: HEADS[m.repoKey]! }),
    });
    const result = await evaluateMergeSetGate(ISSUE, d);
    expect(result.ready).toBe(false);
    expect(result.reason).toContain('api: PR is not approved');
  });

  it('holds on preflight blockers, a missing merge set, no active members, and an unknown reviewed repo', async () => {
    const set = mergeSet([API, FE]);
    const blocked = await evaluateMergeSetGate(ISSUE, deps({ members: async () => ({ mergeSet: set, alreadyLanded: new Set(), activeRepos: [FE], blockers: ['api has no review artifact'] }) }));
    expect(blocked.reason).toBe('api has no review artifact');
    const missing = await evaluateMergeSetGate(ISSUE, deps({ members: async () => ({ missing: `No merge set found for ${ISSUE}` }) }));
    expect(missing.reason).toBe(`No merge set found for ${ISSUE}`);
    const landed = await evaluateMergeSetGate(ISSUE, deps({ members: async () => ({ mergeSet: set, alreadyLanded: new Set(['fe', 'api']), activeRepos: [], blockers: [] }) }));
    expect(landed.reason).toBe(`no member repo is left to merge for ${ISSUE}`);
    const unknown = await evaluateMergeSetGate(ISSUE, deps({ reviewed: async () => ({ heads: { ...HEADS, docs: 'd'.repeat(40) }, runId: 'r', anchor: ANCHOR }) }));
    expect(unknown.reason).toBe(`the review approved docs, which the merge set for ${ISSUE} does not include`);
  });

  it('holds when the workspace is missing or a repo guard refuses, and never throws', async () => {
    expect((await evaluateMergeSetGate(ISSUE, deps({ workspacePath: async () => null }))).reason).toBe(`the workspace for ${ISSUE} does not exist`);
    const guarded = await evaluateMergeSetGate(ISSUE, deps({ guards: async () => ({ ok: false, reason: 'sageox refused', deftDrift: ['x.md'] }) }));
    expect(guarded).toEqual(expect.objectContaining({ ready: false, reason: 'sageox refused', deftDrift: ['x.md'] }));
    const thrown = await evaluateMergeSetGate(ISSUE, deps({ members: async () => { throw new Error('db locked'); } }));
    expect(thrown).toEqual(expect.objectContaining({ ready: false, reason: 'db locked' }));
  });
});

describe('GitLab head pipelines on the automatic path (PAN-6070 review)', () => {
  // The fe member's facts come from the real GitLab facts reader; only `glab mr view` and the approvals read are stubbed.
  const feHead = HEADS.fe!;
  const view = (pipeline: GitLabMrView['head_pipeline']): GitLabMrView => ({
    iid: 7, state: 'opened', web_url: FE_URL, sha: feHead, source_branch: 'feature/min-1200',
    detailed_merge_status: 'mergeable', merge_status: 'can_be_merged', has_conflicts: false, head_pipeline: pipeline,
  });
  const gitLabMember = (pipeline: GitLabMrView['head_pipeline'], ciNone = new Set<string>()) => deps({
    memberCiNone: () => ciNone,
    memberFacts: vi.fn(async (issueId: string, member: MergeSetRepoState) => (member.repoKey === 'fe'
      ? readGitLabMrFacts(issueId, { iid: 7, web_url: FE_URL, source_branch: member.sourceBranch, state: 'opened' }, {
        viewGitLabMr: async () => view(pipeline),
        readGitLabApprovals: async () => ({ approved_by: [{ user: { username: 'reviewer' } }] }),
      })
      : readyFacts(member))),
  });

  it('is ready for a pipeline that passed on the head', async () => {
    await expect(evaluateMergeSetGate(ISSUE, gitLabMember({ status: 'success', sha: feHead, ref: 'feature/min-1200' })))
      .resolves.toEqual(expect.objectContaining({ ready: true }));
  });

  it.each(['manual', 'skipped'])('holds a %s head pipeline: its jobs did not run', async (status) => {
    const result = await evaluateMergeSetGate(ISSUE, gitLabMember({ status, sha: feHead, ref: 'feature/min-1200' }));
    expect(result.ready).toBe(false);
    expect(result.reason).toBe(`fe: the head pipeline is ${status}, so its jobs did not run; an automatic merge needs a pipeline that ran and passed`);
  });

  it('allows a manual or skipped pipeline on a ci: none member', async () => {
    await expect(evaluateMergeSetGate(ISSUE, gitLabMember({ status: 'skipped', sha: feHead, ref: 'feature/min-1200' }, new Set(['fe']))))
      .resolves.toEqual(expect.objectContaining({ ready: true }));
  });

  it('holds a canceled head pipeline as failing checks', async () => {
    const result = await evaluateMergeSetGate(ISSUE, gitLabMember({ status: 'canceled', sha: feHead, ref: 'feature/min-1200' }));
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/^fe: CI checks failing on PR HEAD /);
  });

  it('holds a pipeline that ran on an older commit than the head', async () => {
    const result = await evaluateMergeSetGate(ISSUE, gitLabMember({ status: 'success', sha: 'a'.repeat(40), ref: 'feature/min-1200' }));
    expect(result.ready).toBe(false);
    expect(result.reason).toBe(`fe: the MR's latest pipeline ran on aaaaaaaa, not its head ${feHead.slice(0, 8)}; an automatic merge needs a pipeline for the head`);
  });

  it('accepts a merged-results pipeline, whose SHA is the merge ref, not the head', async () => {
    await expect(evaluateMergeSetGate(ISSUE, gitLabMember({ status: 'success', sha: 'a'.repeat(40), ref: 'refs/merge-requests/7/merge' })))
      .resolves.toEqual(expect.objectContaining({ ready: true }));
  });
});

describe('member checks the one-PR gate also makes (CodeRabbit 4812282313, 4812282294)', () => {
  const failedUat = vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'api'
    ? { uatVerdict: { status: 'failed', sha: HEADS.api!, postedAt: null } }
    : {}));

  it('holds a member whose browser UAT failed at its head when UAT is required', async () => {
    const result = await evaluateMergeSetGate(ISSUE, deps({ memberFacts: failedUat, uatRequired: async () => true }));
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/^api: browser UAT failed on PR HEAD /);
  });

  it('holds it when the UAT policy cannot be read, and passes it when UAT is not required', async () => {
    const unreadable = await evaluateMergeSetGate(ISSUE, deps({ memberFacts: failedUat, uatRequired: async () => { throw new Error('labels unreadable'); } }));
    expect(unreadable.reason).toMatch(/^api: browser UAT failed on PR HEAD /);
    await expect(evaluateMergeSetGate(ISSUE, deps({ memberFacts: failedUat, uatRequired: async () => false })))
      .resolves.toEqual(expect.objectContaining({ ready: true }));
  });

  // api's source branch is gone and no merged MR was found, so the preflight skipped it as "no changes".
  const skippedApi = (reviewedHeadLanded: MergeSetGateDeps['reviewedHeadLanded']) => deps({
    reviewedHeadLanded,
    members: vi.fn(async () => ({
      mergeSet: mergeSet([{ ...API, repoMerge: 'skipped' }, FE]), alreadyLanded: new Set(['api']), activeRepos: [FE], blockers: [],
    })),
  });

  it('holds the set when a skipped member\'s reviewed head is not in its target', async () => {
    const result = await evaluateMergeSetGate(ISSUE, skippedApi(async () => false));
    expect(result.ready).toBe(false);
    expect(result.reason).toBe(`api: the review approved ${HEADS.api!.slice(0, 8)}, which main does not contain, but feature/min-1200 is gone from origin and no merged PR/MR was found, so the merge would leave that change out`);
  });

  it('holds it when that git check fails, and passes a skipped member whose reviewed head is already in its target', async () => {
    const failing = await evaluateMergeSetGate(ISSUE, skippedApi(async () => { throw new Error('fetch failed'); }));
    expect(failing.reason).toMatch(/^api: the review approved /);
    const landed = vi.fn(async () => true);
    await expect(evaluateMergeSetGate(ISSUE, skippedApi(landed))).resolves.toEqual(expect.objectContaining({ ready: true }));
    expect(landed).toHaveBeenCalledWith(expect.objectContaining({ repoKey: 'api' }), HEADS.api);
  });
});

describe('a half-landed merge set keeps its row identity (PAN-6070 review)', () => {
  // fe (mergeOrder 1) merged, then api (mergeOrder 2) failed: the executor marked the row failed.
  const landedFe = { ...FE, repoMerge: 'merged' as const };
  const failedRow = {
    id: 7, issueId: ISSUE, prUrl: FE_URL, projectKey: 'mind-your-now', forge: 'gitlab' as const, status: 'failed' as const,
    scheduledMergeAt: '2026-12-05T00:00:00Z', scheduledAt: '2026-12-05T00:00:00Z', headSha: mergeSetHead(ANCHOR),
  };
  const halfLanded = (anchor = ANCHOR) => deps({
    reviewed: async () => ({ heads: HEADS, runId: 'r', anchor }),
    members: vi.fn(async () => ({ mergeSet: mergeSet([API, landedFe]), alreadyLanded: new Set(['fe']), activeRepos: [API], blockers: [] })),
  });

  it('keeps the first member by mergeOrder as the identity after it lands, so the failed row is not re-armed', async () => {
    const gate = await evaluateMergeSetGate(ISSUE, halfLanded());
    expect(gate.ready).toBe(true);
    expect(gate.facts).toEqual(expect.objectContaining({ url: FE_URL, forge: 'gitlab', headSha: mergeSetHead(ANCHOR) }));
    expect(latestAutoMergeAllowsSchedule(failedRow, gate.facts)).toBe(false);
  });

  it('re-arms only once a new review approval changes the merge-set head', async () => {
    const gate = await evaluateMergeSetGate(ISSUE, halfLanded('api@' + 'c'.repeat(40) + ' fe@' + '9'.repeat(40)));
    expect(gate.facts.url).toBe(FE_URL);
    expect(latestAutoMergeAllowsSchedule(failedRow, gate.facts)).toBe(true);
  });
});

describe('automatic merge dispatchers (PAN-6070 FR-11)', () => {
  const single = { ready: true, facts: emptyPrFacts(ISSUE) };

  it('routes a single-repo issue to the single-PR gate with the original arguments', async () => {
    const singlePrGate = vi.fn(async () => single);
    const mergeSetGate = vi.fn();
    await automaticMergeGate('PAN-1', undefined, { isPolyrepo: () => false, singlePrGate, mergeSetGate });
    expect(singlePrGate).toHaveBeenCalledWith('PAN-1');
    await automaticMergeGate('PAN-1', { preferBranch: 'feature/pan-1' }, { isPolyrepo: () => false, singlePrGate, mergeSetGate });
    expect(singlePrGate).toHaveBeenLastCalledWith('PAN-1', {}, { preferBranch: 'feature/pan-1' });
    expect(mergeSetGate).not.toHaveBeenCalled();
  });

  it('routes a polyrepo strike to the single-PR gate and eligibility', async () => {
    const singlePrGate = vi.fn(async () => single);
    const eligibility = vi.fn(async () => ({ eligible: true as const }));
    const mergeSetGate = vi.fn();
    const options = { preferBranch: 'strike/min-1200' };
    await automaticMergeGate(ISSUE, options, { isPolyrepo: () => true, singlePrGate, mergeSetGate });
    await automaticMergeEligibility(ISSUE, options, { isPolyrepo: () => true, eligibility, mergeSetGate });
    expect(singlePrGate).toHaveBeenCalledWith(ISSUE, {}, options);
    expect(eligibility).toHaveBeenCalledWith(ISSUE, {}, options);
    expect(mergeSetGate).not.toHaveBeenCalled();
  });

  it('routes a single-repo issue to eligibility with the original arguments', async () => {
    const eligibility = vi.fn(async () => ({ eligible: true as const }));
    await automaticMergeEligibility('PAN-1', undefined, { isPolyrepo: () => false, eligibility });
    expect(eligibility).toHaveBeenCalledWith('PAN-1');
  });

  it('routes a polyrepo feature to the merge-set gate, and to eligibility with that gate as readiness', async () => {
    const gateResult: MergeSetGateResult = { ready: false, reason: 'fe: PR is a draft', facts: { url: null, headSha: null, headBranch: 'feature/min-1200', forge: null }, members: [] };
    const mergeSetGate = vi.fn(async () => gateResult);
    const singlePrGate = vi.fn();
    await expect(automaticMergeGate(ISSUE, undefined, { isPolyrepo: () => true, mergeSetGate, singlePrGate })).resolves.toBe(gateResult);
    expect(singlePrGate).not.toHaveBeenCalled();
    const eligibility = vi.fn(async (_id: string, d?: { readiness?: (id: string) => Promise<{ ready: boolean }> }) => {
      const readiness = await d!.readiness!(ISSUE);
      return readiness.ready ? { eligible: true as const } : { eligible: false as const, reason: 'not ready' };
    });
    await automaticMergeEligibility(ISSUE, undefined, { isPolyrepo: () => true, mergeSetGate, eligibility });
    expect(mergeSetGate).toHaveBeenCalledTimes(2);
  });
});

describe('mergeSetDoorGate (PAN-6070 FR-5)', () => {
  const head = mergeSetHead(ANCHOR);
  const ready = (headSha: string | null): MergeSetGateResult => ({ ready: true, facts: { url: FE_URL, headSha, headBranch: 'feature/min-1200', forge: 'gitlab' }, members: [] });

  it('refuses naming both heads when the merge-set head moved', async () => {
    const other = 'e'.repeat(40);
    const result = await mergeSetDoorGate(ISSUE, other, { mergeSetGate: async () => ready(head) });
    expect(result.refusal).toEqual({
      success: false,
      statusCode: 409,
      error: `Cannot merge automatically: the review approval changed since the auto-merge was scheduled (merge-set head ${head.slice(0, 8)}, scheduled ${other.slice(0, 8)})`,
    });
  });

  it('passes when the head matches and the gate is ready', async () => {
    await expect(mergeSetDoorGate(ISSUE, head, { mergeSetGate: async () => ready(head) }))
      .resolves.toEqual({ refusal: null, facts: ready(head).facts });
  });

  it('refuses with the gate reason when it is not ready, without doubling the prefix', async () => {
    const result = await mergeSetDoorGate(ISSUE, head, {
      mergeSetGate: async () => ({ ...ready(null), ready: false, reason: "api: Cannot merge: api's pushed branch moved" }),
    });
    expect(result.refusal?.error).toBe("Cannot merge: api: Cannot merge: api's pushed branch moved");
    const plain = await mergeSetDoorGate(ISSUE, head, { mergeSetGate: async () => ({ ...ready(null), ready: false, reason: 'Cannot merge: no review' }) });
    expect(plain.refusal?.error).toBe('Cannot merge: no review');
  });
});

describe('mergeSetHead and mergeSetPrOf (PAN-6070)', () => {
  it('mergeSetHead is 40 hex starting with the run-id digest of the anchor', () => {
    expect(mergeSetHead(ANCHOR)).toMatch(/^[0-9a-f]{40}$/);
    expect(mergeSetHead(ANCHOR).slice(0, 8)).toBe(createHash('sha1').update(ANCHOR).digest('hex').slice(0, 8));
  });

  it('mergeSetPrOf reads the stable artifact (first by mergeOrder, landed or not) and the merge-set head', async () => {
    const set = mergeSet([API, repo('docs', { mergeOrder: 0, artifactUrl: 'https://x/docs/1', repoMerge: 'merged' }), FE]);
    await expect(mergeSetPrOf(ISSUE, { mergeSet: () => set, reviewed: async () => ({ heads: HEADS, runId: 'r', anchor: ANCHOR }) }))
      .resolves.toEqual({ url: 'https://x/docs/1', headSha: mergeSetHead(ANCHOR) });
    await expect(mergeSetPrOf(ISSUE, { mergeSet: () => set, reviewed: async () => ({ refusal: 'none' }) }))
      .resolves.toEqual({ url: 'https://x/docs/1', headSha: null });
    await expect(mergeSetPrOf(ISSUE, { mergeSet: () => null })).resolves.toBeNull();
  });
});

describe('acceptance evidence on the merge-set gate (PAN-6514)', () => {
  const A40 = 'a'.repeat(40);
  const B40 = 'b'.repeat(40);
  const reviewedAt = { api: A40, fe: B40 };
  const sameHeadsDeps = (acceptanceEvidence: MergeSetGateDeps['acceptanceEvidence']) => deps({
    reviewed: async () => ({ heads: reviewedAt, runId: 'review-x', anchor: ANCHOR }),
    memberFacts: vi.fn(async (_issueId: string, member: MergeSetRepoState) =>
      readyFacts(member, { headSha: reviewedAt[member.repoKey as 'api' | 'fe'] })),
    mergeStart: async (_dir, member) => {
      const sha = reviewedAt[member.repoKey as 'api' | 'fe'];
      return { head: sha, reviewedHead: sha, workspace: sha };
    },
    acceptanceEvidence,
  });

  it('an enforce refusal holds the set with the refusal reason and the member verdicts', async () => {
    const reason = `acceptance evidence is unsatisfied at api@${A40.slice(0, 12)}, fe@${B40.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)`;
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'enforce' as const, ok: false, reason }));
    const result = await evaluateMergeSetGate(ISSUE, sameHeadsDeps(acceptanceEvidence));
    expect(result.ready).toBe(false);
    expect(result.reason).toBe(reason);
    expect(result.members.map(m => [m.repoKey, m.ready])).toEqual([['fe', true], ['api', true]]);
    expect(acceptanceEvidence).toHaveBeenCalledWith(ISSUE, [{ repoKey: 'api', sha: A40 }, { repoKey: 'fe', sha: B40 }]);
  });

  it('an observe decision leaves the set ready', async () => {
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'observe' as const, ok: true, reason: 'acceptance evidence is unsatisfied at …' }));
    const result = await evaluateMergeSetGate(ISSUE, sameHeadsDeps(acceptanceEvidence));
    expect(result.ready).toBe(true);
    expect(acceptanceEvidence).toHaveBeenCalledTimes(1);
  });

  it('a member that is not ready never asks for evidence', async () => {
    const acceptanceEvidence = vi.fn(async () => ({ mode: 'enforce' as const, ok: false, reason: 'x' }));
    const d = deps({
      memberFacts: vi.fn(async (_id: string, m: MergeSetRepoState) => readyFacts(m, m.repoKey === 'api' ? { checks: 'red' } : {})),
      acceptanceEvidence,
    });
    expect((await evaluateMergeSetGate(ISSUE, d)).ready).toBe(false);
    expect(acceptanceEvidence).not.toHaveBeenCalled();
  });
});
