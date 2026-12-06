import { beforeEach, describe, expect, it } from 'vitest';

import {
  addReviewNote,
  clearReviewNotes,
  getReviewNotes,
  MAX_REVIEW_NOTES_PER_SCOPE,
  removeReviewNotes,
  reviewScopeFor,
  useDiffReviewNotesStore,
} from '../diffReviewNotes';

// PAN-6041 (WI-11, PRD §5.10): diff review notes per scope.

const NOTE = { path: 'src/a.ts', side: 'new' as const, startLine: 14, endLine: 12, comment: 'Rename this.' };

beforeEach(() => {
  localStorage.clear();
  useDiffReviewNotesStore.getState().reset();
});

describe('diff review notes store', () => {
  it('persists a note and returns it after the store is rebuilt from localStorage', () => {
    const added = addReviewNote('conversation:c1', NOTE);
    expect(added).toMatchObject({ path: 'src/a.ts', startLine: 12, endLine: 14 });
    expect(JSON.parse(localStorage.getItem('diff-review-notes:conversation:c1')!)).toMatchObject({ v: 1, notes: [{ id: added!.id }] });
    useDiffReviewNotesStore.setState({ byScope: {} });
    useDiffReviewNotesStore.getState().reset();
    expect(getReviewNotes('conversation:c1')).toEqual([added]);
  });

  it('refuses the 51st note of a scope', () => {
    for (let index = 0; index < MAX_REVIEW_NOTES_PER_SCOPE; index += 1) {
      expect(addReviewNote('issue:PAN-1', { ...NOTE, comment: `n${index}` })).not.toBeNull();
    }
    expect(addReviewNote('issue:PAN-1', NOTE)).toBeNull();
    expect(getReviewNotes('issue:PAN-1')).toHaveLength(50);
  });

  it('removes only the named ids, reads a subset, and clears a scope', () => {
    const n1 = addReviewNote('issue:PAN-1', NOTE)!;
    const n2 = addReviewNote('issue:PAN-1', { ...NOTE, comment: 'second' })!;
    expect(getReviewNotes('issue:PAN-1', [n2.id])).toEqual([n2]);
    removeReviewNotes('issue:PAN-1', [n1.id]);
    expect(getReviewNotes('issue:PAN-1')).toEqual([n2]);
    clearReviewNotes('issue:PAN-1');
    expect(getReviewNotes('issue:PAN-1')).toEqual([]);
    expect(localStorage.getItem('diff-review-notes:issue:PAN-1')).toBeNull();
  });
});

describe('reviewScopeFor', () => {
  it('maps conversation and issue agents, and nothing else', () => {
    expect(reviewScopeFor('conv-abc')).toEqual({ scopeKey: 'conversation:abc', owner: { kind: 'conversation', name: 'abc' } });
    expect(reviewScopeFor('agent-pan-12')).toEqual({ scopeKey: 'issue:PAN-12', owner: { kind: 'issue', issueId: 'PAN-12' } });
    expect(reviewScopeFor('planning-pan-1')).toBeNull();
  });
});
