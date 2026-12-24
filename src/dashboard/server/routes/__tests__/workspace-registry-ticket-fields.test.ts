/**
 * PAN-6979 W3: the workspace-registry list row fields the Workspaces section
 * reads — the member counts and PR facts on the pipeline badge, and an issue
 * row's member project keys.
 */
import { describe, expect, it } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

import type { IssueMembers } from '../../../../lib/workspace-manager/issue-members.js';
import { badgeFrom, issueMembership } from '../workspace-registry.js';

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
