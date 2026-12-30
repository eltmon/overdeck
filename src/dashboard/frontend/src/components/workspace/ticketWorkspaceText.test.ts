import { describe, expect, it } from 'vitest';
import type { EpicWait } from '@overdeck/contracts';

import type { MemberChangesRow } from '../issue-detail/MemberChanges';
import { attentionRows, isReadyToMerge, memberMergeState, mergeabilityText, mergeFootnote, trackerOwnsStatus } from './ticketWorkspaceText';

const readyPr = { state: 'open', isDraft: false, review: 'approved', checks: 'passing', mergeable: true };
const member = (pr: object) => ({ key: 'web', merge: 'pending', pr }) as unknown as MemberChangesRow;

/** A wait of an epic that is not done. */
const wait: EpicWait = {
  id: 1, waitingUrl: 'https://github.com/acme/web/pull/12', ticket: null, until: 'merged', done: false, status: 'open', statusText: 'Still open', confirmedAt: null,
  pullRequest: { url: 'https://github.com/acme/web/pull/13', repository: 'acme/web', number: 13, title: null, author: null, state: 'open', isDraft: false, headRef: null, stale: false },
};

describe('isReadyToMerge', () => {
  it('is true for an open, approved, passing, mergeable pull request', () => {
    expect(isReadyToMerge(member(readyPr))).toBe(true);
    expect(isReadyToMerge(member({ ...readyPr, checks: 'failing' }))).toBe(false);
  });

  // PAN-7138 NFR-1: a wait is a note and never stops a merge.
  it('is still true when the pull request carries a wait that is not done', () => {
    const waiting = member({ ...readyPr, waits: [wait] });
    expect(isReadyToMerge(waiting)).toBe(true);
    expect(memberMergeState(waiting)).toEqual({ kind: 'ready', text: 'Ready to merge' });
  });
});

const row = (key: string, overrides: Partial<MemberChangesRow> = {}) => ({ key, isHome: false, state: 'ready', blockers: [], ...overrides }) as MemberChangesRow;

describe('ticketWorkspaceText (PAN-6979 W4)', () => {
  it('maps mergeable to its three texts and a merged member to Merged', () => {
    expect([true, false, null].map(mergeabilityText)).toEqual(['Mergeable', 'Not mergeable', 'Mergeability unknown']);
    expect(memberMergeState(row('x', { merge: 'merged' })).text).toBe('Merged');
    expect(memberMergeState(row('x')).text).toBe('No PR yet');
  });

  it('never offers a draft PR for merge, even when approved, green and mergeable', () => {
    const draft = row('web', { pr: { url: 'https://github.com/acme/web/pull/5', number: '5', state: 'open', checks: 'passing', review: 'approved', mergeable: true, isDraft: true } });
    expect(memberMergeState(draft)).toEqual({ kind: 'open', text: 'Draft' });
    expect(attentionRows([draft], []).some((row) => row.action?.label.startsWith('Merge on'))).toBe(false);
  });

  it('gives the primary action to the first ready PR only', () => {
    const ready = (key: string) => row(key, { pr: { url: `https://github.com/acme/${key}/pull/1`, number: '1', state: 'open', checks: 'passing', review: 'approved', mergeable: true } });
    const rows = attentionRows([ready('a'), ready('b')], []);
    expect(rows.map((row) => row.action?.primary)).toEqual([true, false]);
  });

  it('keeps the close promise only where Overdeck closes the ticket', () => {
    expect(trackerOwnsStatus('jira', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('linear', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('rally', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('jira', [{ adopted: false }, {}])).toBe(false);
    expect(trackerOwnsStatus('github', [{ adopted: true }])).toBe(false);
    expect(mergeFootnote({ issueId: 'PAN-1', tracker: 'GitHub', allMerged: false, ownsStatus: false })).toBe('Each PR merges on its own. Overdeck closes PAN-1 in GitHub when the last one merges.');
    expect(mergeFootnote({ issueId: 'ABC-1', tracker: 'Jira', allMerged: false, ownsStatus: true })).toBe("Each PR merges on its own. Overdeck leaves ABC-1's status to Jira's own workflow.");
    expect(mergeFootnote({ issueId: 'OTC-1', tracker: 'GitHub', allMerged: true, ownsStatus: false, gathered: true })).toBe('OTC-1 is merged, verifying on main. Your team merged these PRs, and Overdeck ran no review or tests on them. Overdeck closes OTC-1 in GitHub after its close-out checks.');
    expect(mergeFootnote({ issueId: 'OTC-1', tracker: 'GitHub', allMerged: false, ownsStatus: false, gathered: true })).toBe('Each PR merges on its own. When the last one merges, OTC-1 moves to merged, verifying on main, and Overdeck closes it after its close-out checks.');
    expect(mergeFootnote({ issueId: 'PAN-1', tracker: 'GitHub', allMerged: true, ownsStatus: false })).toBe('This workspace moved to Finished.');
  });
});
