/**
 * PAN-6434 WI-11 (D12): the Settings → Providers → Google Antigravity routes — status, sign-in terminal,
 * sign-out and mode — with agy, the terminal and the config writer faked.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  bin: '/home/u/.local/bin/agy' as string | null,
  signedIn: true,
  inTrial: false,
  setting: undefined as string | undefined,
  apiKeys: {} as Record<string, string>,
  checkAgySignIn: vi.fn(),
  invalidateAgySignInCache: vi.fn(),
  readAgyKeyringMarker: vi.fn(async () => null as { path: string; recordedAt: string; retryAt: string } | null),
  readAntigravityLaunchCredential: vi.fn(async () => null as { method: string; fallback: unknown; resolvedAt: string } | null),
  invalidateAntigravityServedModels: vi.fn(),
  execFile: vi.fn(),
  agySignInCommand: vi.fn(),
  startAuthTerminal: vi.fn(async (_command: string) => ({ sessionName: 'reauth-agy', cookie: 'pan_codex_reauth=reauth-agy%3Atok; HttpOnly' })),
  isHeadlessAuthHost: vi.fn(() => false),
  saveAntigravityAuthSetting: vi.fn(async () => undefined),
  validateOrigin: vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }),
}));

vi.mock('../../../lib/harness-binary.js', () => ({ resolveHarnessBinary: async () => fakes.bin }));

vi.mock('../../../lib/antigravity-auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/antigravity-auth.js')>();
  fakes.agySignInCommand.mockImplementation(real.agySignInCommand);
  return {
    ...real,
    agySignInCommand: fakes.agySignInCommand,
    checkAgySignIn: fakes.checkAgySignIn,
    invalidateAgySignInCache: fakes.invalidateAgySignInCache,
    // Never touch a real marker on the host (PAN-6468 WI-7).
    readAgyKeyringMarker: fakes.readAgyKeyringMarker,
    readAntigravityLaunchCredential: fakes.readAntigravityLaunchCredential,
    // The real resolver, with the config reads replaced.
    resolveAntigravityCredential: (deps: Parameters<typeof real.resolveAntigravityCredential>[0] = {}) => real.resolveAntigravityCredential({
      ...deps,
      loadSetting: async () => fakes.setting as never,
      loadApiKeys: async () => fakes.apiKeys,
      env: {},
      geminiDir: '/nonexistent-gemini-dir',
      home: '/nonexistent-home',
    }),
  };
});

vi.mock('../../../lib/antigravity-served-models.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/antigravity-served-models.js')>()),
  invalidateAntigravityServedModels: fakes.invalidateAntigravityServedModels,
}));

vi.mock('../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/config-yaml.js')>()),
  loadConfigNoMigration: async () => ({ config: { antigravityAuth: fakes.setting } }),
}));

vi.mock('../../../lib/antigravity-auth-setting.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/antigravity-auth-setting.js')>()),
  saveAntigravityAuthSetting: fakes.saveAntigravityAuthSetting,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: fakes.execFile,
}));

vi.mock('../routes/codex-auth.js', () => ({
  startAuthTerminal: fakes.startAuthTerminal,
  isHeadlessAuthHost: fakes.isHeadlessAuthHost,
}));

vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin: fakes.validateOrigin,
}));

vi.mock('../../../lib/trial/identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/trial/identity.js')>()),
  isTrialProcess: () => fakes.inTrial,
}));

const { antigravityAuthRouteLayer } = await import('../routes/antigravity-auth.js');
const { agyCommandEnv, agySignInCommand, ANTIGRAVITY_SIGN_IN_REQUIRED } = await import('../../../lib/antigravity-auth.js');

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T; headers: Record<string, string> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(antigravityAuthRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as T, headers: response.headers as Record<string, string> };
}

beforeEach(() => {
  fakes.bin = '/home/u/.local/bin/agy';
  fakes.signedIn = true;
  fakes.inTrial = false;
  fakes.setting = undefined;
  fakes.apiKeys = {};
  fakes.checkAgySignIn.mockReset();
  fakes.checkAgySignIn.mockImplementation(async () => fakes.signedIn);
  fakes.invalidateAgySignInCache.mockReset();
  fakes.readAgyKeyringMarker.mockReset();
  fakes.readAgyKeyringMarker.mockResolvedValue(null);
  fakes.readAntigravityLaunchCredential.mockReset();
  fakes.readAntigravityLaunchCredential.mockResolvedValue(null);
  fakes.invalidateAntigravityServedModels.mockReset();
  fakes.execFile.mockReset();
  fakes.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, callback: ExecCallback) => {
    fakes.signedIn = false;
    callback(null, '', '');
  });
  fakes.startAuthTerminal.mockClear();
  fakes.isHeadlessAuthHost.mockReturnValue(false);
  fakes.saveAntigravityAuthSetting.mockClear();
  fakes.validateOrigin.mockReturnValue({ ok: true });
});

describe('Antigravity auth routes (PAN-6434 D12)', () => {
  it.each([
    ['GET', '/api/settings/antigravity-auth', undefined],
    ['POST', '/api/settings/antigravity-auth/sign-in', {}],
    ['POST', '/api/settings/antigravity-auth/sign-out', {}],
    ['PUT', '/api/settings/antigravity-auth/mode', { mode: 'api-key' }],
  ] as const)('%s %s answers 403 for an untrusted origin', async (method, path, body) => {
    fakes.validateOrigin.mockReturnValue({ ok: false, error: 'Origin not allowed' });
    expect((await call(method, path, body)).status).toBe(403);
    expect(fakes.startAuthTerminal).not.toHaveBeenCalled();
    expect(fakes.execFile).not.toHaveBeenCalled();
    expect(fakes.saveAntigravityAuthSetting).not.toHaveBeenCalled();
  });

  it('GET reports Google sign-in with a fresh status check', async () => {
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response).toMatchObject({
      status: 200,
      body: { installed: true, signedIn: true, setting: 'auto', method: 'google-sign-in', ready: true, error: null, keyringUnavailable: null, autoFallback: null },
    });
    expect(fakes.checkAgySignIn).toHaveBeenCalledWith({ binaryPath: '/home/u/.local/bin/agy', fresh: true });
  });

  it('GET returns keyringUnavailable with ISO strings and no path when not signed in and a marker is active (ac1)', async () => {
    fakes.signedIn = false;
    fakes.readAgyKeyringMarker.mockResolvedValue({
      path: '/home/u/.gemini/antigravity-cli/cache/antigravity-keyring-unavailable',
      recordedAt: '2026-01-01T09:00:00.000Z',
      retryAt: '2026-01-01T10:00:00.000Z',
    });
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response.body.keyringUnavailable).toEqual({ recordedAt: '2026-01-01T09:00:00.000Z', retryAt: '2026-01-01T10:00:00.000Z' });
    expect(response.body.keyringUnavailable).not.toHaveProperty('path');
  });

  it('GET returns keyringUnavailable null and autoFallback null when signed in (ac2)', async () => {
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response.body).toMatchObject({ keyringUnavailable: null, autoFallback: null });
  });

  it('GET reports no credential for automatic mode with only an API key and no marker (PAN-7431)', async () => {
    fakes.signedIn = false;
    fakes.apiKeys = { google: 'test-gemini-key' };
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response.body).toMatchObject({ method: null, ready: false, autoFallback: null });
    expect(response.body.error).toContain('set Antigravity credential to Gemini API key');
  });

  it('GET reports the keyring message for automatic mode with only an API key and an active marker (PAN-7431)', async () => {
    fakes.signedIn = false;
    fakes.apiKeys = { google: 'test-gemini-key' };
    fakes.readAgyKeyringMarker.mockResolvedValue({ path: '/x', recordedAt: '2026-01-01T09:00:00.000Z', retryAt: '2026-01-01T10:00:00.000Z' });
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response.body).toMatchObject({ method: null, ready: false, autoFallback: null });
    expect(response.body.error).toContain('agy could not reach the system keyring');
  });

  it('GET reports the resolver message when the explicit sign-in setting has no sign-in', async () => {
    fakes.signedIn = false;
    fakes.setting = 'google-sign-in';
    fakes.apiKeys = { google: 'test-gemini-key' };
    const response = await call('GET', '/api/settings/antigravity-auth');
    expect(response.body).toMatchObject({ signedIn: false, setting: 'google-sign-in', method: null, ready: false, error: ANTIGRAVITY_SIGN_IN_REQUIRED });
  });

  it('GET reports a missing agy', async () => {
    fakes.bin = null;
    expect((await call('GET', '/api/settings/antigravity-auth')).body).toMatchObject({ installed: false, signedIn: false, ready: false, error: 'agy is not installed' });
  });

  it("sign-in opens a terminal running agy's own login and returns its session", async () => {
    const response = await call('POST', '/api/settings/antigravity-auth/sign-in', {});
    expect(fakes.startAuthTerminal).toHaveBeenCalledWith(await agySignInCommand('/home/u/.local/bin/agy', { headless: false }));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ sessionName: 'reauth-agy' });
    expect(response.headers['set-cookie']).toContain('reauth-agy');
    expect(fakes.invalidateAntigravityServedModels).toHaveBeenCalledTimes(1);
  });

  it('sign-in adds --no-browser on a headless host', async () => {
    fakes.isHeadlessAuthHost.mockReturnValue(true);
    await call('POST', '/api/settings/antigravity-auth/sign-in', {});
    expect(fakes.startAuthTerminal).toHaveBeenCalledWith(expect.stringMatching(/'\/home\/u\/\.local\/bin\/agy' login --no-browser$/));
  });

  it('sign-in answers 409 without agy and 500 when the home of agy cannot be made', async () => {
    fakes.bin = null;
    expect(await call('POST', '/api/settings/antigravity-auth/sign-in', {})).toMatchObject({ status: 409, body: { error: 'agy is not installed' } });
    fakes.bin = '/home/u/.local/bin/agy';
    fakes.agySignInCommand.mockRejectedValueOnce(new Error('.gemini is a real file or folder'));
    expect(await call('POST', '/api/settings/antigravity-auth/sign-in', {})).toMatchObject({ status: 500, body: { error: '.gemini is a real file or folder' } });
    expect(fakes.startAuthTerminal).not.toHaveBeenCalled();
  });

  it('sign-out runs agy logout, invalidates the cache and returns the status', async () => {
    const response = await call('POST', '/api/settings/antigravity-auth/sign-out', {});
    expect(fakes.execFile).toHaveBeenCalledWith('/home/u/.local/bin/agy', ['logout'], { timeout: 10_000, env: await agyCommandEnv(), windowsHide: true }, expect.any(Function));
    expect(fakes.invalidateAgySignInCache).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({ status: 200, body: { installed: true, signedIn: false, ready: false } });
  });

  it.each(['sign-in', 'sign-out'])('a trial refuses %s and only asks who is signed in (PAN-8467)', async (step) => {
    fakes.inTrial = true;
    expect(await call('POST', `/api/settings/antigravity-auth/${step}`, {})).toMatchObject({
      status: 409, body: { error: 'You are signed in on this computer already. A trial cannot show this step here.' },
    });
    expect(fakes.execFile.mock.calls.map(([, args]) => args)).toEqual([['login', '--status']]);
    expect(fakes.startAuthTerminal).not.toHaveBeenCalled();
  });

  it('sign-out calls invalidateAntigravityServedModels once on success (ac4)', async () => {
    await call('POST', '/api/settings/antigravity-auth/sign-out', {});
    expect(fakes.invalidateAntigravityServedModels).toHaveBeenCalledTimes(1);
  });

  it('sign-out answers 500 when agy logout fails', async () => {
    fakes.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, callback: ExecCallback) => callback(new Error('exit 1'), '', ''));
    expect(await call('POST', '/api/settings/antigravity-auth/sign-out', {})).toMatchObject({ status: 500, body: { error: 'agy logout failed' } });
    expect(fakes.invalidateAgySignInCache).toHaveBeenCalledTimes(1);
  });

  it('mode saves a valid value and returns the status', async () => {
    const response = await call('PUT', '/api/settings/antigravity-auth/mode', { mode: 'api-key' });
    expect(fakes.saveAntigravityAuthSetting).toHaveBeenCalledWith('api-key');
    expect(response.status).toBe(200);
  });

  it('mode answers 400 for any other value and writes nothing', async () => {
    for (const body of [{ mode: 'bogus' }, {}, 'text']) {
      expect((await call('PUT', '/api/settings/antigravity-auth/mode', body)).status).toBe(400);
    }
    expect(fakes.saveAntigravityAuthSetting).not.toHaveBeenCalled();
  });

  it('GET /api/agents/:id/antigravity-credential returns 200 with the recorded launch credential (ac1)', async () => {
    fakes.readAntigravityLaunchCredential.mockResolvedValue({
      method: 'gemini-api-key',
      fallback: { reason: 'keyring-unavailable' },
      resolvedAt: '2026-01-01T09:00:00.000Z',
    });
    const response = await call('GET', '/api/agents/conv-1/antigravity-credential');
    expect(response).toMatchObject({
      status: 200,
      body: { method: 'gemini-api-key', fallback: { reason: 'keyring-unavailable' }, resolvedAt: '2026-01-01T09:00:00.000Z' },
    });
    expect(fakes.readAntigravityLaunchCredential).toHaveBeenCalledWith('conv-1');
  });

  it('GET /api/agents/:id/antigravity-credential answers 404 without a record and 400 for an unsafe id (ac2)', async () => {
    expect(await call('GET', '/api/agents/conv-1/antigravity-credential')).toMatchObject({
      status: 404,
      body: { error: 'no Antigravity launch recorded' },
    });
    expect((await call('GET', '/api/agents/..%2Fx/antigravity-credential')).status).toBe(400);
  });

  it('GET /api/agents/:id/antigravity-credential answers 403 for an untrusted origin', async () => {
    fakes.validateOrigin.mockReturnValue({ ok: false, error: 'Origin not allowed' });
    expect((await call('GET', '/api/agents/conv-1/antigravity-credential')).status).toBe(403);
  });
});
