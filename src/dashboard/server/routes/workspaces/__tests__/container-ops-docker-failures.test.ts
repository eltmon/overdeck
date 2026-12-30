/**
 * PAN-7968: a failed Docker command reaches its fallback in the container routes
 * instead of becoming a defect that answers 500 with the raw command error.
 */
import { Effect, Fiber } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  spawn: vi.fn(),
  existsSync: vi.fn(),
  reserveDiskFloor: vi.fn(),
  issueProjectConfig: vi.fn(),
  getDatabaseProvisioner: vi.fn(),
  repairMigrations: vi.fn(),
}));

vi.mock('node:child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function exec() {
    throw new Error('exec is only called through promisify');
  }
  (exec as any)[kCustom] = (...args: unknown[]) => mocks.exec(...args);
  return { exec, spawn: mocks.spawn, execFile: vi.fn() };
});

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: mocks.existsSync,
}));

vi.mock('../../workspaces.js', () => ({
  appendActivityOutput: vi.fn(),
  logActivity: vi.fn(),
  requireTrustedMutationOrigin: vi.fn(() => null),
  updateActivity: vi.fn(),
}));

vi.mock('../../../../../lib/compose-project-name.js', () => ({ composeProjectName: async () => 'proj' }));
vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/project' }));
vi.mock('../../../../../lib/issue-project-path.js', () => ({
  issueProjectPath: vi.fn(() => '/project'),
  issueProjectConfig: mocks.issueProjectConfig,
}));
vi.mock('../../../../../lib/projects.js', () => ({
  extractTeamPrefix: vi.fn(),
  getProjectSync: vi.fn(() => null),
  listProjectsSync: vi.fn(() => []),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

vi.mock('../../../../../lib/memory/cli.js', () => ({ generateDailySummary: vi.fn() }));
vi.mock('../../../../../lib/db-provisioners/index.js', () => ({
  DatabaseProvisionerError: class extends Error {},
  getDatabaseProvisioner: mocks.getDatabaseProvisioner,
}));

vi.mock('../../../../../lib/disk-floor.js', () => ({
  reserveDiskFloor: mocks.reserveDiskFloor,
}));

vi.mock('../../../../../lib/workspace/disk-cost.js', () => ({
  SEED_STACK_DISK_COST_BYTES: 2_000,
  estimateWorkspaceDiskCost: vi.fn(),
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));

import { containerOpsRouteLayer } from '../container-ops.js';

const DOCKER_DOWN = 'Docker is not running. Start Docker Desktop first.';

function post(path: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'POST' }));
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(containerOpsRouteLayer), (app) => app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    )),
  );
}

async function send(path: string): Promise<{ status: number; body: any }> {
  const response = await Effect.runPromise(post(path));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const action = (containerName: string, verb = 'start') =>
  `/api/workspaces/PAN-1/containers/${containerName}/${verb}`;

const commands = (): string[] => mocks.exec.mock.calls.map(([command]) => command as string);

/** The service commands the route ran, as `<action> <service>`. */
const serviceCommands = (): string[] =>
  commands().flatMap((command) => command.match(/ (?:start|stop|restart) \S+$/)?.[0].trim() ?? []);

/** Exec answers by command text; `fail` names the commands that reject. */
function answerExec(fail: Record<string, string> = {}) {
  mocks.exec.mockImplementation(async (command: string) => {
    for (const [part, message] of Object.entries(fail)) {
      if (command.includes(part)) throw new Error(message);
    }
    return { stdout: '', stderr: '' };
  });
}

/** A promise the test settles itself, to hold a command or a repair open. */
function openPromise() {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_resolve, rejectPromise) => { reject = rejectPromise; });
  return { promise, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  answerExec();
  // infra/new-feature, the workspace and its compose file exist for the action
  // route; containerize needs the workspace to be absent.
  mocks.existsSync.mockImplementation((path: string) => !path.endsWith('.devcontainer'));
  mocks.issueProjectConfig.mockReturnValue({ path: '/project', workspace: { database: { name: 'app' } } });
  mocks.repairMigrations.mockResolvedValue({ repaired: false });
  mocks.getDatabaseProvisioner.mockReturnValue({ repairMigrations: mocks.repairMigrations });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('container routes when Docker is down (PAN-7968)', () => {
  it.each([
    ['containerize', '/api/workspaces/PAN-1/containerize'],
    ['a container action', action('frontend')],
  ])('answers 400 when docker info fails: %s', async (_name, path) => {
    answerExec({ 'docker info': 'Command failed: docker info' });

    const { status, body } = await send(path);

    expect(status).toBe(400);
    expect(body).toEqual({ error: DOCKER_DOWN });
    expect(mocks.reserveDiskFloor).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(commands().filter((command) => command.includes('docker compose'))).toEqual([]);
  });
});

describe('migration repair before an api start (PAN-7968)', () => {
  it('warns and still starts the api when the repair rejects', async () => {
    mocks.repairMigrations.mockRejectedValue(new Error('flyway history is unreadable'));

    const { status } = await send(action('api'));

    expect(status).toBe(200);
    expect(warn.mock.calls).toEqual([
      ['[container-control] migration pre-check failed (non-fatal): flyway history is unreadable'],
    ]);
    expect(serviceCommands()).toEqual(['start api']);
  });

  it('a missing database name is an error, not a warning', async () => {
    mocks.issueProjectConfig.mockReturnValue({ path: '/project', workspace: { database: {} } });

    const { status } = await send(action('api'));

    expect(status).toBe(500);
    expect(warn).not.toHaveBeenCalled();
    expect(serviceCommands()).toEqual([]);
  });
});

describe('service name aliases (PAN-7968)', () => {
  it('tries the second service name', async () => {
    answerExec({ ' start fe': 'no such service: fe' });

    const { status } = await send(action('frontend'));

    expect(status).toBe(200);
    expect(serviceCommands()).toEqual(['start fe', 'start frontend']);
  });

  it('answers with the last error', async () => {
    answerExec({
      ' start fe': 'no such service: fe',
      ' start frontend': 'port 5173 is already allocated',
    });

    const { status, body } = await send(action('frontend'));

    expect(status).toBe(500);
    expect(body.error).toBe('Failed to start frontend: port 5173 is already allocated');
  });
});

describe('an interrupted request makes no further attempt (PAN-7968)', () => {
  it('runs no further service command', async () => {
    const open = openPromise();
    mocks.exec.mockImplementation((command: string) =>
      command.endsWith(' start fe') ? open.promise : Promise.resolve({ stdout: '', stderr: '' }));

    const fiber = Effect.runFork(post(action('frontend')));
    await eventually(() => expect(serviceCommands()).toEqual(['start fe']));
    await Effect.runPromise(Fiber.interrupt(fiber));
    open.reject(new Error('command failed after the interrupt'));
    await flush();

    expect(serviceCommands()).toEqual(['start fe']);
  });

  it('emits no repair warning and starts nothing', async () => {
    const open = openPromise();
    mocks.repairMigrations.mockReturnValue(open.promise);

    const fiber = Effect.runFork(post(action('api')));
    await eventually(() => expect(mocks.repairMigrations).toHaveBeenCalled());
    await Effect.runPromise(Fiber.interrupt(fiber));
    open.reject(new Error('repair failed after the interrupt'));
    await flush();

    expect(serviceCommands()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
