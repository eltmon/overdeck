/**
 * PAN-7968: POST /api/issues/:issueId/start answers 400 when Docker is down and
 * starts the stack when the optional Flyway check fails.
 */
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Fiber } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  composeProjectName: vi.fn(async () => 'proj'),
  exec: vi.fn(),
  spawn: vi.fn(),
  requireIssueProjectPath: vi.fn(),
  issueProjectConfig: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function exec() {
    throw new Error('exec is only called through promisify');
  }
  (exec as any)[kCustom] = (...args: unknown[]) => mocks.exec(...args);
  return { ...(await importOriginal<typeof import('node:child_process')>()), exec, spawn: mocks.spawn };
});

vi.mock('../../../../lib/compose-project-name.js', () => ({ composeProjectName: mocks.composeProjectName }));
vi.mock('../../../../lib/issue-home.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/issue-home.js')>()),
  requireIssueProjectPath: mocks.requireIssueProjectPath,
}));
vi.mock('../../../../lib/issue-project-path.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/issue-project-path.js')>()),
  issueProjectConfig: mocks.issueProjectConfig,
}));

import { workspacesRouteLayer } from '../workspaces.js';

let projectPath: string;
let workspacePath: string;

function startRequest() {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/PAN-1/start', { method: 'POST' }));
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(workspacesRouteLayer), (app) => app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    )),
  );
}

async function start(): Promise<{ status: number; body: any }> {
  const response = await Effect.runPromise(startRequest() as Effect.Effect<any, unknown>);
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const commands = (): string[] => mocks.exec.mock.calls.map(([command]) => command as string);

let log: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  projectPath = await mkdtemp(join(tmpdir(), 'pan-7968-start-'));
  workspacePath = join(projectPath, 'workspaces', 'feature-pan-1');
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(workspacePath, 'dev'), '#!/bin/sh\n');
  await writeFile(join(workspacePath, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(projectPath, 'zzz-flyway-workspace-baseline.sql'), '-- baseline\n');
});

afterAll(async () => {
  await rm(projectPath, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.requireIssueProjectPath.mockReturnValue(projectPath);
  mocks.issueProjectConfig.mockReturnValue({
    path: projectPath,
    workspace: { database: { seed_file: 'seed.sql', migrations: { type: 'flyway' } } },
  });
  mocks.exec.mockResolvedValue({ stdout: '', stderr: '' });
  mocks.spawn.mockImplementation(() =>
    Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/issues/:issueId/start with a failing Docker command (PAN-7968)', () => {
  it('answers 400 when docker info fails', async () => {
    mocks.exec.mockRejectedValue(new Error('Command failed: docker info'));

    const { status, body } = await start();

    expect(status).toBe(400);
    expect(body).toEqual({ error: 'Docker is not running. Start Docker Desktop first.' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('starts the stack when the Flyway check fails', async () => {
    mocks.exec.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.composeProjectName.mockRejectedValueOnce(new Error('compose file is invalid'));

    const { status } = await start();

    expect(status).toBe(200);
    expect(log).toHaveBeenCalledWith('[workspace/start] Pre-start Flyway check skipped: compose file is invalid');
    expect(mocks.spawn).toHaveBeenCalledWith('./dev', ['all'], expect.objectContaining({ cwd: workspacePath }));
  });

  it('starts the stack when the Flyway repair fails', async () => {
    // No flyway_schema_history rows, so the repair loads the baseline, and that fails.
    mocks.exec.mockImplementation(async (command: string) => {
      if (command.startsWith('docker exec -i ')) throw new Error('baseline did not load');
      return { stdout: '0\n', stderr: '' };
    });

    const { status } = await start();

    expect(status).toBe(200);
    expect(log).toHaveBeenCalledWith('[workspace/start] Pre-start Flyway check skipped: baseline did not load');
    expect(mocks.spawn).toHaveBeenCalledWith('./dev', ['all'], expect.objectContaining({ cwd: workspacePath }));
  });

  it('an interrupted request does not start the stack', async () => {
    let reject!: (error: Error) => void;
    mocks.exec.mockReturnValue(new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));

    const fiber = Effect.runFork(startRequest() as Effect.Effect<any, unknown>);
    await eventually(() => expect(commands()).toEqual(['docker info >/dev/null 2>&1']));
    await Effect.runPromise(Fiber.interrupt(fiber));
    reject(new Error('docker info failed after the interrupt'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(commands()).toEqual(['docker info >/dev/null 2>&1']);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
