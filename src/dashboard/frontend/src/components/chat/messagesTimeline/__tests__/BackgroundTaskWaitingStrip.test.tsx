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

describe('BackgroundTaskWaitingStrip countdown (PAN-7195)', () => {
  const description = 'Timer for the next Flywheel tick';
  const timerTask = task({ launchedAt: new Date(2026, 11, 23, 22, 42, 25).toISOString() });
  const timerEntry = (command: string): WorkLogEntry => ({
    id: 'toolu_a',
    createdAt: new Date(2026, 11, 23, 22, 42, 5).toISOString(),
    label: 'Bash',
    tone: 'tool',
    detail: description,
    toolInput: { command, run_in_background: true },
  });
  const strip = (command: string, turnActive = false) => (
    <BackgroundTaskWaitingStrip
      tasks={[timerTask]}
      workLog={[timerEntry(command)]}
      sessionAlive
      turnActive={turnActive}
      onReveal={vi.fn()}
    />
  );
  const advance = (ms: number) => act(() => {
    vi.advanceTimersByTime(ms);
  });
  const row = () => screen.getByTestId('background-task-waiting-row');

  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 11, 23, 22, 45, 0));
  });

  it('counts a plain sleep down each second (strip-countdown.ac1)', () => {
    render(strip('sleep 540'));
    expect(row()).toHaveTextContent('· 6m 25s left');

    advance(1000);

    expect(row()).toHaveTextContent('· 6m 24s left');
  });

  it('reads finishing once no time is left (strip-countdown.ac2)', () => {
    render(strip('sleep 540'));

    advance(385_000);
    expect(row()).toHaveTextContent('· finishing');

    advance(60_000);
    expect(row()).toHaveTextContent('· finishing');
  });

  it('puts the description and end time on the whole row (strip-countdown.ac3)', () => {
    render(strip('sleep 540'));

    expect(row()).toHaveAttribute('title', `${description} · Ends at 22:51`);
    expect(screen.getByText(description)).not.toHaveAttribute('title');
  });

  it('keeps the running time for a compound command (strip-countdown.ac4)', () => {
    render(strip('sleep 5; do-something'));

    expect(row()).toHaveTextContent('· running 2m 55s');
    expect(row()).not.toHaveAttribute('title');
    expect(screen.getByText(description)).toHaveAttribute('title', description);
  });

  it('counts from the current time after a turn ends, with one interval (strip-countdown.ac5)', () => {
    const { rerender } = render(strip('sleep 540', true));

    advance(60_000);
    rerender(strip('sleep 540'));
    advance(1000);

    expect(row()).toHaveTextContent('· 5m 24s left');
    expect(vi.getTimerCount()).toBe(1);
  });
});
