/** PAN-6033 — shared fixtures for the Home section tests. */
import { vi } from 'vitest';
import { createElement } from 'react';
import type { SimpleIssueDerivation } from '../../../../lib/simple/derive';
import type { HomeGroupName, Placed } from '../../useHomePlaces';

export function mutation() {
  return { mutate: vi.fn(), isPending: false };
}

export function makeActions() {
  return {
    tell: mutation(),
    answer: mutation(),
    recover: mutation(),
    unpause: mutation(),
    allowOnce: mutation(),
  };
}

export function d(id: string, over: Record<string, unknown> = {}): SimpleIssueDerivation {
  const { issue, display, ...rest } = over as { issue?: Record<string, unknown>; display?: Record<string, unknown> };
  return {
    issue: { identifier: id, title: `Title ${id}`, ...issue },
    display: { state: 'working', title: 'Building', sentence: '3 of 6 tasks are done.', start: null, primaryAction: null, ...display },
    primaryAgent: { id: `agent-${id.toLowerCase()}`, issueId: id, status: 'running', role: 'work' },
    taskProgress: null,
    expectation: null,
    prUrl: null,
    ...rest,
  } as unknown as SimpleIssueDerivation;
}

/** PAN-8285: one blank place in each of these groups, as before the page knows a row. */
export const blankPlaces = (...groups: HomeGroupName[]): Placed => (group) => {
  const has = groups.includes(group);
  return {
    rows: has ? [createElement('div', { key: group, 'data-place': group, 'aria-hidden': true })] : [],
    limit: 1, keepLine: false, count: has ? '–' : 0, complete: true, hasRows: has, lacks: () => false, fill: (line) => (has ? [line] : null),
  };
};
