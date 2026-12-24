/**
 * PAN-6979 W3: the workspace-registry list row fields the Workspaces section
 * reads — the member counts and PR facts on the pipeline badge, and an issue
 * row's member project keys.
 *
 * PAN-7130: trackerUnknown/agentLive on the badge, and the issue row title
 * (own, cached, then stored-merged-PR) fallback chain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  readStoredMergedPrs: vi.fn(async (_projectPath: string, _issueIds: readonly string[]) => new Map<string, { pr: unknown; title: string | null }>()),
  resolveProjectFromIssueSync: vi.fn((issueId: string) => ({ projectPath: `/repo/${issueId.split('-')[0]!.toLowerCase()}`, projectKey: issueId.split('-')[0]!.toLowerCase(), projectName: 'demo' })),
}));
vi.mock('../../../../lib/overdeck/stored-merged-prs.js', () => ({ readStoredMergedPrs: mocks.readStoredMergedPrs }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return { ...actual, resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync };
});

import type { IssueMembers } from '../../../../lib/workspace-manager/issue-members.js';
import type { WorkspaceRow } from '../../../../lib/workspaces/types.js';
import { registerCachedIssueTitleResolver } from '../../services/cached-issue-title.js';
import { badgeFrom, issueMembership, issueRowStoredTitles, issueRowTitle } from '../workspace-registry.js';

function issueRow(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: 'ws-1', projectId: 'demo', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1',
    path: '/repo/demo/workspaces/feature-pan-1', branchName: 'feature/pan-1', parentBranch: null,
    parentBranchGuessed: false, isGitRepository: true, issueId: 'PAN-1', layoutConfig: null,
    runCommand: null, isFavorite: false, isArchived: false, title: null,
    createdAt: 0, lastAccessedAt: 0, ...overrides,
  };
}

describe('workspace-registry ticket fields (PAN-6979)', () => {
  it('carries landed and required counts and the primary PR facts on the badge', () => {
    const derived = {
      issueId: 'ACME-1482',
      state: 'in-review',
      landedCount: 1,
      requiredCount: 3,
      pr: { url: 'https://github.com/acme/api/pull/412', number: 412, reviewState: 'review-requested', checks: 'red', mergeable: false },
    } as DerivedIssueState;
    expect(badgeFrom(derived)).toEqual({
      state: 'in-review',
      landedCount: 1,
      requiredCount: 3,
      pr: { checks: 'red', reviewState: 'review-requested', mergeable: false, merged: false },
    });
    expect(badgeFrom({ issueId: 'PAN-1', state: 'working', attention: 'stuck' } as DerivedIssueState)).toEqual({ state: 'working', attention: 'stuck' });
    expect(badgeFrom({ ...derived, pr: { ...derived.pr!, isDraft: true } } as DerivedIssueState).pr).toMatchObject({ isDraft: true });
  });

  it('lists an issue row member projects home first, and nothing for other rows or an unreadable record', () => {
    const record: IssueMembers = {
      version: 1,
      issue: 'ACME-1482',
      home: 'api',
      members: [
        { key: 'web', repository: 'github:acme/web', defaultBranch: 'main', targetBranch: 'main', state: 'ready' },
        { key: 'api', repository: 'github:acme/api', defaultBranch: 'main', targetBranch: 'main', state: 'ready' },
      ],
    };
    expect(issueMembership({ kind: 'issue', issueId: 'ACME-1482' }, () => record)).toEqual({ memberProjects: ['api', 'web'] });
    expect(issueMembership({ kind: 'issue', issueId: 'ACME-1' }, () => null)).toEqual({});
    expect(issueMembership({ kind: 'scratch', issueId: null }, () => record)).toEqual({});
    expect(issueMembership({ kind: 'issue', issueId: 'ACME-2' }, () => { throw new Error('corrupt'); })).toEqual({});
  });

  it('marks a row gathered when any member PR was adopted, also with one project (PAN-7144)', () => {
    const member = { key: 'api', repository: 'github:acme/api', defaultBranch: 'main', targetBranch: 'main', state: 'ready' as const };
    const record: IssueMembers = {
      version: 1, issue: 'ACME-7', home: 'api',
      members: [{ ...member, branch: 'ACME-7-fix', adopted: { url: 'https://github.com/acme/api/pull/7', number: 7, headSha: 'a', adoptedAt: '2026-12-23T00:00:00Z' } }],
    };
    expect(issueMembership({ kind: 'issue', issueId: 'ACME-7' }, () => record)).toEqual({ memberProjects: ['api'], gathered: true });
    expect(issueMembership({ kind: 'issue', issueId: 'ACME-7' }, () => ({ ...record, members: [member] }))).toEqual({ memberProjects: ['api'] });
  });
});

describe('badgeFrom carries trackerUnknown and agentLive (PAN-7130 ac1)', () => {
  it('copies each field only when the derived state has it', () => {
    const derived = { issueId: 'PAN-1', state: 'working', trackerUnknown: true, agentLive: true } as DerivedIssueState;
    expect(badgeFrom(derived)).toEqual({ state: 'working', trackerUnknown: true, agentLive: true });
    expect(badgeFrom({ issueId: 'PAN-1', state: 'working' } as DerivedIssueState)).toEqual({ state: 'working' });
  });
});

describe('issueRowTitle (PAN-7130 ac2)', () => {
  afterEach(() => registerCachedIssueTitleResolver(null));

  it('keeps the row\'s own title first', () => {
    expect(issueRowTitle(issueRow({ title: 'My title' }), 'Stored title')).toBe('My title');
  });

  it('falls back to the cached tracker title when the row has none', () => {
    registerCachedIssueTitleResolver(() => 'Cached title');
    expect(issueRowTitle(issueRow(), 'Stored title')).toBe('Cached title');
  });

  it('falls back to the stored PR title, stripped of its leading issue prefix, when the cache has none', () => {
    expect(issueRowTitle(issueRow({ issueId: 'PAN-1' }), 'PAN-1: Workspaces list shows active tickets')).toBe('Workspaces list shows active tickets');
    expect(issueRowTitle(issueRow({ issueId: 'PAN-1' }), 'pan-1: lower-case prefix too')).toBe('lower-case prefix too');
  });

  it('returns null when nothing answers', () => {
    expect(issueRowTitle(issueRow(), null)).toBeNull();
    expect(issueRowTitle(issueRow(), undefined)).toBeNull();
  });

  it('keeps other kinds\' title as is, never consulting the cache or the stored PR', () => {
    registerCachedIssueTitleResolver(() => 'Cached title');
    expect(issueRowTitle({ kind: 'scratch', issueId: null, title: null }, 'Stored title')).toBeNull();
    expect(issueRowTitle({ kind: 'main', issueId: null, title: 'Main' }, 'Stored title')).toBe('Main');
  });
});

describe('issueRowStoredTitles (PAN-7130 ac3, ac4)', () => {
  beforeEach(() => {
    mocks.readStoredMergedPrs.mockClear();
    mocks.readStoredMergedPrs.mockResolvedValue(new Map());
  });
  afterEach(() => registerCachedIssueTitleResolver(null));

  it('(ac3) reads stored PRs at most once per project, skipping rows with a title or a cached one', async () => {
    registerCachedIssueTitleResolver((issueId) => (issueId === 'PAN-3' ? 'Cached' : null));
    const rows = [
      issueRow({ issueId: 'PAN-1', title: 'Has a title already' }),
      issueRow({ issueId: 'PAN-2', title: null }),
      issueRow({ issueId: 'PAN-3', title: null }),
      issueRow({ issueId: 'ACME-1', title: null }),
      issueRow({ kind: 'scratch', issueId: null, title: null }),
    ];

    await issueRowStoredTitles(rows);

    expect(mocks.readStoredMergedPrs).toHaveBeenCalledTimes(2);
    expect(mocks.readStoredMergedPrs).toHaveBeenCalledWith('/repo/pan', ['PAN-2']);
    expect(mocks.readStoredMergedPrs).toHaveBeenCalledWith('/repo/acme', ['ACME-1']);
  });

  it('(ac4) an unknown ticket with a stored merged PR carries the title and, through badgeFrom, a merged state', async () => {
    mocks.readStoredMergedPrs.mockResolvedValue(new Map([
      ['PAN-9', { pr: { url: 'u', number: 1, reviewState: 'none', checks: 'green', mergeable: null, merged: true }, title: 'PAN-9: Stored title' }],
    ]));
    const row = issueRow({ issueId: 'PAN-9', title: null });

    const titles = await issueRowStoredTitles([row]);

    expect(issueRowTitle(row, titles.get('PAN-9'))).toBe('Stored title');
    expect(badgeFrom({ issueId: 'PAN-9', state: 'merged', trackerUnknown: true, pr: { url: 'u', number: 1, reviewState: 'none', checks: 'green', mergeable: null, merged: true } } as DerivedIssueState))
      .toMatchObject({ state: 'merged', trackerUnknown: true, pr: { merged: true } });
  });
});
