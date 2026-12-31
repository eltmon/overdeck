import type { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock, resolveHarnessBinaryMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  resolveHarnessBinaryMock: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
}));

vi.mock('../../../src/lib/harness-binary.js', () => ({
  resolveHarnessBinary: resolveHarnessBinaryMock,
}));

import {
  agyCommandEnv,
  agySignInCommand,
  AGY_KEYRING_MARKER,
  AGY_KEYRING_MARKER_TTL_MS,
  AGY_SIGN_IN_TTL_MS,
  ANTIGRAVITY_AGENT_PLATFORM_REQUIRED,
  ANTIGRAVITY_API_KEY_REQUIRED,
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_AUTH_REQUIRED,
  ANTIGRAVITY_SIGN_IN_REQUIRED,
  AntigravityCredentialError,
  antigravityGeminiDir,
  antigravityKeyringUnavailableMessage,
  antigravityLaunchCredentialPath,
  type AgyKeyringMarker,
  type AntigravityCredential,
  checkAgySignIn,
  invalidateAgySignInCache,
  readAgyKeyringMarker,
  readAntigravityAuthStatus,
  readAntigravityLaunchCredential,
  resetAgySignInCacheForTests,
  resolveAntigravityCredential,
  withAgyCliLock,
  writeAntigravityLaunchCredential,
  type AntigravityAuthDeps,
} from '../../../src/lib/antigravity-auth.js';
import type { AntigravityAuthSetting } from '../../../src/lib/config-yaml/schema.js';

const TEST_KEY = 'test-gemini-key';

let root: string;
let home: string;
let geminiDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'antigravity-auth-'));
  home = join(root, 'home');
  geminiDir = join(root, 'gemini');
  await mkdir(home, { recursive: true });
  await mkdir(geminiDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function deps(overrides: {
  env?: NodeJS.ProcessEnv;
  google?: string;
  setting?: AntigravityAuthSetting;
  signedIn?: boolean;
  checkSignIn?: () => Promise<boolean>;
  keyringMarker?: () => Promise<AgyKeyringMarker | null>;
} = {}): AntigravityAuthDeps {
  return {
    env: overrides.env ?? {},
    loadApiKeys: async () => (overrides.google === undefined ? {} : { google: overrides.google }),
    loadSetting: async () => overrides.setting,
    checkSignIn: overrides.checkSignIn ?? (async () => overrides.signedIn ?? false),
    keyringMarker: overrides.keyringMarker ?? (async () => null),
    geminiDir,
    home,
  };
}

async function writeAdc(): Promise<string> {
  const dir = join(home, '.config', 'gcloud');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'application_default_credentials.json');
  await writeFile(path, '{"type":"authorized_user"}');
  return path;
}

async function writeGcpSettings(gcp: Record<string, unknown>): Promise<void> {
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await writeFile(join(geminiDir, 'antigravity-cli', 'settings.json'), JSON.stringify({ gcp }));
}

const markerOf = () => readAgyKeyringMarker({ home, geminiDir, platform: 'linux' });

/** Writes the agy keyring-unavailable marker below the data folder `folder`, `ageMs` old. */
async function writeKeyringMarker(folder: string, ageMs: number): Promise<string> {
  const path = join(folder, AGY_KEYRING_MARKER);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '');
  const mtime = new Date(Date.now() - ageMs);
  await utimes(path, mtime, mtime);
  return path;
}

describe('resolveAntigravityCredential (PAN-5587 D4)', () => {
  it('uses the Overdeck settings key as gemini-api-key only with the api-key setting', async () => {
    await expect(resolveAntigravityCredential(deps({ setting: 'api-key', google: TEST_KEY }))).resolves.toEqual({
      method: 'gemini-api-key',
      env: { GEMINI_API_KEY: TEST_KEY },
      source: 'settings',
    });
  });

  it('never reads GEMINI_API_KEY from the environment', async () => {
    await expect(resolveAntigravityCredential(deps({ env: { GEMINI_API_KEY: TEST_KEY } })))
      .rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED);
  });

  it('rejects a settings value that is still an unresolved env reference', async () => {
    const promise = resolveAntigravityCredential(deps({ setting: 'api-key', google: '$GEMINI_API_KEY' }));
    await expect(promise).rejects.toBeInstanceOf(AntigravityCredentialError);
    await expect(resolveAntigravityCredential(deps({ setting: 'api-key', google: '$GEMINI_API_KEY' })))
      .rejects.toThrow('environment reference ($GEMINI_API_KEY) that agent panes do not receive. Put the literal key in Settings → Providers → Google.');
  });

  it('uses a complete Agent Platform setup and ignores a settings key in automatic mode (PAN-7431)', async () => {
    await writeAdc();
    const credential = await resolveAntigravityCredential(deps({
      google: TEST_KEY,
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    }));
    expect(credential.method).toBe('agent-platform');
    expect(JSON.stringify(credential)).not.toContain(TEST_KEY);
  });

  it('resolves Agent Platform from env and the default ADC file', async () => {
    await writeAdc();
    await expect(resolveAntigravityCredential(deps({
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    }))).resolves.toEqual({
      method: 'agent-platform',
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
      source: 'agent-platform',
      fallback: { reason: 'not-signed-in' },
    });
  });

  it('resolves Agent Platform from settings.json and an ADC file named by GOOGLE_APPLICATION_CREDENTIALS', async () => {
    await writeGcpSettings({ project: 'test-project', location: 'us-central1' });
    const adc = join(root, 'adc.json');
    await writeFile(adc, '{}');
    await expect(resolveAntigravityCredential(deps({ env: { GOOGLE_APPLICATION_CREDENTIALS: adc } }))).resolves.toEqual({
      method: 'agent-platform',
      env: {},
      source: 'agent-platform',
      fallback: { reason: 'not-signed-in' },
    });
  });

  it('requires an ADC file for Agent Platform', async () => {
    await expect(resolveAntigravityCredential(deps({
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    }))).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED);
  });

  it('ignores an unparseable settings.json', async () => {
    await writeAdc();
    await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
    await writeFile(join(geminiDir, 'antigravity-cli', 'settings.json'), '{not json');
    await expect(resolveAntigravityCredential(deps())).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED);
  });

  it('fails naming the sign-in, the API key setting and Agent Platform when no credential exists', async () => {
    const error = await resolveAntigravityCredential(deps()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AntigravityCredentialError);
    expect((error as Error).message).toBe(ANTIGRAVITY_AUTH_REQUIRED);
    expect((error as Error).message).toContain('agy login');
    expect((error as Error).message).toContain('set Antigravity credential to Gemini API key');
    expect((error as Error).message).toContain('gcloud auth application-default login');
    expect((error as Error).message).not.toContain('clause 6');
  });

  it('never puts the key value in a thrown message', async () => {
    const missing = await resolveAntigravityCredential(deps({ env: { GEMINI_API_KEY: TEST_KEY } }))
      .catch((caught: unknown) => caught as Error);
    expect(missing).toBeInstanceOf(AntigravityCredentialError);
    expect((missing as Error).message).not.toContain(TEST_KEY);
    const reference = await resolveAntigravityCredential(deps({ setting: 'api-key', google: '${GEMINI_API_KEY}', env: { GEMINI_API_KEY: TEST_KEY } }))
      .catch((caught: unknown) => caught as Error);
    expect(reference).toBeInstanceOf(AntigravityCredentialError);
    expect((reference as Error).message).not.toContain(TEST_KEY);
  });
});

describe('readAntigravityAuthStatus', () => {
  it('reports not ready when no credential exists', async () => {
    await expect(readAntigravityAuthStatus(deps())).resolves.toEqual({ ready: false, method: null });
  });

  it('reports the resolved method when ready', async () => {
    await expect(readAntigravityAuthStatus(deps({ setting: 'api-key', google: TEST_KEY }))).resolves.toEqual({ ready: true, method: 'gemini-api-key' });
  });

  it('rethrows errors other than a missing credential', async () => {
    const failing: AntigravityAuthDeps = { ...deps({ setting: 'api-key' }), loadApiKeys: async () => { throw new Error('config unreadable'); } };
    await expect(readAntigravityAuthStatus(failing)).rejects.toThrow('config unreadable');
  });
});

describe('ANTIGRAVITY_AUTH_METHODS (PAN-6434 D3)', () => {
  it('lists Google sign-in, the API key and Agent Platform', () => {
    expect([...ANTIGRAVITY_AUTH_METHODS]).toEqual(['google-sign-in', 'gemini-api-key', 'agent-platform']);
  });
});

describe('resolveAntigravityCredential resolution order (PAN-6434 D3)', () => {
  const SIGN_IN = { method: 'google-sign-in', env: {}, source: 'google-sign-in' };

  it('prefers Google sign-in over an API key when the setting is unset', async () => {
    await expect(resolveAntigravityCredential(deps({ signedIn: true, google: TEST_KEY }))).resolves.toEqual(SIGN_IN);
  });

  it('refuses a saved API key when unset and agy is signed out, and names the setting that uses it (PAN-7431)', async () => {
    const error = await resolveAntigravityCredential(deps({ signedIn: false, google: TEST_KEY })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AntigravityCredentialError);
    expect((error as Error).message).toBe(
      'Antigravity needs a Google sign-in. Sign in with Google in Settings → Providers → Google (or run agy login). '
      + 'To pay per token with your Google API key, set Antigravity credential to Gemini API key there. '
      + 'For Agent Platform, set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION and run gcloud auth application-default login.',
    );
  });

  it('falls back to Agent Platform when unset, signed out and keyless', async () => {
    await writeAdc();
    await expect(resolveAntigravityCredential(deps({
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    }))).resolves.toMatchObject({ method: 'agent-platform' });
  });

  it('uses only the API key for api-key and never checks the sign-in', async () => {
    const checkSignIn = vi.fn(async () => true);
    await expect(resolveAntigravityCredential(deps({ setting: 'api-key', google: TEST_KEY, checkSignIn })))
      .resolves.toMatchObject({ method: 'gemini-api-key' });
    expect(checkSignIn).not.toHaveBeenCalled();
  });

  it('throws ANTIGRAVITY_API_KEY_REQUIRED for api-key without a key, even when signed in', async () => {
    const checkSignIn = vi.fn(async () => true);
    await expect(resolveAntigravityCredential(deps({ setting: 'api-key', checkSignIn })))
      .rejects.toThrow(ANTIGRAVITY_API_KEY_REQUIRED);
    expect(checkSignIn).not.toHaveBeenCalled();
  });

  it('uses Google sign-in for google-sign-in when signed in', async () => {
    await expect(resolveAntigravityCredential(deps({ setting: 'google-sign-in', signedIn: true }))).resolves.toEqual(SIGN_IN);
  });

  it('throws ANTIGRAVITY_SIGN_IN_REQUIRED for google-sign-in when signed out and never falls back to the key', async () => {
    const error = await resolveAntigravityCredential(deps({ setting: 'google-sign-in', signedIn: false, google: TEST_KEY }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AntigravityCredentialError);
    expect((error as Error).message).toBe(ANTIGRAVITY_SIGN_IN_REQUIRED);
  });

  it('uses only Agent Platform for agent-platform and never checks the sign-in', async () => {
    await writeAdc();
    const checkSignIn = vi.fn(async () => true);
    await expect(resolveAntigravityCredential(deps({
      setting: 'agent-platform',
      google: TEST_KEY,
      checkSignIn,
      env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    }))).resolves.toMatchObject({ method: 'agent-platform' });
    expect(checkSignIn).not.toHaveBeenCalled();
  });

  it('throws ANTIGRAVITY_AGENT_PLATFORM_REQUIRED for agent-platform without credentials', async () => {
    await expect(resolveAntigravityCredential(deps({ setting: 'agent-platform', google: TEST_KEY, signedIn: true })))
      .rejects.toThrow(ANTIGRAVITY_AGENT_PLATFORM_REQUIRED);
  });

  it('reports google-sign-in from readAntigravityAuthStatus', async () => {
    await expect(readAntigravityAuthStatus(deps({ signedIn: true }))).resolves.toEqual({ ready: true, method: 'google-sign-in' });
  });
});

describe('readAgyKeyringMarker (PAN-6468 D8)', () => {
  it('is active for a marker under an hour old at the CLI path', async () => {
    const path = await writeKeyringMarker(geminiDir, 10 * 60_000);
    expect(await markerOf()).toMatchObject({ path });
  });

  it('is null for a marker over an hour old', async () => {
    await writeKeyringMarker(geminiDir, AGY_KEYRING_MARKER_TTL_MS + 60_000);
    expect(await markerOf()).toBeNull();
  });

  it('is null without a marker file', async () => {
    expect(await markerOf()).toBeNull();
  });

  it('looks in the data folder on Linux and in the home on macOS, never in the other one (PAN-8321)', async () => {
    const own = await writeKeyringMarker(join(home, '.gemini'), 0);
    expect(await markerOf()).toBeNull();
    expect(await readAgyKeyringMarker({ home, geminiDir, platform: 'darwin' })).toMatchObject({ path: own });
    await rm(own);
    await writeKeyringMarker(geminiDir, 0);
    expect(await readAgyKeyringMarker({ home, geminiDir, platform: 'darwin' })).toBeNull();
  });
});

describe('antigravityKeyringUnavailableMessage (PAN-6468 D9)', () => {
  it('states agy could not reach the system keyring', () => {
    const marker: AgyKeyringMarker = {
      path: join(home, '.gemini', AGY_KEYRING_MARKER),
      recordedAt: '2026-01-01T09:02:00.000Z',
      retryAt: '2026-01-01T10:02:00.000Z',
    };
    expect(antigravityKeyringUnavailableMessage(marker)).toContain('agy could not reach the system keyring');
    expect(antigravityKeyringUnavailableMessage(marker)).toContain('Unlock the keyring');
  });
});

describe('resolveAntigravityCredential keyring marker (PAN-6468 D8-D10)', () => {
  it('explicit google-sign-in fails with the keyring message for a marker 10 minutes old (ac1)', async () => {
    await writeKeyringMarker(geminiDir, 10 * 60_000);
    const error = await resolveAntigravityCredential(deps({
      setting: 'google-sign-in',
      signedIn: false,
      keyringMarker: markerOf,
    })).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(AntigravityCredentialError);
    expect(error.message).toContain('agy could not reach the system keyring');
  });

  it('explicit google-sign-in ignores a marker 61 minutes old (ac2)', async () => {
    await writeKeyringMarker(geminiDir, AGY_KEYRING_MARKER_TTL_MS + 60_000);
    const error = await resolveAntigravityCredential(deps({
      setting: 'google-sign-in',
      signedIn: false,
      keyringMarker: markerOf,
    })).catch((caught: unknown) => caught as Error);
    expect(error.message).toBe(ANTIGRAVITY_SIGN_IN_REQUIRED);
  });

  it('automatic + Agent Platform: fallback reason is keyring-unavailable with an active marker, not-signed-in without (ac3)', async () => {
    await writeAdc();
    await writeKeyringMarker(geminiDir, 10 * 60_000);
    const env = { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' };
    const withMarker = await resolveAntigravityCredential(deps({ env, keyringMarker: markerOf }));
    expect(withMarker).toMatchObject({ method: 'agent-platform', fallback: { reason: 'keyring-unavailable' } });

    const withoutMarker = await resolveAntigravityCredential(deps({ env }));
    expect(withoutMarker).toMatchObject({ method: 'agent-platform', fallback: { reason: 'not-signed-in' } });
  });

  it('automatic with only an API key fails with the keyring message while the marker is active (PAN-7431)', async () => {
    await writeKeyringMarker(geminiDir, 10 * 60_000);
    await expect(resolveAntigravityCredential(deps({ google: TEST_KEY, keyringMarker: markerOf })))
      .rejects.toThrow('agy could not reach the system keyring');
  });

  it('carries no fallback field when automatic is signed in, or the setting is explicit api-key (ac4)', async () => {
    await writeKeyringMarker(geminiDir, 10 * 60_000);
    const signedIn = await resolveAntigravityCredential(deps({
      signedIn: true,
      google: TEST_KEY,
      keyringMarker: markerOf,
    }));
    expect(signedIn).not.toHaveProperty('fallback');

    const explicitApiKey = await resolveAntigravityCredential(deps({
      setting: 'api-key',
      google: TEST_KEY,
      keyringMarker: markerOf,
    }));
    expect(explicitApiKey).not.toHaveProperty('fallback');
  });
});

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

/** Make the fake execFile answer each call with `outcome` (null = exit 0). */
function execFileAnswers(outcome: Error | null): void {
  execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
    callback(outcome, '', '');
  });
}

describe('checkAgySignIn (PAN-6434 D6)', () => {
  const AGY = '/fake/bin/agy';

  beforeEach(() => {
    resetAgySignInCacheForTests();
    execFileMock.mockReset();
    resolveHarnessBinaryMock.mockReset();
    resolveHarnessBinaryMock.mockResolvedValue(null);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs agy login --status and is true on exit 0', async () => {
    execFileAnswers(null);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(true);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]?.[0]).toBe(AGY);
    expect(execFileMock.mock.calls[0]?.[1]).toEqual(['login', '--status']);
    expect(execFileMock.mock.calls[0]?.[2]).toEqual({ timeout: 10_000, env: await agyCommandEnv(), windowsHide: true });
  });

  it('reuses the cached value within 60 s and re-runs after the TTL', async () => {
    execFileAnswers(null);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(true);
    execFileAnswers(Object.assign(new Error('exit 1'), { code: 1 }));
    await vi.advanceTimersByTimeAsync(AGY_SIGN_IN_TTL_MS - 1);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(true);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(false);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('re-runs at once with fresh: true', async () => {
    execFileAnswers(null);
    await checkAgySignIn({ binaryPath: AGY });
    execFileAnswers(Object.assign(new Error('exit 1'), { code: 1 }));
    await expect(checkAgySignIn({ binaryPath: AGY, fresh: true })).resolves.toBe(false);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(false);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('re-runs after invalidateAgySignInCache', async () => {
    execFileAnswers(null);
    await checkAgySignIn({ binaryPath: AGY });
    invalidateAgySignInCache();
    await checkAgySignIn({ binaryPath: AGY });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('shares one run between concurrent callers', async () => {
    let finish: ExecFileCallback | undefined;
    execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      finish = callback;
    });
    const first = checkAgySignIn({ binaryPath: AGY });
    const second = checkAgySignIn({ binaryPath: AGY });
    // The locked call runs execFile later (PAN-6468 D13), after it made the home of agy.
    await vi.waitFor(() => expect(finish).toBeDefined());
    finish!(null, '', '');
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['exits non-zero', Object.assign(new Error('Command failed'), { code: 1 })],
    ['is not found', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })],
    ['times out', Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })],
  ])('is false when agy %s', async (_label, error) => {
    execFileAnswers(error);
    await expect(checkAgySignIn({ binaryPath: AGY })).resolves.toBe(false);
  });

  it('is false without running anything when agy is not installed', async () => {
    await expect(checkAgySignIn()).resolves.toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('uses the resolved agy binary by default', async () => {
    resolveHarnessBinaryMock.mockResolvedValue(AGY);
    execFileAnswers(null);
    await expect(checkAgySignIn()).resolves.toBe(true);
    expect(resolveHarnessBinaryMock).toHaveBeenCalledWith('antigravity');
    expect(execFileMock.mock.calls[0]?.[0]).toBe(AGY);
  });

  it('refuses the unset order with a saved API key when the status check fails (PAN-7431)', async () => {
    execFileAnswers(Object.assign(new Error('timed out'), { killed: true }));
    await expect(resolveAntigravityCredential({
      ...deps({ google: TEST_KEY }),
      checkSignIn: undefined,
      binaryPath: AGY,
    })).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });
});

describe('agyCommandEnv and agySignInCommand (PAN-8321)', () => {
  const agyHome = () => join(root, 'antigravity-home');
  const link = () => join(agyHome(), '.gemini');
  const linux = () => ({ platform: 'linux' as const, overdeckHome: root });
  const env = { HOME: '/home/op', PATH: '/usr/bin' };

  it('links the data folder on Linux', async () => {
    expect(await agyCommandEnv({ ...linux(), env })).toEqual({ HOME: agyHome(), PATH: '/usr/bin' });
    expect(await readlink(link())).toBe(join(root, 'antigravity'));
    expect((await stat(agyHome())).mode & 0o777).toBe(0o700);
    // agy can write through the link.
    await writeFile(join(link(), 'probe'), 'x');
    expect(await readFile(join(root, 'antigravity', 'probe'), 'utf8')).toBe('x');
  });

  it('makes a link again that leads elsewhere, also when several commands start at once', async () => {
    await mkdir(agyHome());
    await symlink(join(root, 'elsewhere'), link());
    await Promise.all([1, 2, 3].map(() => agyCommandEnv({ ...linux(), env })));
    expect(await readlink(link())).toBe(join(root, 'antigravity'));
  });

  it('keeps the home on macOS and Windows', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      expect(await agyCommandEnv({ platform, overdeckHome: root, env })).toEqual(env);
    }
    await expect(lstat(agyHome())).rejects.toThrow('ENOENT');
    expect(await agySignInCommand('/Users/op/.local/bin/agy', { headless: false, platform: 'darwin', overdeckHome: root })).toBe("'/Users/op/.local/bin/agy' login");
    expect(await agySignInCommand('C:\\Users\\op\\.local\\bin\\agy.exe', { headless: true, platform: 'win32', overdeckHome: root }))
      .toBe("'/c/Users/op/.local/bin/agy.exe' login --no-browser");
  });

  it('refuses to replace a real .gemini folder', async () => {
    await mkdir(link(), { recursive: true });
    await writeFile(join(link(), 'kept'), 'mine');
    await expect(agyCommandEnv({ ...linux(), env })).rejects.toThrow(`${link()} is a real file or folder`);
    await expect(agySignInCommand('/usr/bin/agy', { headless: false, ...linux() })).rejects.toThrow('does not replace it');
    expect(await readFile(join(link(), 'kept'), 'utf8')).toBe('mine');
  });

  it("the xdg-open of the sign-in restores the user's home", async () => {
    // The user's own xdg-open, and an agy that opens a page with the first xdg-open of its PATH.
    const bin = join(root, "user's bin");
    await mkdir(bin);
    await writeFile(join(bin, 'xdg-open'), '#!/bin/sh\nprintf "browser|%s|%s|%s|%s|%s\\n" "$HOME" "$PATH" "$OVERDECK_USER_HOME$OVERDECK_USER_PATH" "$#" "$1"\n', { mode: 0o755 });
    await writeFile(join(bin, 'agy'), '#!/bin/sh\necho "agy|$HOME|$*"\nxdg-open "https://accounts.google.com/o?a=1&b=two words"\n', { mode: 0o755 });
    const command = await agySignInCommand(join(bin, 'agy'), { headless: false, ...linux() });
    const path = `${bin}:/usr/bin:/bin`;
    const { execFileSync: run } = await vi.importActual<{ execFileSync: typeof execFileSync }>('node:child_process');
    expect(run('/bin/sh', ['-c', command], { encoding: 'utf8', env: { HOME: home, PATH: path } })).toBe([
      `agy|${agyHome()}|login`,
      `browser|${home}|${path}||1|https://accounts.google.com/o?a=1&b=two words`,
      '',
    ].join('\n'));
  });
});

describe('antigravityGeminiDir (PAN-5587 D6)', () => {
  it('is <OVERDECK_HOME>/antigravity', () => {
    expect(antigravityGeminiDir('/x/.overdeck')).toBe('/x/.overdeck/antigravity');
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('withAgyCliLock (PAN-6468 D13)', () => {
  it('runs at most one body at a time, starting in call order', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];

    function body(label: string, index: number) {
      return async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start-${label}`);
        await gates[index]?.promise;
        order.push(`end-${label}`);
        active -= 1;
      };
    }

    const run1 = withAgyCliLock(body('1', 0));
    const run2 = withAgyCliLock(body('2', 1));
    const run3 = withAgyCliLock(body('3', 2));

    // All three bodies are pending behind their own deferred gate before any resolves.
    for (const gate of gates) gate.resolve();
    await Promise.all([run1, run2, run3]);

    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    expect(maxActive).toBe(1);
  });

  it('releases the lock on rejection, and the rejection reaches only the first caller', async () => {
    const order: string[] = [];
    const first = deferred<void>();

    const run1 = withAgyCliLock(async () => {
      order.push('start-1');
      await first.promise;
      throw new Error('boom');
    });
    const run2 = withAgyCliLock(async () => {
      order.push('start-2');
    });

    first.resolve();
    await expect(run1).rejects.toThrow('boom');
    await expect(run2).resolves.toBeUndefined();
    expect(order).toEqual(['start-1', 'start-2']);
  });
});

describe('writeAntigravityLaunchCredential / readAntigravityLaunchCredential (PAN-6468 D12)', () => {
  const AGENT_ID = 'conv-1';
  const CREDENTIAL: AntigravityCredential = {
    method: 'gemini-api-key',
    env: { GEMINI_API_KEY: 'test-gemini-key' },
    source: 'settings',
    fallback: { reason: 'keyring-unavailable' },
  };

  it('writes exactly method, fallback and resolvedAt, and the reader returns the same record (ac1)', async () => {
    await writeAntigravityLaunchCredential(AGENT_ID, CREDENTIAL, root);
    const path = antigravityLaunchCredentialPath(AGENT_ID, root);
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    expect(Object.keys(raw as Record<string, unknown>).sort()).toEqual(['fallback', 'method', 'resolvedAt']);
    expect(raw).toMatchObject({ method: 'gemini-api-key', fallback: { reason: 'keyring-unavailable' } });
    expect(JSON.stringify(raw)).not.toContain('test-gemini-key');

    const record = await readAntigravityLaunchCredential(AGENT_ID, root);
    expect(record).toEqual(raw);
  });

  it('is null for a missing or unparseable record file (ac2)', async () => {
    expect(await readAntigravityLaunchCredential('no-such-agent', root)).toBeNull();
    const path = antigravityLaunchCredentialPath('bad-json-agent', root);
    await mkdir(dirnameOf(path), { recursive: true });
    await writeFile(path, '{not json');
    expect(await readAntigravityLaunchCredential('bad-json-agent', root)).toBeNull();
  });

  it('never throws when the write fails (a path segment is a plain file, not a directory)', async () => {
    const blockedHome = join(root, 'blocked-home');
    await writeFile(blockedHome, 'not a directory');
    await expect(writeAntigravityLaunchCredential(AGENT_ID, CREDENTIAL, blockedHome)).resolves.toBeUndefined();
  });
});

function dirnameOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}
