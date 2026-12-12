import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import {
  DASHBOARD_SESSION_COOKIE,
  _resetDashboardSessionTokenForTests,
  dashboardSessionCookieHeader,
} from '../dashboard-auth.js';
import { uatStackActionRouteLayer } from '../workspaces/uat-stack-actions.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const childProcess = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  existsSync: vi.fn(() => true),
  resolveProjectFromIssueSync: vi.fn(() => null),
  getProjectSync: vi.fn(() => null),
  getProjectPath: vi.fn(() => '/project'),
  composeProjectNameForWorkspace: vi.fn(() => 'overdeck-feature-pan-1'),
  requestWorkspaceWake: vi.fn(),
  execFileAsync: vi.fn(async () => ({ stdout: '', stderr: '' })),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function execFile(): never {
    throw new Error('execFile is only called through promisify in uat-stack-actions.ts');
  }
  (execFile as unknown as Record<symbol, unknown>)[kCustom] = (...args: unknown[]) => mocks.execFileAsync(...args);
  return {
    ...actual,
    spawn: childProcess.spawn,
    execFile,
  };
});

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: mocks.existsSync,
}));

vi.mock('../../../../lib/activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  getProjectSync: mocks.getProjectSync,
}));

vi.mock('../workspaces.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspaces.js')>()),
  getProjectPath: mocks.getProjectPath,
}));

vi.mock('../../../../lib/workspace/rebuild-stack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/workspace/rebuild-stack.js')>()),
  composeProjectNameForWorkspace: mocks.composeProjectNameForWorkspace,
}));

vi.mock('../workspace-wake.js', () => ({
  requestWorkspaceWake: mocks.requestWorkspaceWake,
}));

interface RouteResult {
  status: number;
  body: unknown;
}

async function requestUatStackRoute(path: string, init: RequestInit = {}): Promise<RouteResult> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(uatStackActionRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

function sessionCookie(): string {
  return dashboardSessionCookieHeader().split(';')[0] ?? `${DASHBOARD_SESSION_COOKIE}=`;
}

describe('UAT stack action route auth', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-dashboard-token';
    process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = 'test-csrf-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    childProcess.spawn.mockReset();
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  it('rejects stack log reads without dashboard auth', async () => {
    await expect(requestUatStackRoute('/api/workspaces/PAN-1894/stack-logs')).resolves.toEqual({
      status: 401,
      body: { error: 'unauthorized' },
    });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('rejects stack mutations without dashboard auth before spawning docker', async () => {
    await expect(requestUatStackRoute('/api/workspaces/PAN-1894/stack/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).resolves.toEqual({
      status: 401,
      body: { error: 'unauthorized' },
    });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('rejects cookie-authenticated stack mutations without a CSRF token before spawning docker', async () => {
    await expect(requestUatStackRoute('/api/workspaces/PAN-1894/stack/restart', {
      method: 'POST',
      headers: {
        cookie: sessionCookie(),
        'content-type': 'application/json',
      },
      body: '{}',
    })).resolves.toEqual({
      status: 403,
      body: { error: 'Invalid CSRF token' },
    });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('rejects cookie-authenticated reap mutations without a CSRF token before teardown', async () => {
    await expect(requestUatStackRoute('/api/workspaces/PAN-1894/reap', {
      method: 'POST',
      headers: {
        cookie: sessionCookie(),
        'content-type': 'application/json',
      },
      body: '{}',
    })).resolves.toEqual({
      status: 403,
      body: { error: 'Invalid CSRF token' },
    });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });
});

describe('POST /api/workspaces/:issueId/stack/start (PAN-6449)', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-dashboard-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    childProcess.spawn.mockReset();
    mocks.existsSync.mockReturnValue(true);
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);
    mocks.getProjectSync.mockReturnValue(null);
    mocks.getProjectPath.mockReturnValue('/project');
    mocks.composeProjectNameForWorkspace.mockReturnValue('overdeck-feature-pan-1');
    mocks.requestWorkspaceWake.mockReset();
    mocks.emitActivityEntry.mockReset();
    mocks.execFileAsync.mockReset();
    mocks.execFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  function startStack() {
    return requestUatStackRoute('/api/workspaces/PAN-1/stack/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': 'test-dashboard-token' },
      body: '{}',
    });
  }

  it('ac2: answers 200 with an activityId and wakes with ui via { fresh: true }', async () => {
    mocks.requestWorkspaceWake.mockResolvedValue({ state: 'started', message: 'ok', appUrl: null, started: [], alreadyRunning: [], issueId: 'PAN-1' });

    const reply = await startStack();

    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ success: true, activityId: expect.any(String) });
    await vi.waitFor(() => {
      expect(mocks.requestWorkspaceWake).toHaveBeenCalledExactlyOnceWith('PAN-1', 'dashboard', { fresh: true });
    });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('ac3: a failed or no-stack wake status records the background activity as failed', async () => {
    mocks.requestWorkspaceWake.mockResolvedValue({ state: 'failed', message: 'boom', appUrl: null, started: [], alreadyRunning: [], issueId: 'PAN-1', error: 'boom' });

    await startStack();

    await vi.waitFor(() => {
      expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('failed'),
      }));
    });
  });

  it('review fix (NFR-3): restarts the project\'s own existing containers — non-wakeable services included — before waking', async () => {
    mocks.requestWorkspaceWake.mockResolvedValue({ state: 'started', message: 'ok', appUrl: null, started: [], alreadyRunning: [], issueId: 'PAN-1' });

    await startStack();

    await vi.waitFor(() => {
      expect(mocks.requestWorkspaceWake).toHaveBeenCalled();
    });
    expect(mocks.execFileAsync).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['compose', '-p', 'overdeck-feature-pan-1', '--profile', 'ui', 'start']),
      expect.anything(),
    );
    const startCallIndex = mocks.execFileAsync.mock.calls.findIndex(([, args]) => Array.isArray(args) && args.includes('start'));
    const wakeCallOrder = mocks.requestWorkspaceWake.mock.invocationCallOrder[0]!;
    expect(mocks.execFileAsync.mock.invocationCallOrder[startCallIndex]).toBeLessThan(wakeCallOrder);
  });

  it('review fix (NFR-3): a failed restart of existing containers still proceeds to wake', async () => {
    mocks.execFileAsync.mockRejectedValue(new Error('no containers to start'));
    mocks.requestWorkspaceWake.mockResolvedValue({ state: 'started', message: 'ok', appUrl: null, started: [], alreadyRunning: [], issueId: 'PAN-1' });

    const reply = await startStack();

    expect(reply.status).toBe(200);
    await vi.waitFor(() => {
      expect(mocks.requestWorkspaceWake).toHaveBeenCalledExactlyOnceWith('PAN-1', 'dashboard', { fresh: true });
    });
  });
});
