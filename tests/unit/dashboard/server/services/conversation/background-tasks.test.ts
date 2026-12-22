import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  backgroundTaskWireStatus,
  createBackgroundTaskScanner,
  startBackgroundTaskPolling,
  _resetSharedBackgroundPollersForTests,
} from '../../../../../../src/dashboard/server/services/conversation/background-tasks.js';

const UID = 1000;

let tempDir: string;
let sessionFile: string;

function launchLine(opts: {
  toolUseId: string;
  taskId: string;
  outputPath?: string;
  resultText: string;
  at: string;
  forkedFrom?: string;
}): string {
  const record: Record<string, unknown> = {
    type: 'user',
    timestamp: opts.at,
    message: {
      role: 'user',
      content: [{ tool_use_id: opts.toolUseId, type: 'tool_result', content: opts.resultText, is_error: false }],
    },
    toolUseResult: {
      stdout: '',
      stderr: '',
      interrupted: false,
      isImage: false,
      noOutputExpected: false,
      backgroundTaskId: opts.taskId,
      backgroundOutputPath: opts.outputPath ?? `/tmp/claude-1000/proj/uuid1/tasks/${opts.taskId}.output`,
      timedOutAfterMs: 120000,
    },
  };
  if (opts.forkedFrom) record.forkedFrom = opts.forkedFrom;
  return JSON.stringify(record);
}

const TASK_NOTIFICATION_OPEN = '<task-notification>';

function notificationLine(opts: {
  taskId: string;
  toolUseId?: string;
  status: string;
  summary: string;
  at: string;
}): string {
  const text =
    `${TASK_NOTIFICATION_OPEN}\n`
    + `<task-id>${opts.taskId}</task-id>\n`
    + (opts.toolUseId ? `<tool-use-id>${opts.toolUseId}</tool-use-id>\n` : '')
    + `<output-file>/tmp/claude-1000/proj/uuid1/tasks/${opts.taskId}.output</output-file>\n`
    + `<status>${opts.status}</status>\n`
    + `<summary>${opts.summary}</summary>\n`
    + `</task-notification>`;
  return JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: text, timestamp: opts.at });
}

describe('createBackgroundTaskScanner', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'overdeck-background-tasks-'));
    sessionFile = join(tempDir, 'session.jsonl');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('tracks a launch record of each of the three background shapes', async () => {
    const lines = [
      launchLine({
        toolUseId: 'toolu_a',
        taskId: 'task_a',
        resultText: 'Command running in background with ID: task_a',
        at: '2026-12-10T00:00:00.000Z',
      }),
      launchLine({
        toolUseId: 'toolu_b',
        taskId: 'task_b',
        resultText: 'Command did not complete within its 120s timeout and was moved to the background (ID: task_b).',
        at: '2026-12-10T00:00:01.000Z',
      }),
      launchLine({
        toolUseId: 'toolu_c',
        taskId: 'task_c',
        resultText: 'Command was moved to the background (ID: task_c).',
        at: '2026-12-10T00:00:02.000Z',
      }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks, reset } = await scan();

    expect(reset).toBe(false);
    expect(tasks.map((t) => [t.toolUseId, t.taskId, t.status])).toEqual([
      ['toolu_a', 'task_a', 'running'],
      ['toolu_b', 'task_b', 'running'],
      ['toolu_c', 'task_c', 'running'],
    ]);
  });

  it('sets completed/0, failed/143, killed with no exit code, and completed/1 from notifications', async () => {
    const lines = [
      launchLine({ toolUseId: 'toolu_1', taskId: 'task_1', resultText: 'running', at: '2026-12-10T00:00:00.000Z' }),
      launchLine({ toolUseId: 'toolu_2', taskId: 'task_2', resultText: 'running', at: '2026-12-10T00:00:01.000Z' }),
      launchLine({ toolUseId: 'toolu_3', taskId: 'task_3', resultText: 'running', at: '2026-12-10T00:00:02.000Z' }),
      launchLine({ toolUseId: 'toolu_4', taskId: 'task_4', resultText: 'running', at: '2026-12-10T00:00:03.000Z' }),
      notificationLine({
        taskId: 'task_1',
        toolUseId: 'toolu_1',
        status: 'completed',
        summary: 'Background command "npm run typecheck" completed (exit code 0)',
        at: '2026-12-10T00:05:00.000Z',
      }),
      notificationLine({
        taskId: 'task_2',
        toolUseId: 'toolu_2',
        status: 'failed',
        summary: 'Background command "npm test" failed with exit code 143',
        at: '2026-12-10T00:05:01.000Z',
      }),
      notificationLine({
        taskId: 'task_3',
        toolUseId: 'toolu_3',
        status: 'killed',
        summary: 'Background command "npm run lint" was stopped',
        at: '2026-12-10T00:05:02.000Z',
      }),
      notificationLine({
        taskId: 'task_4',
        toolUseId: 'toolu_4',
        status: 'completed',
        summary: 'Background command "grep foo" completed (exit code 1: No matches found)',
        at: '2026-12-10T00:05:03.000Z',
      }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks } = await scan();

    expect(tasks.map((t) => [t.toolUseId, t.status, t.exitCode])).toEqual([
      ['toolu_1', 'completed', 0],
      ['toolu_2', 'failed', 143],
      ['toolu_3', 'killed', undefined],
      ['toolu_4', 'completed', 1],
    ]);
  });

  it('takes the completion exit code from the last match, not one quoted in the command text', async () => {
    const lines = [
      launchLine({ toolUseId: 'toolu_5', taskId: 'task_5', resultText: 'running', at: '2026-12-10T00:00:00.000Z' }),
      notificationLine({
        taskId: 'task_5',
        toolUseId: 'toolu_5',
        status: 'completed',
        summary: 'Background command "echo exit code 99" completed (exit code 0)',
        at: '2026-12-10T00:05:00.000Z',
      }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks } = await scan();

    expect(tasks[0]).toMatchObject({ status: 'completed', exitCode: 0 });
  });

  it('matches a notification carrying only a <task-id>, and a duplicate notification changes nothing', async () => {
    const lines = [
      launchLine({ toolUseId: 'toolu_x', taskId: 'task_x', resultText: 'running', at: '2026-12-10T00:00:00.000Z' }),
      notificationLine({
        taskId: 'task_x',
        status: 'completed',
        summary: 'Background command "echo hi" completed (exit code 0)',
        at: '2026-12-10T00:05:00.000Z',
      }),
      notificationLine({
        taskId: 'task_x',
        status: 'completed',
        summary: 'Background command "echo hi" completed (exit code 0)',
        at: '2026-12-10T00:05:00.000Z',
      }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks } = await scan();

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ toolUseId: 'toolu_x', status: 'completed', exitCode: 0 });
  });

  it('never tracks a launch record with a top-level forkedFrom field', async () => {
    const lines = [
      launchLine({
        toolUseId: 'toolu_forked',
        taskId: 'task_forked',
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
        forkedFrom: 'parent-session-uuid',
      }),
      launchLine({ toolUseId: 'toolu_real', taskId: 'task_real', resultText: 'running', at: '2026-12-10T00:00:01.000Z' }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks } = await scan();

    expect(tasks.map((t) => t.toolUseId)).toEqual(['toolu_real']);
  });

  it('keeps only the newest 20 of 25 launch records', async () => {
    const lines = Array.from({ length: 25 }, (_, i) =>
      launchLine({
        toolUseId: `toolu_${i + 1}`,
        taskId: `task_${i + 1}`,
        resultText: 'running',
        at: `2026-12-10T00:00:${String(i).padStart(2, '0')}.000Z`,
      }));
    await writeFile(sessionFile, `${lines.join('\n')}\n`);

    const scan = createBackgroundTaskScanner(sessionFile);
    const { tasks } = await scan();

    expect(tasks).toHaveLength(20);
    expect(tasks.map((t) => t.toolUseId)).toEqual(Array.from({ length: 20 }, (_, i) => `toolu_${i + 6}`));
  });

  it('does not track a launch record before the scanBytes window', async () => {
    const early = launchLine({ toolUseId: 'toolu_early', taskId: 'task_early', resultText: 'running', at: '2026-12-10T00:00:00.000Z' });
    const padding = 'x'.repeat(1000);
    const late = launchLine({ toolUseId: 'toolu_late', taskId: 'task_late', resultText: 'running', at: '2026-12-10T00:00:01.000Z' });
    await writeFile(sessionFile, `${early}\n${padding}\n${late}\n`);

    const scan = createBackgroundTaskScanner(sessionFile, { scanBytes: late.length + 10 });
    const { tasks } = await scan();

    expect(tasks.map((t) => t.toolUseId)).toEqual(['toolu_late']);
  });

  it('rescans from the window start and drops stale tasks when the transcript shrinks', async () => {
    const first = [
      launchLine({ toolUseId: 'toolu_1', taskId: 'task_1', resultText: 'running', at: '2026-12-10T00:00:00.000Z' }),
      launchLine({ toolUseId: 'toolu_2', taskId: 'task_2', resultText: 'running', at: '2026-12-10T00:00:01.000Z' }),
    ];
    await writeFile(sessionFile, `${first.join('\n')}\n`);
    const scan = createBackgroundTaskScanner(sessionFile);
    const initial = await scan();
    expect(initial.tasks).toHaveLength(2);
    expect(initial.reset).toBe(false);

    const shrunk = [
      launchLine({ toolUseId: 'toolu_3', taskId: 'task_3', resultText: 'running', at: '2026-12-10T00:00:02.000Z' }),
    ];
    await writeFile(sessionFile, `${shrunk.join('\n')}\n`);
    const after = await scan();

    expect(after.reset).toBe(true);
    expect(after.tasks.map((t) => t.toolUseId)).toEqual(['toolu_3']);
  });
});

describe('startBackgroundTaskPolling', () => {
  let outputDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'overdeck-background-poller-'));
    sessionFile = join(tempDir, 'proj', 'uuid1.jsonl');
    await mkdir(join(tempDir, 'proj'), { recursive: true });
    outputDir = join(tempDir, `claude-${UID}`, 'proj', 'uuid1', 'tasks');
    await mkdir(outputDir, { recursive: true });
  });

  afterEach(async () => {
    _resetSharedBackgroundPollersForTests();
    await rm(tempDir, { recursive: true, force: true });
  });

  function outputPathFor(taskId: string): string {
    return join(outputDir, `${taskId}.output`);
  }

  async function writeTranscript(lines: string[]): Promise<void> {
    await writeFile(sessionFile, `${lines.join('\n')}\n`);
  }

  async function appendTranscript(lines: string[]): Promise<void> {
    await appendFile(sessionFile, `${lines.join('\n')}\n`);
  }

  it('emits one event with the task running and its tail', async () => {
    await writeFile(outputPathFor('task_a'), 'line-1');
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_a',
        taskId: 'task_a',
        outputPath: outputPathFor('task_a'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, { roots: [tempDir], uid: UID });
    await poller.refresh();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      kind: 'backgroundTasks',
      tasks: [
        {
          toolUseId: 'toolu_a',
          taskId: 'task_a',
          status: 'running',
          launchedAt: '2026-12-10T00:00:00.000Z',
          tail: 'line-1',
          outputBytes: 6,
          truncated: false,
        },
      ],
    });

    poller.stop();
  });

  it('emits only the changed task when its output grows, and nothing when unchanged', async () => {
    await writeFile(outputPathFor('task_b'), 'line-1');
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_b',
        taskId: 'task_b',
        outputPath: outputPathFor('task_b'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, { roots: [tempDir], uid: UID });
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(1);

    await writeFile(outputPathFor('task_b'), 'line-1\nline-2');
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'backgroundTasks',
      tasks: [
        {
          toolUseId: 'toolu_b',
          taskId: 'task_b',
          status: 'running',
          launchedAt: '2026-12-10T00:00:00.000Z',
          tail: 'line-1\nline-2',
          outputBytes: 13,
          truncated: false,
        },
      ],
    });

    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(2);

    poller.stop();
  });

  it('applies a notification (final status, exit code, final tail) and stops re-reading after', async () => {
    await writeFile(outputPathFor('task_c'), 'line-1');
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_c',
        taskId: 'task_c',
        outputPath: outputPathFor('task_c'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, { roots: [tempDir], uid: UID });
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(1);

    await appendTranscript([
      notificationLine({
        taskId: 'task_c',
        toolUseId: 'toolu_c',
        status: 'failed',
        summary: 'Background command "x" failed with exit code 1',
        at: '2026-12-10T00:05:00.000Z',
      }),
    ]);
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'backgroundTasks',
      tasks: [
        {
          toolUseId: 'toolu_c',
          taskId: 'task_c',
          status: 'failed',
          launchedAt: '2026-12-10T00:00:00.000Z',
          exitCode: 1,
          tail: 'line-1',
          outputBytes: 6,
          truncated: false,
        },
      ],
    });

    await writeFile(outputPathFor('task_c'), 'line-1\nline-2-after-final');
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(2);

    poller.stop();
  });

  it('reads unknown for a task idle past 30 minutes, and outside-session for a refused path', async () => {
    const launchAt = '2020-01-01T00:00:00.000Z';
    await writeFile(outputPathFor('task_idle'), 'line-1');
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_idle',
        taskId: 'task_idle',
        outputPath: outputPathFor('task_idle'),
        resultText: 'running',
        at: launchAt,
      }),
      launchLine({
        toolUseId: 'toolu_bad',
        taskId: 'task_bad',
        outputPath: '/etc/passwd',
        resultText: 'running',
        at: launchAt,
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, {
      roots: [tempDir],
      uid: UID,
      now: () => Date.now() + 31 * 60_000,
    });
    await poller.refresh();

    const event = emit.mock.calls[0]![0] as { tasks: Array<{ toolUseId: string }> };
    const byId = new Map(event.tasks.map((task) => [task.toolUseId, task]));
    expect(byId.get('toolu_idle')).toMatchObject({ status: 'unknown' });
    expect(byId.get('toolu_bad')).toMatchObject({ unavailable: 'outside-session', tail: '', outputBytes: 0 });

    poller.stop();
  });

  it("keeps reporting a completed task's missing output file after its one allowed final read", async () => {
    // No file written at outputPathFor('task_missing'): the output is missing
    // from the first refresh on.
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_missing',
        taskId: 'task_missing',
        outputPath: outputPathFor('task_missing'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
    ]);
    await appendTranscript([
      notificationLine({
        taskId: 'task_missing',
        toolUseId: 'toolu_missing',
        status: 'completed',
        summary: 'Background command "x" completed (exit code 0)',
        at: '2026-12-10T00:05:00.000Z',
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, { roots: [tempDir], uid: UID });
    await poller.refresh();
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'backgroundTasks',
      tasks: [
        {
          toolUseId: 'toolu_missing',
          taskId: 'task_missing',
          status: 'completed',
          launchedAt: '2026-12-10T00:00:00.000Z',
          exitCode: 0,
          tail: '',
          outputBytes: 0,
          truncated: false,
          unavailable: 'missing',
        },
      ],
    });

    // A second refresh takes the "already read its final tail" shortcut and
    // must not drop the unavailable reason it cached on the first read.
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(1);

    poller.stop();
  });

  it('re-sends every tracked task, unchanged ones included, after the transcript shrinks', async () => {
    await writeFile(outputPathFor('task_x'), 'x');
    await writeFile(outputPathFor('task_y'), 'y');
    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_x',
        taskId: 'task_x',
        outputPath: outputPathFor('task_x'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
      launchLine({
        toolUseId: 'toolu_y',
        taskId: 'task_y',
        outputPath: outputPathFor('task_y'),
        resultText: 'running',
        at: '2026-12-10T00:00:01.000Z',
      }),
    ]);

    const emit = vi.fn();
    const poller = await startBackgroundTaskPolling(sessionFile, emit, { roots: [tempDir], uid: UID });
    await poller.refresh();
    expect(emit).toHaveBeenCalledTimes(1);
    expect((emit.mock.calls[0]![0] as { tasks: unknown[] }).tasks).toHaveLength(2);

    await writeTranscript([
      launchLine({
        toolUseId: 'toolu_x',
        taskId: 'task_x',
        outputPath: outputPathFor('task_x'),
        resultText: 'running',
        at: '2026-12-10T00:00:00.000Z',
      }),
    ]);
    await poller.refresh();

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'backgroundTasks',
      tasks: [
        {
          toolUseId: 'toolu_x',
          taskId: 'task_x',
          status: 'running',
          launchedAt: '2026-12-10T00:00:00.000Z',
          tail: 'x',
          outputBytes: 1,
          truncated: false,
        },
      ],
    });

    poller.stop();
  });

  it('resolves before its first scan finishes reading a blocked session file', async () => {
    const fifoPath = join(tempDir, 'blocking-session.jsonl');
    execFileSync('mkfifo', [fifoPath]);

    const emit = vi.fn();
    const startPromise = startBackgroundTaskPolling(fifoPath, emit, { roots: [tempDir], uid: UID });

    const outcome = await Promise.race([
      startPromise.then((): 'resolved' => 'resolved'),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    expect(outcome).toBe('resolved');

    const poller = await startPromise;
    try {
      const writer = await open(fifoPath, 'w');
      await writer.close();
    } finally {
      poller.stop();
    }
  });

  it("stop() clears its interval", async () => {
    vi.useFakeTimers();
    try {
      const before = vi.getTimerCount();
      const poller = await startBackgroundTaskPolling(sessionFile, vi.fn(), { roots: [tempDir], uid: UID });
      await poller.refresh();
      expect(vi.getTimerCount()).toBe(before + 1);
      poller.stop();
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('shared poller (PAN-6440)', () => {
    async function oneTask(): Promise<void> {
      await writeFile(outputPathFor('task_s'), 'line-1');
      await writeTranscript([
        launchLine({
          toolUseId: 'toolu_s',
          taskId: 'task_s',
          outputPath: outputPathFor('task_s'),
          resultText: 'running',
          at: '2026-12-10T00:00:00.000Z',
        }),
      ]);
    }
    const ids = (emit: ReturnType<typeof vi.fn>) =>
      emit.mock.calls.map(([event]) => (event as { tasks: Array<{ toolUseId: string }> }).tasks.map((t) => t.toolUseId));

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('runs one interval for two subscribers and sends the tracked tasks to the joiner', async () => {
      await oneTask();
      const before = vi.getTimerCount();
      const a = vi.fn();
      const b = vi.fn();
      const pa = await startBackgroundTaskPolling(sessionFile, a, { roots: [tempDir], uid: UID });
      await pa.refresh();
      const pb = await startBackgroundTaskPolling(sessionFile, b, { roots: [tempDir], uid: UID });
      await pb.refresh();
      expect(vi.getTimerCount()).toBe(before + 1);
      expect(ids(a)).toEqual([['toolu_s']]);
      expect(ids(b)).toEqual([['toolu_s']]);
      pa.stop();
      pb.stop();
      expect(vi.getTimerCount()).toBe(before);
    });

    it('creates one interval for two subscribers started together', async () => {
      await oneTask();
      const before = vi.getTimerCount();
      const a = vi.fn();
      const b = vi.fn();
      const [pa, pb] = await Promise.all([
        startBackgroundTaskPolling(sessionFile, a, { roots: [tempDir], uid: UID }),
        startBackgroundTaskPolling(sessionFile, b, { roots: [tempDir], uid: UID }),
      ]);
      await pa.refresh();
      expect(vi.getTimerCount()).toBe(before + 1);
      expect(ids(a)).toEqual([['toolu_s']]);
      expect(ids(b)).toEqual([['toolu_s']]);
      pa.stop();
      pb.stop();
    });

    it('resends on forceReplay to that subscriber only', async () => {
      await oneTask();
      const a = vi.fn();
      const b = vi.fn();
      const pa = await startBackgroundTaskPolling(sessionFile, a, { roots: [tempDir], uid: UID });
      const pb = await startBackgroundTaskPolling(sessionFile, b, { roots: [tempDir], uid: UID });
      await pa.refresh();
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(1);
      await pb.forceReplay();
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(2);
      pa.stop();
      pb.stop();
    });
  });
});

describe('backgroundTaskWireStatus', () => {
  const launchedAt = Date.parse('2026-12-10T00:00:00.000Z');

  it('reads running for a running task quiet 29 minutes', () => {
    const now = launchedAt + 29 * 60_000;
    expect(backgroundTaskWireStatus({ status: 'running', launchedAt }, -1, now)).toBe('running');
  });

  it('reads unknown for a running task quiet 31 minutes', () => {
    const now = launchedAt + 31 * 60_000;
    expect(backgroundTaskWireStatus({ status: 'running', launchedAt }, -1, now)).toBe('unknown');
  });

  it('reads running when the output mtime is recent though the launch is old', () => {
    const mtimeMs = launchedAt + 40 * 60_000;
    const now = mtimeMs + 5 * 60_000;
    expect(backgroundTaskWireStatus({ status: 'running', launchedAt }, mtimeMs, now)).toBe('running');
  });

  it('reads unknown for unknown-status regardless of timing', () => {
    expect(backgroundTaskWireStatus({ status: 'unknown-status', launchedAt }, -1, launchedAt)).toBe('unknown');
  });

  it.each(['completed', 'failed', 'killed'] as const)('passes %s through unchanged', (status) => {
    expect(backgroundTaskWireStatus({ status, launchedAt }, -1, launchedAt + 999 * 60_000)).toBe(status);
  });
});
