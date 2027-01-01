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

// The mark of a partial listing is private to `pr-listing.ts`: injected rows get it here.
const partial = vi.hoisted(() => new WeakSet<object>());
vi.mock('../../../../src/lib/overdeck/pr-listing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/pr-listing.js')>()),
  isPartialListing: (rows: object) => partial.has(rows),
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
const readMemberPullRequests = async (repoPath: string) => (listings[repoPath] === undefined ? [] : listings[repoPath]) as never;
/** A listing whose older finished PRs are not read yet. */
function partialRows(...rows: Row[]): Row[] {
  partial.add(rows);
  return rows;
}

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

  it('names both open member pull requests, and only while both are open (PAN-8036)', async () => {
    listings = { '/repos/service': [open(7, SERVICE_PR)], '/repos/deploy': [open(9, DEPLOY_PR)] };
    for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
      expect(derived.pr).toMatchObject({ number: 7, openPrUrls: [SERVICE_PR, DEPLOY_PR] });
    }
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': [open(9, DEPLOY_PR)] };
    for (const derived of [await getDerivedIssueState('SVC-42', offline), await batch()]) {
      expect(derived.pr).not.toHaveProperty('openPrUrls');
    }
  });

  it('asks the approval of the shown pull request only, as before it named the others (PAN-8036)', async () => {
    const asked: unknown[][] = [];
    const approvalAtHead = (...args: unknown[]) => { asked.push(args); return args[1] === 'o7'; };
    listings = { '/repos/service': [open(7, SERVICE_PR)], '/repos/deploy': [open(9, DEPLOY_PR)] };
    const derived = await getDerivedIssueState('SVC-42', { ...offline, approvalAtHead });
    expect(derived.pr?.approvedAtHead).toBe(true);
    expect(asked.length).toBeGreaterThan(0);
    for (const args of asked) expect(args.slice(0, 3)).toEqual(['SVC-42', 'o7']);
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
      expect(derived.pr).toMatchObject({ number: 7, mergeable: null });
      expect(derived.pr?.merged).toBeUndefined();
      // Only a partial listing makes a landed PR unshowable: a failed read may stay unknown for good.
      expect(derived.prUnknown).toBeUndefined();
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

describe('a member listing whose older finished PRs are not read yet (PAN-7434)', () => {
  const both = async () => [await getDerivedIssueState('SVC-42', offline), await batch()];

  it("is not known while a member's pull request is missing from a partial listing", async () => {
    listings = { '/repos/service': partialRows(), '/repos/deploy': [] };

    for (const derived of await both()) {
      expect(derived.prUnknown).toBe(true);
      expect(derived.pr).toBeUndefined();
    }
  });

  it("does not show a landed member as an open pull request while another member's is not known", async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': partialRows() };

    for (const derived of await both()) {
      expect(derived).toMatchObject({ prUnknown: true, landedCount: 1, requiredCount: 2 });
      expect(derived.pr).toBeUndefined();
    }
  });

  it('keeps a landed member of the merge set while its listing is partial', async () => {
    listings = { '/repos/service': [merged(7, SERVICE_PR)], '/repos/deploy': partialRows() };
    host.mergeSet = { repos: [{ repoKey: 'deploy', repoMerge: 'merged' }] };

    for (const derived of await both()) {
      expect(derived).toMatchObject({ state: 'merged', landedCount: 2, requiredCount: 2 });
    }
  });

  it("shows the open pull request of one member while another member's is not known", async () => {
    listings = { '/repos/service': [open(7, SERVICE_PR)], '/repos/deploy': partialRows() };

    for (const derived of await both()) {
      expect(derived.pr).toMatchObject({ number: 7, url: SERVICE_PR });
      expect(derived.prUnknown).toBeUndefined();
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

  it('names two open member PRs on a copy, without heads for the approval rule', () => {
    const first = pr(1, false);
    const { primaryPr } = aggregateMemberPrs([{ key: 'a', pr: first }, { key: 'b', pr: pr(2, true) }, { key: 'c', pr: pr(3, false) }]);
    expect(primaryPr).toEqual({ ...first, openPrUrls: ['u1', 'u3'] });
    expect(primaryPr).not.toHaveProperty('openHeads');
    expect(first).not.toHaveProperty('openPrUrls');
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
