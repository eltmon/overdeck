import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _backgroundTaskCountCacheSizeForTests,
  _resetBackgroundTaskCountsForTests,
  countRunningBackgroundTasks,
} from '../../../../../../src/dashboard/server/services/conversation/background-task-count.js';

const UID = 1000;

let tempDir: string;
let outputDir: string;

function launchLine(opts: { toolUseId: string; taskId: string; outputPath: string; at: string }): string {
  return JSON.stringify({
    type: 'user',
    timestamp: opts.at,
    message: {
      role: 'user',
      content: [{ tool_use_id: opts.toolUseId, type: 'tool_result', content: 'running', is_error: false }],
    },
    toolUseResult: {
      stdout: '',
      stderr: '',
      interrupted: false,
      isImage: false,
      noOutputExpected: false,
      backgroundTaskId: opts.taskId,
      backgroundOutputPath: opts.outputPath,
      timedOutAfterMs: 120000,
    },
  });
}

const TASK_NOTIFICATION_OPEN = '<task-notification>';

function notificationLine(opts: { taskId: string; toolUseId: string; status: string; at: string }): string {
  const text =
    `${TASK_NOTIFICATION_OPEN}\n`
    + `<task-id>${opts.taskId}</task-id>\n`
    + `<tool-use-id>${opts.toolUseId}</tool-use-id>\n`
    + `<output-file>${outputDir}/${opts.taskId}.output</output-file>\n`
    + `<status>${opts.status}</status>\n`
    + `<summary>Background command "x" ${opts.status}</summary>\n`
    + `</task-notification>`;
  return JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: text, timestamp: opts.at });
}

function sessionFileFor(dir: string, uuid: string): string {
  return join(dir, 'proj', `${uuid}.jsonl`);
}

function outputDirFor(dir: string, uuid: string): string {
  return join(dir, `claude-${UID}`, 'proj', uuid, 'tasks');
}

async function makeSession(uuid: string): Promise<{ sessionFile: string; outputDir: string }> {
  const sessionFile = sessionFileFor(tempDir, uuid);
  await mkdir(join(tempDir, 'proj'), { recursive: true });
  const dir = outputDirFor(tempDir, uuid);
  await mkdir(dir, { recursive: true });
  return { sessionFile, outputDir: dir };
}

describe('countRunningBackgroundTasks', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'overdeck-background-count-'));
    const session = await makeSession('uuid1');
    outputDir = session.outputDir;
    _resetBackgroundTaskCountsForTests();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('counts an unnotified launch as 1, then 0 after its notification arrives', async () => {
    const sessionFile = sessionFileFor(tempDir, 'uuid1');
    const taskId = 'task_a';
    const outputPath = join(outputDir, `${taskId}.output`);
    await writeFile(outputPath, 'line-1');
    await writeFile(
      sessionFile,
      `${launchLine({ toolUseId: 'toolu_a', taskId, outputPath, at: '2026-12-10T00:00:00.000Z' })}\n`,
    );

    const count1 = await countRunningBackgroundTasks(sessionFile, { roots: [tempDir], uid: UID });
    expect(count1).toBe(1);

    await appendFile(
      sessionFile,
      `${notificationLine({ taskId, toolUseId: 'toolu_a', status: 'completed', at: '2026-12-10T00:05:00.000Z' })}\n`,
    );

    const count2 = await countRunningBackgroundTasks(sessionFile, { roots: [tempDir], uid: UID });
    expect(count2).toBe(0);
  });

  it('counts a launch quiet for 31 minutes as 0', async () => {
    const sessionFile = sessionFileFor(tempDir, 'uuid1');
    const taskId = 'task_idle';
    const outputPath = join(outputDir, `${taskId}.output`);
    const launchAt = Date.parse('2026-12-10T00:00:00.000Z');
    await writeFile(
      sessionFile,
      `${launchLine({ toolUseId: 'toolu_idle', taskId, outputPath, at: new Date(launchAt).toISOString() })}\n`,
    );

    const count = await countRunningBackgroundTasks(sessionFile, {
      roots: [tempDir],
      uid: UID,
      now: () => launchAt + 31 * 60_000,
    });
    expect(count).toBe(0);
  });

  it('resolves 0 for a missing transcript', async () => {
    const missing = join(tempDir, 'proj', 'does-not-exist.jsonl');
    const count = await countRunningBackgroundTasks(missing, { roots: [tempDir], uid: UID });
    expect(count).toBe(0);
  });

  it('resolves the same count for two concurrent calls on one transcript', async () => {
    const sessionFile = sessionFileFor(tempDir, 'uuid1');
    const taskId = 'task_b';
    const outputPath = join(outputDir, `${taskId}.output`);
    await writeFile(outputPath, 'line-1');
    await writeFile(
      sessionFile,
      `${launchLine({ toolUseId: 'toolu_b', taskId, outputPath, at: '2026-12-10T00:00:00.000Z' })}\n`,
    );

    const [a, b] = await Promise.all([
      countRunningBackgroundTasks(sessionFile, { roots: [tempDir], uid: UID }),
      countRunningBackgroundTasks(sessionFile, { roots: [tempDir], uid: UID }),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(1);
  });

  it('caps the LRU at 64 distinct transcripts', async () => {
    for (let i = 0; i < 65; i += 1) {
      const uuid = `uuid-${i}`;
      const { sessionFile } = await makeSession(uuid);
      await writeFile(sessionFile, '\n');
      await countRunningBackgroundTasks(sessionFile, { roots: [tempDir], uid: UID });
    }
    expect(_backgroundTaskCountCacheSizeForTests()).toBe(64);
  });
});
