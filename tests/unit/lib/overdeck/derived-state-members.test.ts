/**
 * PAN-6944 derived-state-members: an issue that spans registered projects
 * derives `merged` only when every member PR landed, exposes how many landed,
 * shows the remaining PR, and never claims completion on unknown evidence.
 *
 * Real: both derived loaders (single and batch), the member aggregate and the
 * merge door's eligibility check. Stubbed: the host membership record, the
 * stored merge set and each member repo's forge listing (injected readers).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  spanning: true,
  membersError: null as Error | null,
  mergeSet: null as null | { repos: Array<{ repoKey: string; repoMerge: string }> },
}));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: (issueId: string) => {
    if (host.membersError) throw host.membersError;
    return host.spanning && issueId.toUpperCase() === 'SVC-42';
  },
  resolveIssueMembers: () => [
    { key: 'service', checkout: '/repos/service', isHome: true, config: {}, entry: { key: 'service', repository: 'github:acme/service', defaultBranch: 'development', targetBranch: 'development', state: 'ready', baseSha: 'a' } },
    { key: 'deploy', checkout: '/repos/deploy', isHome: false, config: {}, entry: { key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: 'b' } },
  ],
}));

vi.mock('../../../../src/lib/merge-set.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/merge-set.js')>()),
  getMergeSet: () => host.mergeSet,
}));

const { getDerivedIssueState, loadIssueStatesForProject } = await import('../../../../src/lib/overdeck/derived-issue-state.js');
const { aggregateMemberPrs } = await import('../../../../src/lib/overdeck/derived-member-state.js');
const { normalMergeEligibility } = await import('../../../../src/dashboard/server/routes/workspaces/merge-strike.js');

type Row = Record<string, unknown>;

const SERVICE_PR = 'https://github.com/acme/service/pull/7';
const DEPLOY_PR = 'https://github.com/acme/deploy/pull/9';
const BRANCH = 'feature/svc-42';

function merged(number: number, url: string): Row {
  return { number, url, headRefName: BRANCH, state: 'MERGED', mergedAt: '2026-12-20T10:00:00Z', headRefOid: `m${number}` };
}
function open(number: number, url: string): Row {
  return { number, url, headRefName: BRANCH, state: 'OPEN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: [], headRefOid: `o${number}` };
}

/** Each member repo's listing by checkout path; `null` is a failed read. */
let listings: Record<string, Row[] | null>;
const readMemberPullRequests = async (repoPath: string) => (listings[repoPath] ?? []) as never;

const offline = {
  panes: [],
  issue: { open: true, labels: [] },
  readBranch: async () => null,
  readWorkStart: () => null,
  readPrOutsidePipeline: async () => undefined,
  isDeftPipeline: async () => false,
  approvalAtHead: () => true,
  readMemberPullRequests,
  readMergeRequests: async () => null,
};

let projectPath: string;

async function batch(issueId = 'SVC-42', homeRows: Row[] = listings['/repos/service'] ?? []) {
  const states = await loadIssueStatesForProject(projectPath, [issueId], {
    ...offline,
    issues: { [issueId]: { open: true, labels: [] } },
    listPullRequests: async () => homeRows as never,
  });
  return states.get(issueId)!;
}

beforeEach(() => {
  host.spanning = true;
  host.membersError = null;
  host.mergeSet = null;
  listings = {};
  projectPath = mkdtempSync(join(tmpdir(), 'derived-members-'));
});

afterEach(() => {
  rmSync(projectPath, { recursive: true, force: true });
});

describe('derived state of an issue spanning registered projects (PAN-6944)', () => {
  it('one merge leaves issue open', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [open(9, DEPLOY_PR)] };

    for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
      expect(derived.state).not.toBe('merged');
      expect(derived).toMatchObject({ landedCount: 1, requiredCount: 2 });
      // The remaining PR is the issue's link, and nothing reads the issue as shipped.
      expect(derived.pr).toMatchObject({ number: 9, url: DEPLOY_PR });
      expect(derived.pr?.merged).toBeUndefined();
    }
  });

  it('accepts a merge request for SVC-42 instead of refusing it as Already merged', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [open(9, DEPLOY_PR)] };
    const derived = await getDerivedIssueState('SVC-42', offline);

    // The door's eligibility check (merge-strike) and runMerge's own refusal both read the derived state.
    expect(normalMergeEligibility(derived)).toBeNull();
    expect(derived.state === 'merged').toBe(false);
  });

  it('derives merged with landedCount 2 and requiredCount 2 when both member PRs landed', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [merged(9, DEPLOY_PR)] };

    for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
      expect(derived).toMatchObject({ state: 'merged', landedCount: 2, requiredCount: 2 });
      expect(derived.pr).toMatchObject({ number: 9, merged: true });
    }
    expect(normalMergeEligibility(await batch())).toMatchObject({ error: 'Already merged' });
  });

  it('never claims merged when a member listing cannot be read', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': null };

    for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
      expect(derived.state).not.toBe('merged');
      expect(derived).toMatchObject({ landedCount: 1, requiredCount: 2 });
      expect(derived.pr?.merged).toBeUndefined();
    }
  });

  it('never derives ready from a landed PR shown while a member has no PR or an unread listing', async () => {
    for (const deploy of [[], null]) {
      listings = { '/repos/service': [{ ...merged(7, SERVICE_PR), mergeable: 'MERGEABLE', reviewDecision: 'APPROVED' }], '/repos/deploy': deploy };
      for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
        expect(derived.state).not.toBe('ready');
        expect(derived.state).not.toBe('merged');
        expect(derived.pr).toMatchObject({ number: 7, mergeable: null });
      }
    }
  });

  it("counts a member whose listing holds no PR as landed only on the merge set's merged record", async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [] };
    expect(await batch()).toMatchObject({ landedCount: 1, requiredCount: 2 });

    host.mergeSet = { repos: [{ repoKey: 'service', repoMerge: 'merged' }, { repoKey: 'deploy', repoMerge: 'merged' }] };
    expect(await batch()).toMatchObject({ state: 'merged', landedCount: 2, requiredCount: 2 });

    // An open PR on the forge wins over the set's record.
    listings['/repos/deploy'] = [open(9, DEPLOY_PR)];
    expect(await batch()).toMatchObject({ landedCount: 1, requiredCount: 2 });
  });

  it('derives an unreadable membership record as not merged without failing the batch', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [merged(9, DEPLOY_PR)] };
    host.membersError = new Error('Membership of SVC-42 is incomplete or inconsistent');

    const derived = await batch();
    expect(derived.state).not.toBe('merged');
    expect(derived.landedCount).toBeUndefined();
    expect(derived.pr).toBeUndefined();
  });

  it('leaves an ordinary issue on its own PR with no member counts', async () => {
    host.spanning = false;
    const home = [merged(7, SERVICE_PR)];

    const single = await getDerivedIssueState('SVC-42', { ...offline, readPr: async () => ({ url: SERVICE_PR, number: 7, reviewState: 'approved', checks: 'green', mergeable: null, merged: true }) });
    for (const derived of [single, await batch('SVC-42', home)]) {
      expect(derived).toMatchObject({ state: 'merged', pr: { number: 7, merged: true } });
      expect(derived.landedCount).toBeUndefined();
      expect(derived.requiredCount).toBeUndefined();
    }
  });
});

describe('aggregateMemberPrs', () => {
  const pr = (number: number, isMerged: boolean) => ({ url: `u${number}`, number, reviewState: 'approved' as const, checks: 'green' as const, mergeable: true, merged: isMerged });

  it('shows the first unmerged member PR in record order, else the last', () => {
    expect(aggregateMemberPrs([
      { key: 'a', pr: pr(1, false) }, { key: 'b', pr: pr(2, false) },
    ]).primaryPr?.number).toBe(1);
    expect(aggregateMemberPrs([
      { key: 'a', pr: pr(1, true) }, { key: 'b', pr: pr(2, true) },
    ])).toMatchObject({ prMerged: true, landedCount: 2, requiredCount: 2, primaryPr: { number: 2, merged: true } });
  });

  it('marks the shown PR unmerged while a member has no PR yet', () => {
    expect(aggregateMemberPrs([
      { key: 'a', pr: pr(1, true) }, { key: 'b', pr: null },
    ])).toMatchObject({ prMerged: false, landedCount: 1, requiredCount: 2, primaryPr: { number: 1, merged: false, mergeable: null } });
  });

  it('is never merged with no members', () => {
    expect(aggregateMemberPrs([])).toMatchObject({ prMerged: false, landedCount: 0, requiredCount: 0, primaryPr: null });
  });
});
