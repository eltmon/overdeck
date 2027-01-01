import { useState } from 'react';
import {
  KeyboardSensor,
  MouseSensor,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
} from '@dnd-kit/core';
import type { WorkGroup } from '../../../lib/work/workIssues';
import type { Issue } from '../../../types';

const groupOf = (groups: readonly WorkGroup[], id: unknown) =>
  groups.find((group) => group.issues.some((issue) => issue.id === id || issue.identifier === id));

/** The issues of a group in the order that dragging gave them. An issue that came later is last. */
function inOrder(issues: Issue[], order: string[] | undefined): Issue[] {
  if (!order) return issues;
  const rank = new Map(order.map((id, index) => [id, index]));
  const rankOf = (issue: Issue) => rank.get(issue.identifier) ?? Number.MAX_SAFE_INTEGER;
  return [...issues].sort((a, b) => rankOf(a) - rankOf(b));
}

/**
 * Dragging a card, or moving it from its menu, orders its own column, in memory only. `sort` names the order of `groups`: a card
 * that was dragged under one order does not hold back another one that the person chooses.
 */
export function useDragDrop(groups: readonly WorkGroup[], sort: string | null) {
  const [activeDragIssue, setActiveDragIssue] = useState<Issue | null>(null);
  const [activeDragGroup, setActiveDragGroup] = useState<string | null>(null);
  const [activeOverId, setActiveOverId] = useState<string | null>(null);
  const [columnOrderOverrides, setColumnOrderOverrides] = useState<Record<string, string[]>>({});

  const orderKey = (group: WorkGroup) => `${group.id}:${sort ?? ''}`;
  const columns = groups.map((group): WorkGroup => ({ ...group, issues: inOrder(group.issues, columnOrderOverrides[orderKey(group)]) }));

  // Mouse only: a touch swipe over a card must scroll the board (PAN-7061).
  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor)
  );

  // Handle drag start
  const handleDragStart = (event: DragStartEvent) => {
    const group = groupOf(columns, event.active.id);
    if (!group) return;
    setActiveDragIssue(group.issues.find((issue) => issue.id === event.active.id) ?? null);
    setActiveDragGroup(group.id);
  };

  // Handle drag over
  const handleDragOver = (event: DragOverEvent) => {
    setActiveOverId((event.over?.id as string) ?? null);
  };

  /** Puts an issue next to another one of its column, both by their identifier (PAN-8431). */
  const moveCard = (issueId: string, targetId: string, side: 'before' | 'after') => {
    const group = groupOf(columns, issueId);
    if (!group || issueId === targetId) return;
    const order = group.issues.map((issue) => issue.identifier).filter((id) => id !== issueId);
    const at = order.indexOf(targetId);
    if (at === -1) return;
    order.splice(side === 'after' ? at + 1 : at, 0, issueId);
    setColumnOrderOverrides((prev) => ({ ...prev, [orderKey(group)]: order }));
  };

  // Handle drag end
  const handleDragEnd = (event: DragEndEvent) => {
    const activeIssue = event.active.data.current?.issue as Issue | undefined;
    const overIssue = groupOf(columns, activeIssue?.id)?.issues.find((issue) => issue.id === event.over?.id);
    if (activeIssue && overIssue) moveCard(activeIssue.identifier, overIssue.identifier, 'before');

    setActiveDragIssue(null);
    setActiveDragGroup(null);
    setActiveOverId(null);
  };

  const dropAnimation: DropAnimation = {
    sideEffects: defaultDropAnimationSideEffects({
      styles: {
        active: {
          opacity: '0.5',
        },
      },
    }),
  };

  return {
    activeDragIssue,
    activeDragGroup,
    activeOverId,
    columns,
    dropAnimation,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    moveCard,
    sensors,
  };
}
