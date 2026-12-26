/** PAN-7396: checks that nobody has read are unknown: not running, not passed, and no gate opens on them. */
import { describe, expect, it } from 'vitest';

import { DerivedPrState } from '@overdeck/contracts';
import { Schema } from 'effect';
import { deriveIssueState, prFromGhRow, type IssueStateFacts } from '../derived-issue-state.js';
import { withCiNone } from '../github-member-prs.js';
import type { GhPrRow } from '../pr-listing.js';

const row: GhPrRow = {
  number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', headRefName: 'feature/pan-7', headRefOid: 'a'.repeat(40),
  mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
};
const passed: GhPrRow = { ...row, statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] };

const stateOf = (of: GhPrRow) => {
  const pr = prFromGhRow(of)!;
  const facts = {
    issueId: 'PAN-7', issueOpen: true, labels: [], parkedListed: false, specExists: true, panes: [], prMerged: false, apiError: false,
    now: Date.now(), prApprovedAtHead: true,
    pr: { url: pr.url, number: pr.number, reviewState: pr.reviewState, checks: pr.checks, mergeable: pr.mergeable },
  } as unknown as IssueStateFacts;
  return deriveIssueState(facts).state;
};

describe('unread checks of an open pull request', () => {
  it('are unknown, and an empty list is still pending', () => {
    expect(prFromGhRow(row)!.checks).toBe('unknown');
    expect(prFromGhRow({ ...row, statusCheckRollup: [] })!.checks).toBe('pending');
    expect(prFromGhRow(passed)!.checks).toBe('green');
    expect(prFromGhRow({ ...row, state: 'MERGED', mergedAt: '2026-12-25T00:00:00Z' })!.checks).toBe('green');
  });

  it('never make an issue ready', () => {
    expect(stateOf(passed)).toBe('ready');
    expect(stateOf(row)).not.toBe('ready');
  });

  it('do not pass in a project without CI either', () => {
    expect(withCiNone(prFromGhRow(row)!, row, true).checks).toBe('unknown');
    const none = { ...row, statusCheckRollup: [] };
    expect(withCiNone(prFromGhRow(none)!, none, true).checks).toBe('green');
  });

  it('travel through the contract', () => {
    const wire = { url: row.url!, number: 7, reviewState: 'approved', checks: 'unknown', mergeable: true };
    expect(Schema.decodeUnknownSync(DerivedPrState)(wire).checks).toBe('unknown');
  });
});
