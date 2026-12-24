import { describe, expect, it } from 'vitest';
import type { EpicWait } from '@overdeck/contracts';

import type { MemberChangesRow } from '../issue-detail/MemberChanges';
import { isReadyToMerge, memberMergeState } from './ticketWorkspaceText';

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
