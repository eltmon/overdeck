/** PAN-7020: the waiting strip above the composer for still-running background Bash tasks. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundTaskOutput, WorkLogEntry } from '../../chat-types';
import { BackgroundTaskWaitingStrip } from '../BackgroundTaskWaitingStrip';
import { formatRunningDuration } from '../backgroundTaskTiming';

function task(overrides: Partial<BackgroundTaskOutput> = {}): BackgroundTaskOutput {
  return {
    toolUseId: 'toolu_a',
    taskId: 'task_a',
    status: 'running',
    tail: '',
    outputBytes: 0,
    truncated: false,
    ...overrides,
  };
}

const entry: WorkLogEntry = {
  id: 'toolu_a',
  createdAt: '2026-12-22T12:00:00.000Z',
  label: 'Bash',
  tone: 'tool',
  detail: 'Wait on PR 7019 e2e as tick timer',
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T12:04:12.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('formatRunningDuration (waiting-strip.ac4)', () => {
  it.each<[number, string]>([
    [0, '0s'],
    [-5, '0s'],
    [Number.NaN, '0s'],
    [59_999, '59s'],
    [252_000, '4m 12s'],
    [3_900_000, '1h 05m'],
  ])('%s -> %s', (ms, expected) => {
    expect(formatRunningDuration(ms)).toBe(expected);
  });
});

describe('BackgroundTaskWaitingStrip (waiting-strip.ac1-ac3)', () => {
  it('renders the entry description and duration, and ticks each second', () => {
    render(
      <BackgroundTaskWaitingStrip
        tasks={[task({ launchedAt: '2026-12-22T12:02:00.000Z' })]}
        workLog={[entry]}
        sessionAlive
        turnActive={false}
        onReveal={vi.fn()}
      />,
    );

    expect(screen.getByText('Wait on PR 7019 e2e as tick timer')).toBeInTheDocument();
    expect(screen.getByText(/running 4m 12s/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.getByText(/running 4m 13s/)).toBeInTheDocument();
  });

  it('renders nothing when the task is completed, the turn is active, or the session is dead', () => {
    const { rerender } = render(
      <BackgroundTaskWaitingStrip
        tasks={[task({ status: 'completed', launchedAt: '2026-12-22T12:02:00.000Z' })]}
        workLog={[entry]}
        sessionAlive
        turnActive={false}
        onReveal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('background-task-waiting-strip')).toBeNull();

    rerender(
      <BackgroundTaskWaitingStrip
        tasks={[task({ launchedAt: '2026-12-22T12:02:00.000Z' })]}
        workLog={[entry]}
        sessionAlive
        turnActive
        onReveal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('background-task-waiting-strip')).toBeNull();

    rerender(
      <BackgroundTaskWaitingStrip
        tasks={[task({ launchedAt: '2026-12-22T12:02:00.000Z' })]}
        workLog={[entry]}
        sessionAlive={false}
        turnActive={false}
        onReveal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('background-task-waiting-strip')).toBeNull();
  });

  it('falls back to "Background command" for an unloaded entry, with or without a launch time', () => {
    render(
      <BackgroundTaskWaitingStrip
        tasks={[task({ launchedAt: '2026-12-22T12:00:00.000Z' })]}
        workLog={[]}
        sessionAlive
        turnActive={false}
        onReveal={vi.fn()}
      />,
    );
    expect(screen.getByText('Background command')).toBeInTheDocument();
    expect(screen.getByText(/running 4m 12s/)).toBeInTheDocument();
    const row = screen.getByTestId('background-task-waiting-row');
    expect(row.tagName).toBe('DIV');
  });

  it('shows no duration for a task with no launch time and no entry', () => {
    render(
      <BackgroundTaskWaitingStrip
        tasks={[task()]}
        workLog={[]}
        sessionAlive
        turnActive={false}
        onReveal={vi.fn()}
      />,
    );
    expect(screen.getByText('· running')).toBeInTheDocument();
  });

  it('caps the list at 3 rows with a "+N more" line', () => {
    const tasks = Array.from({ length: 5 }, (_, i) =>
      task({ toolUseId: `toolu_${i}`, taskId: `task_${i}`, launchedAt: `2026-12-22T12:0${i}:00.000Z` }));
    render(
      <BackgroundTaskWaitingStrip tasks={tasks} workLog={[]} sessionAlive turnActive={false} onReveal={vi.fn()} />,
    );
    expect(screen.getAllByTestId('background-task-waiting-row')).toHaveLength(3);
    expect(screen.getByText('+2 more')).toBeInTheDocument();
  });

  it('calls onReveal with the toolUseId when a row with a loaded entry is clicked', () => {
    const onReveal = vi.fn();
    render(
      <BackgroundTaskWaitingStrip
        tasks={[task({ launchedAt: '2026-12-22T12:02:00.000Z' })]}
        workLog={[entry]}
        sessionAlive
        turnActive={false}
        onReveal={onReveal}
      />,
    );
    const row = screen.getByTestId('background-task-waiting-row');
    expect(row.tagName).toBe('BUTTON');
    fireEvent.click(row);
    expect(onReveal).toHaveBeenCalledWith('toolu_a');
  });
});
