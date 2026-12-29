/**
 * PAN-7880 WI-1: which conversation a chat tie means. Injected lookup, no database.
 */
import { describe, expect, it } from 'vitest';
import { resolveTiedConversation, type SuccessorRow } from '../conversation-successor.js';

const ARCHIVED = '2026-12-28T00:00:00.000Z';

function row(id: number, partial: Partial<SuccessorRow> = {}): SuccessorRow {
  return { id, clearedToConvId: null, handoffTargetConvId: null, archivedAt: null, forkStatus: null, releasedTo: null, ...partial };
}

/** Resolves the tie of the first row: its id when it is usable, else the kind. */
function resolve(...rows: SuccessorRow[]): number | string {
  const byId = (id: number): SuccessorRow | null => rows.find((candidate) => candidate.id === id) ?? null;
  const tied = resolveTiedConversation('first', { byName: (name) => (name === 'first' ? rows[0] ?? null : null), byId });
  return tied.kind === 'ok' ? tied.conversation.id : tied.kind;
}

describe('resolveTiedConversation', () => {
  it('returns the row itself without a successor, and gone for a name nobody has', () => {
    expect(resolve(row(1))).toBe(1);
    expect(resolve()).toBe('gone');
  });

  it('follows /clear, a finished handoff, and one after the other', () => {
    expect(resolve(row(1, { clearedToConvId: 2 }), row(2))).toBe(2);
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2))).toBe(2);
    expect(resolve(row(1, { clearedToConvId: 2 }), row(2, { handoffTargetConvId: 3 }), row(3, { clearedToConvId: 4 }), row(4))).toBe(4);
  });

  it('follows /clear before a handoff of the same row', () => {
    expect(resolve(row(1, { clearedToConvId: 2, handoffTargetConvId: 3 }), row(2), row(3))).toBe(2);
  });

  it('stays on the source while the handoff is unfinished or failed', () => {
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2, { forkStatus: 'summarizing' }))).toBe(1);
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2, { forkStatus: 'failed' }))).toBe(1);
  });

  it('stays on the source when the handoff target is archived or deleted', () => {
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2, { archivedAt: ARCHIVED }))).toBe(1);
    expect(resolve(row(1, { handoffTargetConvId: 2 }))).toBe(1);
  });

  it('passes archived rows that have a live successor', () => {
    expect(resolve(row(1, { archivedAt: ARCHIVED, handoffTargetConvId: 2 }), row(2))).toBe(2);
    expect(resolve(row(1, { archivedAt: ARCHIVED, handoffTargetConvId: 2 }), row(2, { archivedAt: ARCHIVED, handoffTargetConvId: 3 }), row(3))).toBe(3);
  });

  it('names an archived and a released end', () => {
    expect(resolve(row(1, { archivedAt: ARCHIVED }))).toBe('archived');
    expect(resolve(row(1, { clearedToConvId: 2 }), row(2, { archivedAt: ARCHIVED }))).toBe('archived');
    expect(resolve(row(1, { releasedTo: 'laptop' }))).toBe('released');
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2, { releasedTo: 'laptop' }))).toBe('released');
  });

  it('is gone for a cycle, a missing /clear row and a chain over 64 rows', () => {
    expect(resolve(row(1, { clearedToConvId: 2 }), row(2, { clearedToConvId: 1 }))).toBe('gone');
    expect(resolve(row(1, { handoffTargetConvId: 2 }), row(2, { handoffTargetConvId: 1 }))).toBe('gone');
    expect(resolve(row(1, { clearedToConvId: 2 }))).toBe('gone');
    const chain = (length: number): SuccessorRow[] => Array.from({ length }, (_, i) => row(i + 1, { clearedToConvId: i + 1 < length ? i + 2 : null }));
    expect(resolve(...chain(64))).toBe(64);
    expect(resolve(...chain(65))).toBe('gone');
  });
});
