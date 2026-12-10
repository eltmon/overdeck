import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBackgroundTaskScanner } from '../../../../../../src/dashboard/server/services/conversation/background-tasks.js';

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
