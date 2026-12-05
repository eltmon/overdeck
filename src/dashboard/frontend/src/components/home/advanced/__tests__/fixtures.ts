/** PAN-6033 — shared fixtures for the Advanced Home section tests. */
import { vi } from 'vitest';
import type { SimpleIssueDerivation } from '../../../../lib/simple/derive';

export function makeActions() {
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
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
    activityAt: null,
    ...rest,
  } as unknown as SimpleIssueDerivation;
}

/** Record pushState calls and popstate events; restore with the returned function. */
export function captureNavigation() {
  const paths: string[] = [];
  const pops = vi.fn();
  const push = vi.spyOn(window.history, 'pushState').mockImplementation((_state, _title, url) => {
    paths.push(String(url));
  });
  window.addEventListener('popstate', pops);
  return {
    paths,
    pops,
    restore: () => {
      push.mockRestore();
      window.removeEventListener('popstate', pops);
    },
  };
}
