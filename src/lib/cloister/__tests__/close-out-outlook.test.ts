/** PAN-7452: what the automatic close-out knows about a waiting issue, and how it leaves the deacon. */
import { describe, expect, it, vi } from 'vitest';

import type { CloseOutHold } from '../../lifecycle/close-out-holds.js';
import { closeOutOutlook, heldOutlook, noteCloseOutOutlook, onCloseOutOutlookChanged, parseCloseOutOutlook } from '../close-out-outlook.js';

const hold = (kind: CloseOutHold['kind']): CloseOutHold => ({ kind, text: `text of ${kind}` });

describe('heldOutlook', () => {
  it.each<[CloseOutHold['kind'][], string, boolean]>([
    [['open-branch', 'partial', 'open-pr'], 'a pull request of it is still open', false],
    [['open-branch', 'reopened'], 'it was reopened after its merge', false],
    [['open-branch', 'partial'], 'no merged pull request finishes it', true],
    [['open-branch'], 'a branch still has unmerged commits', true],
    // The read that failed may hide an open pull request.
    [['unreadable', 'partial'], 'no merged pull request finishes it', false],
  ])('%j: %s', (kinds, reason, needsYou) => {
    expect(heldOutlook('PAN-9', kinds.map(hold))).toMatchObject({ status: 'held', reason, needsYou, unfinished: true });
  });

  it('gives every reason and what closes the issue, but no failed read', () => {
    expect(heldOutlook('PAN-9', [hold('partial'), hold('unreadable'), hold('open-branch')])).toMatchObject({
      details: 'Text of partial; text of open-branch. The issue closes by itself after a pull request that says "Closes #9" merges and nothing else of it is open. If it is finished already, run `pan close PAN-9`.',
    });
  });

  it('says nothing when only reads failed', () => {
    expect(heldOutlook('PAN-9', [hold('unreadable')])).toBeNull();
  });
});

describe('noteCloseOutOutlook', () => {
  it('tells the listeners only of a change, under the upper-case id', () => {
    const listener = vi.fn();
    const stop = onCloseOutOutlookChanged(listener);
    const outlook = { status: 'scheduled', since: '2026-12-26T10:00:00.000Z' } as const;
    noteCloseOutOutlook('pan-1', null);
    noteCloseOutOutlook('pan-1', outlook);
    noteCloseOutOutlook('PAN-1', { ...outlook });
    expect(closeOutOutlook('pan-1')).toEqual(outlook);
    noteCloseOutOutlook('PAN-1', null);
    noteCloseOutOutlook('PAN-1', null);
    expect(listener.mock.calls).toEqual([['PAN-1', outlook], ['PAN-1', null]]);
    expect(closeOutOutlook('PAN-1')).toBeNull();
    stop();
    noteCloseOutOutlook('PAN-1', outlook);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('parseCloseOutOutlook', () => {
  it.each([
    null,
    { status: 'not-live', details: 'x' },
    { status: 'scheduled', since: '2026-12-26T10:00:00.000Z' },
    { status: 'held', reason: 'r', details: 'd', needsYou: false },
    { status: 'held', reason: 'r', details: 'd', needsYou: false, unfinished: true },
  ])('takes %j', (value) => {
    expect(parseCloseOutOutlook(value)).toEqual(value);
  });

  it.each([
    undefined, 'held', {}, { status: 'manual' }, { status: 'not-live' }, { status: 'scheduled', since: 'soon' },
    { status: 'held', reason: 'r', details: 'd' }, { status: 'held', reason: 1, details: 'd', needsYou: true },
  ])('refuses %j', (value) => {
    expect(parseCloseOutOutlook(value)).toBeUndefined();
  });
});
