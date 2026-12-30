import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { _setSetupInstallerForTests, prereqsRouteLayer } from '../prereqs.js';
import { createSetupInstaller, defaultSetupInstallRunners, type SetupInstallerDeps } from '../../../../lib/setup-installer.js';
import * as herdr from '../../../../lib/herdr-setup/ensure.js';
import { parseHerdrStatus } from '../../../../lib/herdr-setup/status.js';
import { STATUS_RUNNING_JSON } from '../../../../../tests/unit/lib/herdr-setup/fixtures.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const STARTED = '2026-12-15T10:00:00.000Z';
const RUNNING = { block: null, job: { state: 'running', trigger: 'button', startedAt: STARTED, detail: null, missing: null } };
const IDLE = { block: null, job: { state: 'idle' } };

/** The real job rules on a macOS host, with installs that never end. */
function useInstaller(overrides: Partial<SetupInstallerDeps> = {}) {
  const never = () => vi.fn(() => new Promise<void>(() => {}));
  const run = { tools: never(), herdr: never(), tmux: never(), gh: never(), socat: never() };
  _setSetupInstallerForTests(
    createSetupInstaller({
      platform: 'darwin',
      run,
      missing: async () => null,
      isLowData: () => false,
      onSettled: () => undefined,
      now: () => Date.parse(STARTED),
      warn: () => undefined,
      ...overrides,
    }),
  );
  return run;
}

async function call(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers } }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(prereqsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

function resetAuth() {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
}

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  resetAuth();
});

afterEach(() => {
  vi.restoreAllMocks();
  _setSetupInstallerForTests(null);
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  resetAuth();
});

describe('GET /api/prereqs/installs (PAN-6557)', () => {
  it('answers the status of every target, ahead of /api/prereqs/:feature', async () => {
    useInstaller();
    expect(await call('GET', '/api/prereqs/installs')).toEqual({
      status: 200,
      body: { starting: true, targets: { tools: IDLE, herdr: IDLE, tmux: IDLE, gh: IDLE, socat: { block: 'unsupported-platform', job: { state: 'idle' } } } },
    });
  });
});

describe('POST /api/prereqs/installs/:target (PAN-6557)', () => {
  it.each(['running', 'unknown'])('accepts setup without updating Herdr when server status is %s', async (status) => {
    // Keep the real runner and its update policy. Replace only the host operations.
    const ensure = herdr.ensureHerdr;
    const updateBinary = vi.fn(async () => {});
    const fetchLatest = vi.fn(async () => '0.10.0');
    vi.spyOn(herdr, 'ensureHerdr').mockImplementation((options) => ensure({
      ...options,
      deps: {
        env: {},
        selection: async () => ({ backend: 'herdr', source: 'default', diagnostic: 'default' }),
        probe: async () => ({
          binary: '/bin/herdr', session: 'overdeck', socket: '/herdr.sock', socketExists: true, available: true,
        }),
        readVersion: async () => '0.9.1',
        readStatus: async () => status === 'running' ? parseHerdrStatus(STATUS_RUNNING_JSON) : null,
        fetchLatest,
        updateBinary,
        ensureChannel: async () => 'stable',
        ensureConfig: async () => ({ changed: false, path: '/config.toml' }),
        ensureServer: async () => ({ running: true, managedBy: 'already-running', unit: 'overdeck-herdr.service' }),
        ensureIntegrations: async () => ({ installed: [], already: [], skipped: [] }),
      },
    }));
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => { finish = resolve; });
    useInstaller({ run: defaultSetupInstallRunners(), onSettled: finish });
    expect((await call('POST', '/api/prereqs/installs/herdr', AUTHED)).status).toBe(202);
    await settled;
    expect((await call('GET', '/api/prereqs/installs')).body).toMatchObject({
      targets: { herdr: { job: { state: 'succeeded' } } },
    });
    expect(fetchLatest).toHaveBeenCalledOnce();
    expect(updateBinary).not.toHaveBeenCalled();
  });

  it('starts a job, and a second request answers the same job', async () => {
    const run = useInstaller();
    expect(await call('POST', '/api/prereqs/installs/herdr', AUTHED)).toEqual({ status: 202, body: RUNNING });
    expect(await call('POST', '/api/prereqs/installs/herdr', AUTHED)).toEqual({ status: 202, body: RUNNING });
    expect(run.herdr).toHaveBeenCalledTimes(1);
  });

  it('refuses an unauthenticated request and starts nothing', async () => {
    const run = useInstaller();
    expect((await call('POST', '/api/prereqs/installs/herdr')).status).toBe(401);
    expect(run.herdr).not.toHaveBeenCalled();
  });

  it('answers 400 for an unknown target', async () => {
    useInstaller();
    const res = await call('POST', '/api/prereqs/installs/docker', AUTHED);
    expect(res).toEqual({ status: 400, body: { error: 'Unknown install target: docker' } });
  });

  it('answers 409 with the block for a target it cannot install here', async () => {
    const run = useInstaller({ platform: 'win32' });
    const res = await call('POST', '/api/prereqs/installs/tmux', AUTHED);
    expect(res).toEqual({ status: 409, body: { error: 'not_installable', block: 'unsupported-platform' } });
    expect(run.tmux).not.toHaveBeenCalled();
  });
});
