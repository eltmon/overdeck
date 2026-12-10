import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openTaskOutput,
  resolveTaskOutputPath,
} from '../../../../../../src/dashboard/server/services/conversation/task-output-path.js';

const UID = 1000;
const PROJECT = 'proj';
const SESSION_UUID = 'uuid1';
const TASK_ID = 'bab12';

let root: string;
let sessionFile: string;

function tasksDirFor(base: string, project = PROJECT, sessionUuid = SESSION_UUID): string {
  return join(base, `claude-${UID}`, project, sessionUuid, 'tasks');
}

describe('resolveTaskOutputPath', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'overdeck-task-output-path-'));
    sessionFile = join(root, 'sessions', PROJECT, `${SESSION_UUID}.jsonl`);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('accepts the built path under a temp root', () => {
    const expected = join(tasksDirFor(root), `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, expected, TASK_ID, { roots: [root], uid: UID })).toEqual({
      path: expected,
      root: resolve(root),
    });
  });

  it("refuses a path in another session's directory", () => {
    const otherSession = join(tasksDirFor(root, PROJECT, 'uuid2'), `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, otherSession, TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });

  it("refuses another project's directory", () => {
    const otherProject = join(tasksDirFor(root, 'other-proj'), `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, otherProject, TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });

  it('refuses /etc/passwd', () => {
    expect(resolveTaskOutputPath(sessionFile, '/etc/passwd', TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });

  it('refuses a relative path', () => {
    const relativeCandidate = join('claude-1000', PROJECT, SESSION_UUID, 'tasks', `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, relativeCandidate, TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });

  it("refuses a '..' path that resolves elsewhere", () => {
    const traversal = join(tasksDirFor(root), '..', '..', 'escaped', `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, traversal, TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });

  it("refuses a task id containing '/'", () => {
    const expected = join(tasksDirFor(root), `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, expected, 'ba/b12', { roots: [root], uid: UID })).toBeNull();
  });

  it("refuses a task id containing '.'", () => {
    const expected = join(tasksDirFor(root), `${TASK_ID}.output`);
    expect(resolveTaskOutputPath(sessionFile, expected, 'bab.12', { roots: [root], uid: UID })).toBeNull();
  });

  it('refuses a name that is not `<taskId>.output`', () => {
    const wrongSuffix = join(tasksDirFor(root), `${TASK_ID}.log`);
    expect(resolveTaskOutputPath(sessionFile, wrongSuffix, TASK_ID, { roots: [root], uid: UID })).toBeNull();
  });
});

describe('openTaskOutput', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'overdeck-task-output-open-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads a regular file', async () => {
    const tasksDir = tasksDirFor(root);
    await mkdir(tasksDir, { recursive: true });
    const path = join(tasksDir, `${TASK_ID}.output`);
    await writeFile(path, 'hello world');

    const result = await openTaskOutput(path, root);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.size).toBe('hello world'.length);
      await result.handle.close();
    }
  });

  it('reports missing for an absent file', async () => {
    const tasksDir = tasksDirFor(root);
    await mkdir(tasksDir, { recursive: true });
    const path = join(tasksDir, `${TASK_ID}.output`);

    await expect(openTaskOutput(path, root)).resolves.toEqual({ kind: 'unavailable', reason: 'missing' });
  });

  it('reports outside-session for a symlink at the built path', async () => {
    const tasksDir = tasksDirFor(root);
    await mkdir(tasksDir, { recursive: true });
    const targetPath = join(root, 'elsewhere.output');
    await writeFile(targetPath, 'SOMEONE ELSE');
    const path = join(tasksDir, `${TASK_ID}.output`);
    await symlink(targetPath, path);

    await expect(openTaskOutput(path, root)).resolves.toEqual({ kind: 'unavailable', reason: 'outside-session' });
  });

  it("reports outside-session for a tasks directory symlinked to another session's tasks directory, and never returns its data", async () => {
    const otherTasksDir = tasksDirFor(root, PROJECT, 'uuid-other');
    await mkdir(otherTasksDir, { recursive: true });
    await writeFile(join(otherTasksDir, `${TASK_ID}.output`), 'OTHER SESSION DATA');

    const tasksDir = tasksDirFor(root);
    await mkdir(join(root, `claude-${UID}`, PROJECT, SESSION_UUID), { recursive: true });
    await symlink(otherTasksDir, tasksDir);
    const path = join(tasksDir, `${TASK_ID}.output`);

    const result = await openTaskOutput(path, root);
    expect(result).toEqual({ kind: 'unavailable', reason: 'outside-session' });
  });

  it('reports outside-session for a FIFO at the built path without blocking', async () => {
    const tasksDir = tasksDirFor(root);
    await mkdir(tasksDir, { recursive: true });
    const path = join(tasksDir, `${TASK_ID}.output`);
    execFileSync('mkfifo', [path]);

    await expect(openTaskOutput(path, root)).resolves.toEqual({ kind: 'unavailable', reason: 'outside-session' });
  });
});
