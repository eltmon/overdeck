import { describe, expect, it } from 'vitest';
import type { BackgroundTaskOutput, WorkLogEntry } from '../../chat-types';
import { backgroundTaskTiming, plainSleepMs } from '../backgroundTaskTiming';

const CREATED_AT = '2026-12-23T22:42:05.000Z';
const LAUNCHED_AT = '2026-12-23T22:42:25.000Z';
const createdMs = Date.parse(CREATED_AT);
const launchedMs = Date.parse(LAUNCHED_AT);

function task(overrides: Partial<BackgroundTaskOutput> = {}): BackgroundTaskOutput {
  return {
    toolUseId: 'toolu_1',
    taskId: 'bg1',
    status: 'running',
    launchedAt: LAUNCHED_AT,
    tail: '',
    outputBytes: 0,
    truncated: false,
    ...overrides,
  };
}

/** The production shape: the Claude parser fills `toolInput`, not `command`. */
function entry(toolInput: Record<string, unknown>, overrides: Partial<WorkLogEntry> = {}): WorkLogEntry {
  return { id: 'toolu_1', createdAt: CREATED_AT, label: 'Bash', tone: 'tool', toolInput, ...overrides };
}

describe('plainSleepMs (timing-module.ac1)', () => {
  it.each([
    ['sleep 540', 540_000],
    ['sleep 9m', 540_000],
    ['sleep 1m 30s', 90_000],
    ['sleep 0.5', 500],
    ['sleep .5', 500],
    ['sleep 5.', 5000],
    ['sleep 1h', 3_600_000],
    ['sleep 1d', 86_400_000],
    ['sleep 0', 0],
    ['  sleep 540\n', 540_000],
    ['sleep 540 # next tick', 540_000],
    ['# next tick\nsleep 540\n', 540_000],
    ['sleep 540\n# done; echo x', 540_000],
  ])('reads %j as %d ms', (command, expected) => {
    expect(plainSleepMs(command)).toBe(expected);
  });

  it.each([
    'sleep',
    '',
    'sleep 5; do-something',
    'sleep 540;',
    'sleep 150 && echo waited',
    'sleep 5 &',
    'sleep 5 | cat',
    'sleep 5 >/dev/null',
    '(sleep 5)',
    'sleep $X',
    'sleep "$X"',
    'X=1 sleep 5',
    'while true; do sleep 5; done',
    'sleep 540\n30',
    'sleep 540\necho x',
    'echo sleep 5',
    '/bin/sleep 5',
    'timeout 9 sleep 5',
    'sleep infinity',
    'sleep 1e3',
    'sleep 0x10',
    'sleep -5',
    'sleep 5x',
    'sleep 5#x',
  ])('rejects %j', (command) => {
    expect(plainSleepMs(command)).toBeNull();
  });
});

describe('backgroundTaskTiming start time (timing-module.ac2)', () => {
  it('ends a background launch at launchedAt plus the duration', () => {
    const timing = backgroundTaskTiming(task(), entry({ command: 'sleep 540', run_in_background: true }), launchedMs);
    expect(timing.endsAtMs).toBe(launchedMs + 540_000);
  });

  it('ends a command moved to the background at createdAt plus the duration', () => {
    const timing = backgroundTaskTiming(task(), entry({ command: 'sleep 540' }), launchedMs);
    expect(timing.endsAtMs).toBe(createdMs + 540_000);
  });

  it('falls back to createdAt when launchedAt is missing', () => {
    const timing = backgroundTaskTiming(
      task({ launchedAt: undefined }),
      entry({ command: 'sleep 540', run_in_background: true }),
      launchedMs,
    );
    expect(timing.endsAtMs).toBe(createdMs + 540_000);
  });
});

describe('backgroundTaskTiming remaining time (timing-module.ac3)', () => {
  const timer = entry({ command: 'sleep 540', run_in_background: true });
  const endMs = launchedMs + 540_000;

  it.each([
    [1, '1s left'],
    [0, 'finishing'],
    [-5000, 'finishing'],
  ])('shows %d ms left as %s', (leftMs, expected) => {
    expect(backgroundTaskTiming(task(), timer, endMs - leftMs).text).toBe(expected);
  });

  it('shows no more than the whole duration when the clock is behind the launch', () => {
    expect(backgroundTaskTiming(task(), timer, launchedMs - 3_600_000).text).toBe('9m 0s left');
  });
});

describe('backgroundTaskTiming without a timer (timing-module.ac4)', () => {
  const nowMs = createdMs + 155_000;

  it.each([
    ['no command', entry({ run_in_background: true })],
    ['a cut body', entry({ command: 'sleep 540', run_in_background: true }, { bodyOmitted: true })],
    ['an end past the largest date', entry({ command: 'sleep 99999999999999d', run_in_background: true })],
    ['a build command with a timeout', entry({ command: 'npm run build', timeout: 600_000 })],
  ])('shows the running time for %s', (_name, workEntry) => {
    expect(backgroundTaskTiming(task(), workEntry, nowMs)).toEqual({ text: 'running 2m 35s', endsAtMs: null });
  });

  it('counts from launchedAt when there is no entry', () => {
    expect(backgroundTaskTiming(task(), undefined, launchedMs + 5000)).toEqual({ text: 'running 5s', endsAtMs: null });
  });

  it('shows running alone when there is no start time', () => {
    expect(backgroundTaskTiming(task({ launchedAt: undefined }), undefined, nowMs))
      .toEqual({ text: 'running', endsAtMs: null });
  });
});
