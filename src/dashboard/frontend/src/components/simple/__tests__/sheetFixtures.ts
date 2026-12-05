/** PAN-6033 — shared fixtures for the Simple Home section tests. */
import { vi } from 'vitest';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';

export function mutation() {
  return { mutate: vi.fn(), isPending: false };
}

export function makeActions() {
  return {
    tell: mutation(),
    answer: mutation(),
    recover: mutation(),
    unpause: mutation(),
    merge: mutation(),
    startWork: mutation(),
    startPlanning: mutation(),
    allowOnce: mutation(),
  };
}

export function d(id: string, over: Record<string, unknown> = {}): SimpleIssueDerivation {
  const { issue, display, ...rest } = over as { issue?: Record<string, unknown>; display?: Record<string, unknown> };
  return {
    issue: { identifier: id, title: `Title ${id}`, ...issue },
    display: { state: 'working', title: 'Writing code', sentence: 'It is working.', primaryAction: null, ...display },
    primaryAgent: { id: `agent-${id.toLowerCase()}`, issueId: id, status: 'running', role: 'work' },
    taskProgress: null,
    expectation: null,
    prUrl: null,
    ...rest,
  } as unknown as SimpleIssueDerivation;
}
