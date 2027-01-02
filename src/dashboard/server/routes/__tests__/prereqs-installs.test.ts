import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

const terminal = vi.hoisted(() => ({ commands: [] as string[], binaries: {} as Record<string, string | null> }));
vi.mock('../../../../lib/tmux.js', async (original) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await original<typeof import('../../../../lib/tmux.js')>()),
    createSession: (_name: string, _cwd: string, command: string) => E.sync(() => { terminal.commands.push(command); }),
  };
});
vi.mock('../../../../lib/harness-binary.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/harness-binary.js')>()),
  resolveExecutable: async (binary: string) => terminal.binaries[binary] ?? null,
}));
vi.mock('../../../../lib/isolation-prereqs/bubblewrap.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/isolation-prereqs/bubblewrap.js')>()),
  bubblewrapInstallCommand: async () => 'sudo apt-get update && sudo apt-get install -y bubblewrap',
}));

const ollama = vi.hoisted(() => ({ bytes: 0, installed: true, health: vi.fn(), config: {} as Record<string, unknown> }));
vi.mock('../../../../lib/ollama.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/ollama.js')>()),
  isOllamaInstalled: async () => ollama.installed,
  checkOllamaHealth: ollama.health,
}));
vi.mock('../../../../lib/managed-tools/install.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/managed-tools/install.js')>()),
  planManagedTools: async () => ({ missing: ollama.bytes > 0 ? ['ollama'] : [], bytes: ollama.bytes }),
}));
vi.mock('../../../../lib/config-yaml.js', async (original) => {
  const config = await original<typeof import('../../../../lib/config-yaml.js')>();
  return { ...config, loadConfigSync: () => ({ ...config.loadConfigSync(), config: { ...config.loadConfigSync().config, ...ollama.config } }) };
});

const watchers = vi.hoisted(() => ({ pkexec: vi.fn(async () => undefined) }));
vi.mock('../../../../lib/system-health/watch-limit.js', async (original) => {
  const actual = await original<typeof import('../../../../lib/system-health/watch-limit.js')>();
  const readLimit = async () => 2_097_152;
  return {
    ...actual,
    raiseWatchLimit: ({ local }: { local: boolean }) => actual.raiseWatchLimit({ local, deps: {
      readLimit: async () => (watchers.pkexec.mock.calls.length > 0 ? 4_194_304 : 2_097_152), readPersistedLimit: async () => 4_194_304,
      desktopEnv: async () => ({ ok: true, env: {} }), execFile: watchers.pkexec,
    } }),
    watchLimitTerminalCommand: () => actual.watchLimitTerminalCommand({ readLimit }),
  };
});

import { _setSetupInstallerForTests, prereqsRouteLayer } from '../prereqs.js';
import { openSetupTerminal } from '../../services/setup-terminals.js';
import { createSetupInstaller, defaultSetupInstallRunners, type SetupInstallerDeps } from '../../../../lib/setup-installer.js';
import * as herdr from '../../../../lib/herdr-setup/ensure.js';
import { parseHerdrStatus } from '../../../../lib/herdr-setup/status.js';
import { STATUS_RUNNING_JSON } from '../../../../../tests/unit/lib/herdr-setup/fixtures.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import { _resetDashboardSessionTokenForTests, DASHBOARD_CSRF_HEADER, DASHBOARD_DEVICE_COOKIE, DASHBOARD_SESSION_COOKIE } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const STARTED = '2026-12-15T10:00:00.000Z';
const RUNNING = { block: null, job: { state: 'running', trigger: 'button', startedAt: STARTED, detail: null, missing: null } };
const IDLE = { block: null, job: { state: 'idle' } };

/** The real job rules on a macOS host, with installs that never end. */
function useInstaller(overrides: Partial<SetupInstallerDeps> = {}) {
  const never = () => vi.fn(() => new Promise<void>(() => {}));
  const run = { tools: never(), herdr: never(), tmux: never(), gh: never(), socat: never(), claude: never(), codex: never(), pi: never(), opencode: never(),
    agy: never(), ollama: never(), 'ollama-model': never() };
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

async function call(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}, peer?: string) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers } }),
  ).modify({ remoteAddress: Option.fromNullishOr(peer) });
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
      body: { starting: true, targets: { tools: IDLE, herdr: IDLE, tmux: IDLE, gh: IDLE, socat: { block: 'unsupported-platform', job: { state: 'idle' } },
        claude: IDLE, codex: IDLE, pi: IDLE, opencode: IDLE, agy: IDLE, ollama: IDLE, 'ollama-model': IDLE } },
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

describe('POST /api/prereqs/terminals/:id (PAN-8103)', () => {
  beforeEach(() => {
    terminal.commands.length = 0;
    terminal.binaries = { claude: "/home/o'p/.local/bin/claude", gh: '/home/op/.overdeck/tools/bin/gh' };
  });

  it('opens the sign-in command of the table and answers its session', async () => {
    const res = await call('POST', '/api/prereqs/terminals/claude', AUTHED);
    expect(res).toEqual({ status: 200, body: { sessionName: expect.stringMatching(/^reauth-/) } });
    expect(terminal.commands).toHaveLength(1);
    // What a shell makes of the quoting is what counts, so let one print the words.
    const { execFileSync } = await import('node:child_process');
    const script = execFileSync('sh', ['-c', `set -- ${terminal.commands[0]}; printf %s "$3"`], { encoding: 'utf8' });
    const words = execFileSync('sh', ['-c', `set -- ${script.slice(2, script.indexOf('; }'))}; printf '%s\n' "$@"`], { encoding: 'utf8' });
    expect(words.trim().split('\n')).toEqual(["/home/o'p/.local/bin/claude", 'auth', 'login', '--claudeai']);
  });

  it('Pi signs in with its own command, which the Install button brought', async () => {
    terminal.binaries.pi = '/home/op/.local/bin/pi';
    expect((await call('POST', '/api/prereqs/terminals/pi', AUTHED)).status).toBe(200);
    expect(terminal.commands[0]).toMatch(/\/home\/op\/\.local\/bin\/pi\S* auth login openai-codex/);
  });

  it('bubblewrap runs the command of the package manager', async () => {
    expect((await call('POST', '/api/prereqs/terminals/bubblewrap', AUTHED)).status).toBe(200);
    expect(terminal.commands[0]).toContain('{ sudo apt-get update && sudo apt-get install -y bubblewrap; }');
  });

  it('answers 409 for a tool that is not installed, and 400 for an unknown id', async () => {
    expect(await call('POST', '/api/prereqs/terminals/codex', AUTHED)).toEqual({ status: 409, body: { error: 'codex is not installed' } });
    expect((await call('POST', '/api/prereqs/terminals/rm', AUTHED)).status).toBe(400);
    expect(terminal.commands).toEqual([]);
  });

  it('refuses a request without the dashboard session and opens nothing', async () => {
    expect((await call('POST', '/api/prereqs/terminals/claude')).status).toBe(401);
    expect(terminal.commands).toEqual([]);
  });
});

describe('GET /api/prereqs/ollama (PAN-8471)', () => {
  beforeEach(() => {
    Object.assign(ollama, { bytes: 0, installed: true, config: { workhorses: {}, roles: { work: { model: 'ollama:one:7b' }, review: { model: 'ollama:two:12b' } } } });
    ollama.health.mockImplementation(async (tag: string) => ({ endpointReachable: true, version: '0.40.26', modelPresent: tag === 'one:7b' }));
  });

  it('answers the models that the settings name, ahead of /api/prereqs/:feature', async () => {
    expect(await call('GET', '/api/prereqs/ollama')).toEqual({
      status: 200,
      body: {
        installed: true, downloadBytes: null, reachable: true, version: '0.40.26',
        models: [{ tag: 'one:7b', present: true }, { tag: 'two:12b', present: false }],
      },
    });
  });

  it('answers the size of the download and the model of the docs when there is nothing yet', async () => {
    Object.assign(ollama, { bytes: 1_757_318_934, config: { workhorses: {}, roles: {} } });
    ollama.health.mockResolvedValue({ endpointReachable: false, modelPresent: false });
    expect((await call('GET', '/api/prereqs/ollama')).body).toEqual({
      installed: false, downloadBytes: 1_757_318_934, reachable: false, version: null, models: [{ tag: 'gemma4:12b', present: false }],
    });
  });
});

describe('POST /api/prereqs/installs/ollama-model (PAN-8471)', () => {
  it('starts the job, which gets no model from the request', async () => {
    const run = useInstaller();
    expect((await call('POST', '/api/prereqs/installs/ollama-model?model=other', AUTHED)).status).toBe(202);
    await eventually(() => expect(run['ollama-model']).toHaveBeenCalledWith(expect.any(Function), expect.any(Map)));
    expect((await call('POST', '/api/prereqs/installs/ollama-model')).status).toBe(401);
  });
});

describe('POST /api/prereqs/file-watchers (PAN-8471)', () => {
  const HERE = 'https://overdeck.localhost';
  const DEVICE_PAGE = 'https://computer.tailnet.test';
  const [session, csrf] = ['session', 'csrf'].map((name) => `${name}-fixture`) as [string, string];
  const root = (origin?: string) => ({
    cookie: `${DASHBOARD_SESSION_COOKIE}=${session}`, [DASHBOARD_CSRF_HEADER]: csrf, ...(origin ? { origin } : {}),
  });
  const raise = (headers: Record<string, string>, peer = '127.0.0.1') => call('POST', '/api/prereqs/file-watchers', headers, peer);

  beforeEach(() => {
    Object.assign(process.env, { OVERDECK_DASHBOARD_SESSION_TOKEN: session, OVERDECK_DASHBOARD_CSRF_TOKEN: csrf, OVERDECK_TRUSTED_ORIGINS: `${HERE},${DEVICE_PAGE}` });
    resetAuth();
    watchers.pkexec.mockClear();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  });

  it('opens the password dialog for a browser on this computer', async () => {
    expect(await raise(root(HERE))).toEqual({ status: 200, body: { status: 'done', limit: 4_194_304, persisted: true } });
    expect(watchers.pkexec).toHaveBeenCalledTimes(1);
  });

  it('opens none for an internal token, a signed-in device, another computer or another address', async () => {
    const { token } = await createAccessToken({ name: 'phone', kind: 'device', scopes: ['admin'] });
    const device = { cookie: `${DASHBOARD_DEVICE_COOKIE}=${token}`, [DASHBOARD_CSRF_HEADER]: csrf, origin: HERE };
    try {
      for (const answer of [
        await raise({ ...AUTHED, origin: HERE }), await raise(device), await raise(root(HERE), '192.0.2.7'), await raise(root(DEVICE_PAGE)), await raise(root()),
      ]) expect(answer).toEqual({ status: 200, body: { status: 'terminal' } });
      expect(watchers.pkexec).not.toHaveBeenCalled();
    } finally {
      await _settleAccessTokenWritesForTests();
      _resetAccessTokensForTests();
    }
  });

  it('refuses a request without a sign-in, and any other system', async () => {
    expect((await raise({})).status).toBe(401);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    expect(await raise(root(HERE))).toEqual({ status: 409, body: { error: 'Only Linux has this limit.' } });
    expect(watchers.pkexec).not.toHaveBeenCalled();
  });

  it('the terminal window runs the script with sudo, on Linux only', async () => {
    terminal.commands.length = 0;
    expect((await call('POST', '/api/prereqs/terminals/file-watchers', AUTHED)).status).toBe(200);
    expect(terminal.commands).toEqual([expect.stringContaining('sudo /bin/sh -c ')]);
    expect(terminal.commands[0]).toContain('echo 4194304 > /proc/sys/fs/inotify/max_user_watches');
    expect(await openSetupTerminal('file-watchers', { platform: 'darwin' })).toEqual({ error: 'Only Linux has this limit.' });
  });
});
