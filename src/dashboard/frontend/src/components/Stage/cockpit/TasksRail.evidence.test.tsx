/**
 * PAN-7128 WI-23: a closed item with no pushed commit carries a muted note in
 * the task rail: "not pushed", the evidence file's name, or "result recorded".
 */
import { render, screen } from '@testing-library/react';
import type { UseQueryResult } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { taskStatusRollup } from '../../../lib/taskStatus';
import { TasksRail, type TaskTask, type TasksResponse } from './TasksRail';

function renderRail(tasks: TaskTask[]) {
  const query = { isLoading: false, refetch: vi.fn(), isRefetching: false, data: { issueId: 'PAN-7', workspacePath: '/ws', tasks } } as unknown as UseQueryResult<TasksResponse>;
  return render(<TasksRail issueId="PAN-7" onOpenFull={() => {}} query={query} rollup={taskStatusRollup(tasks)} />);
}

const done = (id: string, extra: Partial<TaskTask> = {}): TaskTask => ({ id, title: id, status: 'completed', labels: [], blockedBy: [], ...extra });

describe('TasksRail evidence notes (PAN-7128)', () => {
  it("shows 'not pushed' for an item closed on a local commit (ac1)", () => {
    renderRail([done('a', { evidence: { kind: 'commit', sha: 'abc' }, notPushed: true })]);
    expect(screen.getByText('not pushed')).toBeTruthy();
  });

  it('shows the evidence file name for a research item (ac3)', () => {
    renderRail([done('study', { evidence: { kind: 'file', path: '/home/me/notes/PAN-7-study.md' } }), done('pick', { evidence: { kind: 'result', text: 'Keep SQLite' } })]);
    expect(screen.getByText('evidence: PAN-7-study.md')).toBeTruthy();
    expect(screen.getByText('result recorded')).toBeTruthy();
  });

  it('shows no note for an ordinary closed item', () => {
    renderRail([done('a')]);
    expect(screen.queryByText('not pushed')).toBeNull();
    expect(screen.queryByText(/^evidence:/)).toBeNull();
  });
});
