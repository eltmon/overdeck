import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BackgroundTaskOutput, WorkLogEntry } from '../../chat-types';
import { BackgroundTasksContext } from '../backgroundTaskOutput';
import { WorkLogGroup } from '../workLogRows';

const bashEntry: WorkLogEntry = {
  id: 'toolu_bg',
  createdAt: '2026-12-10T00:00:00.000Z',
  label: 'Bash',
  tone: 'tool',
  toolTitle: 'Bash',
  toolInput: { command: 'npm run lint' },
};

const nonBashEntry: WorkLogEntry = {
  id: 'toolu_bg',
  createdAt: '2026-12-10T00:00:00.000Z',
  label: 'Read',
  tone: 'tool',
  toolTitle: 'Read',
  toolInput: { file_path: '/tmp/x.ts' },
};

function task(overrides: Partial<BackgroundTaskOutput>): BackgroundTaskOutput {
  return {
    toolUseId: 'toolu_bg',
    taskId: 'task_bg',
    status: 'running',
    tail: '',
    outputBytes: 0,
    truncated: false,
    ...overrides,
  };
}

function renderWithTasks(entry: WorkLogEntry, tasks: BackgroundTaskOutput[] | undefined) {
  return render(
    <BackgroundTasksContext.Provider value={tasks}>
      <WorkLogGroup entries={[entry]} />
    </BackgroundTasksContext.Provider>,
  );
}

describe('background task output on the Bash card (PAN-6386)', () => {
  it('shows the last 4 lines collapsed and "running in background" in the header', () => {
    const lines = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'];
    renderWithTasks(bashEntry, [task({ tail: lines.join('\n'), outputBytes: lines.join('\n').length })]);

    expect(screen.getByText('running in background')).toBeInTheDocument();
    const liveTail = screen.getByTestId('background-task-live-tail');
    expect(liveTail.textContent).toBe(['l3', 'l4', 'l5', 'l6'].join('\n'));
  });

  it('updates the live tail when the provider re-renders with a new tail, without remounting the row', () => {
    const lines1 = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'];
    const { rerender } = renderWithTasks(bashEntry, [task({ tail: lines1.join('\n'), outputBytes: lines1.join('\n').length })]);
    const rowBefore = screen.getByText('Bash');

    const lines2 = [...lines1, 'line-7'];
    rerender(
      <BackgroundTasksContext.Provider value={[task({ tail: lines2.join('\n'), outputBytes: lines2.join('\n').length })]}>
        <WorkLogGroup entries={[bashEntry]} />
      </BackgroundTasksContext.Provider>,
    );

    expect(screen.getByText('Bash')).toBe(rowBefore);
    expect(screen.getByTestId('background-task-live-tail').textContent).toBe(['l4', 'l5', 'l6', 'line-7'].join('\n'));
  });

  it('shows "No output yet" when outputBytes is 0', () => {
    renderWithTasks(bashEntry, [task({ tail: '', outputBytes: 0 })]);
    expect(screen.getByTestId('background-task-live-tail').textContent).toContain('No output yet');
  });

  it('shows all 40 lines and a "Last 40 lines" caption when expanded', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    renderWithTasks(bashEntry, [task({ tail: lines.join('\n'), outputBytes: lines.join('\n').length, truncated: false })]);

    fireEvent.click(screen.getByText('Bash'));

    const output = screen.getByTestId('background-task-output');
    expect(output.textContent).toContain('Last 40 lines');
    for (const line of lines) expect(output.textContent).toContain(line);
  });

  it('shows "exit 0" and no live tail box for a completed task', () => {
    renderWithTasks(bashEntry, [task({ status: 'completed', exitCode: 0, tail: 'done', outputBytes: 4 })]);
    expect(screen.getByText('exit 0')).toBeInTheDocument();
    expect(screen.queryByTestId('background-task-live-tail')).not.toBeInTheDocument();
  });

  it('shows "failed · exit 1" in the destructive color for a failed task', () => {
    renderWithTasks(bashEntry, [task({ status: 'failed', exitCode: 1, tail: 'oops', outputBytes: 4 })]);
    const statusText = screen.getByText('failed · exit 1');
    expect(statusText).toBeInTheDocument();
    expect(statusText.style.color).toBe('var(--destructive-foreground)');
  });

  it('renders no background status or output for a non-Bash entry whose id matches a task', () => {
    renderWithTasks(nonBashEntry, [task({ status: 'running', tail: 'x', outputBytes: 1 })]);
    expect(screen.queryByText('running in background')).not.toBeInTheDocument();
    expect(screen.queryByTestId('background-task-live-tail')).not.toBeInTheDocument();
    expect(screen.queryByTestId('background-task-output')).not.toBeInTheDocument();
  });
});
