/**
 * PAN-5928: the Tasks chip and drawer task list must bucket task status the
 * same way everywhere (taskStatusBucket) — completed AND cancelled both
 * count as done, not just the beads-only 'closed'/'in_progress' pair the old
 * `taskStatus` recognized.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { taskStatus, useIssueTasksBadge } from './useDrawerData';
import type { TaskTask } from '../Stage/cockpit/TasksRail';

describe('taskStatus (PAN-5928)', () => {
  it('buckets completed, cancelled and closed as done', () => {
    expect(taskStatus('completed')).toBe('done');
    expect(taskStatus('cancelled')).toBe('done');
    expect(taskStatus('closed')).toBe('done');
  });

  it('buckets running and in_progress as current', () => {
    expect(taskStatus('running')).toBe('current');
    expect(taskStatus('in_progress')).toBe('current');
  });

  it('buckets pending as open', () => {
    expect(taskStatus('pending')).toBe('open');
  });
});

function task(id: string, status: string): TaskTask {
  return { id, status, labels: [], blockedBy: [] };
}

function wrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe('useIssueTasksBadge (PAN-5928)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ issueId: '', workspacePath: '', tasks: [] })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("counts completed and cancelled as done, out of all tasks ('2/4')", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['tasks', 'PAN-1'], {
      issueId: 'PAN-1',
      workspacePath: '/workspaces/feature-pan-1',
      tasks: [task('a', 'completed'), task('b', 'cancelled'), task('c', 'running'), task('d', 'pending')],
    });

    const { result } = renderHook(() => useIssueTasksBadge('PAN-1'), { wrapper: wrapper(queryClient) });

    expect(result.current).toBe('2/4');
  });
});
