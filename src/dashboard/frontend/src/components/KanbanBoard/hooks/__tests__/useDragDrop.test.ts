import type { DragEndEvent, DragStartEvent } from '@dnd-kit/core';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { WorkGroup } from '../../../../lib/work/workIssues';
import type { Issue } from '../../../../types';
import { useDragDrop } from '../useDragDrop';

/** The id of an issue differs from its number for some trackers. */
const issue = (n: number) => ({ id: `id-${n}`, identifier: `PAN-${n}`, title: `Issue ${n}`, status: 'Todo' }) as Issue;
const group = (id: string, numbers: number[]): WorkGroup => ({ id, title: id, phase: 'todo', issues: numbers.map(issue), more: 0 });

function setup() {
  return renderHook(({ groups, sort }: { groups: WorkGroup[]; sort: string | null }) => useDragDrop(groups, sort), {
    initialProps: { groups: [group('planned', [1, 2, 3]), group('building', [4, 5])], sort: null as string | null },
  });
}
type Hook = ReturnType<typeof setup>['result'];
const drop = (hook: Hook, from: number, over: string) => act(() => {
  hook.current.handleDragEnd({ active: { id: `id-${from}`, data: { current: { issue: issue(from) } } }, over: { id: over } } as unknown as DragEndEvent);
});
const order = (hook: Hook) => hook.current.columns.map((column) => column.issues.map((own) => own.identifier).join(' '));

describe('useDragDrop (PAN-8035)', () => {
  it('puts a card above the one that it is dropped on', () => {
    const { result } = setup();
    drop(result, 3, 'id-1');
    expect(order(result)).toEqual(['PAN-3 PAN-1 PAN-2', 'PAN-4 PAN-5']);
    drop(result, 2, 'id-1');
    expect(order(result)).toEqual(['PAN-3 PAN-2 PAN-1', 'PAN-4 PAN-5']);
  });

  it.each([['a card of another column', 'id-4'], ['another column', 'building']])('changes nothing on a drop on %s', (_where, over) => {
    const { result } = setup();
    act(() => result.current.handleDragStart({ active: { id: 'id-1' } } as unknown as DragStartEvent));
    expect([result.current.activeDragGroup, result.current.activeDragIssue?.identifier]).toEqual(['planned', 'PAN-1']);
    drop(result, 1, over);
    expect(order(result)).toEqual(['PAN-1 PAN-2 PAN-3', 'PAN-4 PAN-5']);
    expect(result.current.activeDragGroup).toBeNull();
  });

  it('moves a card one place up or down, and keeps that place under its own sort only (PAN-8431)', () => {
    const { result, rerender } = setup();
    const move = (...args: Parameters<Hook['current']['moveCard']>) => act(() => result.current.moveCard(...args));
    move('PAN-1', 'PAN-2', 'after');
    expect(order(result)).toEqual(['PAN-2 PAN-1 PAN-3', 'PAN-4 PAN-5']);
    move('PAN-1', 'PAN-3', 'after');
    expect(order(result)).toEqual(['PAN-2 PAN-3 PAN-1', 'PAN-4 PAN-5']);
    move('PAN-1', 'PAN-3', 'before');
    expect(order(result)).toEqual(['PAN-2 PAN-1 PAN-3', 'PAN-4 PAN-5']);
    for (const target of ['PAN-4', 'PAN-1', 'PAN-99']) move('PAN-1', target, 'before');
    expect(order(result)).toEqual(['PAN-2 PAN-1 PAN-3', 'PAN-4 PAN-5']);
    const groups = [group('planned', [1, 2, 3]), group('building', [4, 5])];
    rerender({ groups, sort: 'newest' });
    expect(order(result)[0]).toBe('PAN-1 PAN-2 PAN-3');
    rerender({ groups, sort: null });
    expect(order(result)[0]).toBe('PAN-2 PAN-1 PAN-3');
  });

  it('keeps the order while issues come and go, puts a new one last, and gives way to another sort', () => {
    const { result, rerender } = setup();
    drop(result, 3, 'id-1');
    const groups = [group('planned', [9, 1, 3])];
    rerender({ groups, sort: null });
    expect(order(result)).toEqual(['PAN-3 PAN-1 PAN-9']);
    rerender({ groups, sort: 'newest' });
    expect(order(result)).toEqual(['PAN-9 PAN-1 PAN-3']);
  });
});
