import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../helpers/eventually.js';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { handle } from '../../../../services/account/src/routes.ts';
import { githubMock } from '../../services/account/helpers/github-mock.ts';
import { fakeCtx, makeDeps, makeEnv, TEST_BASE_URL, type TestDeps } from '../../services/account/helpers/harness.ts';
import { ACCESS_DENIED_MESSAGE, loginCommand } from '../../../../src/cli/commands/account/login.js';
import { accountPath, readAccount, writeAccount } from '../../../../src/lib/account/store.js';
import { writeVaultConfig } from '../../../../src/lib/vault/config.js';
import { captureIo, runCli, type CapturedIo } from '../vault/helpers.js';

const OWNER: GitHubIdentity = { githubId: 1, login: 'owner' };
const STRANGER: GitHubIdentity = { githubId: 999, login: 'stranger' };

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;
const allCapturedIos: CapturedIo[] = [];

function makeIo(): CapturedIo {
  const io = captureIo();
  allCapturedIos.push(io);
  return io;
}

/** Routes the CLI's injected fetch straight into the account service's own handle(), in-process. */
function serviceFetch(env: Env, deps: TestDeps): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handle(req, env, fakeCtx(), deps);
  }) as typeof fetch;
}

function extractUserCode(stdout: string[]): string {
  const line = stdout.find((l) => l.startsWith('and enter the code: '));
  if (!line) throw new Error(`no user code line in stdout: ${JSON.stringify(stdout)}`);
  return line.slice('and enter the code: '.length);
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

/**
 * Real filesystem I/O (ensureEnvironmentIdentity, readAccount) resolves on its own regardless
 * of vi.useFakeTimers() — sinon's fake timers never touch Node's real I/O completion — but
 * observing that from the test needs a real wait between checks since a *faked* setTimeout
 * never fires by itself. eventually() pauses on real time through node:timers/promises, which
 * vi.useFakeTimers() does not replace, so the fake timers installed in beforeEach (and the fake
 * Date pollForToken's wait accounting shares with the service, per the D-5 clock rule) are never
 * disturbed; with advanceFakeTimers: false it also never moves the fake clock. The test's own
 * timeout is the only bound (PAN-6939).
 */
async function flushRealIo(predicate: () => boolean): Promise<void> {
  await eventually(() => expect(predicate()).toBe(true), { advanceFakeTimers: false, pauseMs: 5 });
}

/** Mirrors tests/unit/services/account/device-flow.test.ts's approveInBrowser, driven through the in-process fetch bridge. */
async function approveInBrowser(env: Env, deps: TestDeps, userCode: string): Promise<void> {
  const fetchImpl = serviceFetch(env, deps);
  const submit = await fetchImpl(`${TEST_BASE_URL}/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: TEST_BASE_URL },
    body: form({ user_code: userCode }),
  });
  expect(submit.status).toBe(200);
  const confirm = await fetchImpl(`${TEST_BASE_URL}/activate/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: TEST_BASE_URL },
    body: form({ user_code: userCode }),
  });
  expect(confirm.status).toBe(302);
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(confirm.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  await fetchImpl(`${TEST_BASE_URL}/auth/github/callback?code=gh&state=${state}`, { headers: { Cookie: `__Host-od_state=${state}` } });
}

function setup(identity: GitHubIdentity): { env: Env; deps: TestDeps } {
  const env = makeEnv();
  const deps = makeDeps({ fetch: githubMock({ identity }).fetch });
  // Fake timers mock Date, so the service and the client's poll-wait accounting share one clock (D-5 clock rule).
  deps.now = () => Date.now();
  return { env, deps };
}

describe('loginCommand (PAN-4330 W-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    testHome = mkdtempSync(join(tmpdir(), 'overdeck-account-login-'));
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(testHome, { recursive: true, force: true });
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
  });

  it('stores a 0600 account.json with an odd_ token and githubLogin "owner", and prints a line with "as owner" (ac1)', async () => {
    const { env, deps } = setup(OWNER);
    const io = makeIo();
    const loginPromise = loginCommand({ baseUrl: TEST_BASE_URL }, io, { fetch: serviceFetch(env, deps) });

    await flushRealIo(() => io.stdout.length > 0);
    const userCode = extractUserCode(io.stdout);
    await approveInBrowser(env, deps, userCode);
    await vi.advanceTimersByTimeAsync(5000);
    await loginPromise;

    expect(io.stdout.some((line) => line.includes('as owner'))).toBe(true);
    const record = await readAccount();
    expect(record?.accessToken).toMatch(/^odd_[0-9a-f]{64}$/);
    expect(record?.githubLogin).toBe('owner');
    if (process.platform !== 'win32') {
      expect(statSync(accountPath()).mode & 0o777).toBe(0o600);
    }
  });

  it('sends the stored token as current_token only when it is for the same service, else an empty value', async () => {
    const { env, deps } = setup(OWNER);
    const HELD = `odd_${'3'.repeat(64)}`;
    const sentToken = async (storedBaseUrl: string | null): Promise<string | null> => {
      rmSync(accountPath(), { force: true });
      if (storedBaseUrl !== null) {
        await writeAccount({ v: 1, baseUrl: storedBaseUrl, accessToken: HELD, deviceId: 'd0', label: 'L', githubLogin: 'owner', githubId: 1, signedInAt: new Date(0).toISOString() });
      }
      const bodies: string[] = [];
      const inner = serviceFetch(env, deps);
      const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === `${TEST_BASE_URL}/oauth/token`) bodies.push(String(init?.body));
        return inner(input, init);
      }) as typeof fetch;
      const io = makeIo();
      const loginPromise = loginCommand({ baseUrl: TEST_BASE_URL }, io, { fetch: recording });
      await flushRealIo(() => io.stdout.some((line) => line.startsWith('Waiting')));
      await approveInBrowser(env, deps, extractUserCode(io.stdout));
      await vi.advanceTimersByTimeAsync(5000);
      await loginPromise;
      expect(bodies.length).toBeGreaterThan(0);
      return new URLSearchParams(bodies[bodies.length - 1]).get('current_token');
    };
    expect(await sentToken(TEST_BASE_URL)).toBe(HELD);
    expect(await sentToken('https://other.example')).toBe('');
    expect(await sentToken(null)).toBe('');
  });

  it('signing in again on a signed-in machine keeps the same device: the current token goes along as proof', async () => {
    const { env, deps } = setup(OWNER);
    const signIn = async () => {
      const io = makeIo();
      const loginPromise = loginCommand({ baseUrl: TEST_BASE_URL }, io, { fetch: serviceFetch(env, deps) });
      await flushRealIo(() => io.stdout.some((line) => line.startsWith('Waiting')));
      await approveInBrowser(env, deps, extractUserCode(io.stdout));
      await vi.advanceTimersByTimeAsync(5000);
      await loginPromise;
      return readAccount();
    };
    const first = await signIn();
    const second = await signIn();
    expect(second?.deviceId).toBe(first?.deviceId);
    expect(second?.accessToken).not.toBe(first?.accessToken);
  });

  it('exits 1 with the refusal message and writes no account.json for a non-allowlisted identity (ac2)', async () => {
    const { env, deps } = setup(STRANGER);
    const io = makeIo();
    const runPromise = runCli(() => loginCommand({ baseUrl: TEST_BASE_URL }, io, { fetch: serviceFetch(env, deps) }));

    await flushRealIo(() => io.stdout.length > 0);
    const userCode = extractUserCode(io.stdout);
    await approveInBrowser(env, deps, userCode);
    await vi.advanceTimersByTimeAsync(5000);

    expect(await runPromise).toBe(1);
    expect(io.stderr).toContain(ACCESS_DENIED_MESSAGE);
    expect(io.stderr.join('\n')).toContain('The browser page said which.');
    await expect(readAccount()).resolves.toBeNull();
  });

  it('exits 1 for an unsupported platform before any fetch call (ac3)', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!;
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'freebsd' });
    Object.defineProperty(process, 'arch', { ...archDescriptor, value: 'x64' });
    try {
      const io = makeIo();
      const fetchMock = vi.fn();
      const exitCode = await runCli(() => loginCommand({ baseUrl: TEST_BASE_URL }, io, { fetch: fetchMock as unknown as typeof fetch }));
      expect(exitCode).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
      Object.defineProperty(process, 'arch', archDescriptor);
    }
  });

  it('never prints a line containing "odd_" across any case above (ac4)', () => {
    for (const io of allCapturedIos) {
      for (const line of [...io.stdout, ...io.stderr]) {
        expect(line).not.toContain('odd_');
      }
    }
  });

  describe('the vault of the account (PAN-4297 WI-6)', () => {
    const HINT = 'Your account has a Session Vault. To use it on this computer, run: pan vault join overdeck://vault';
    const originalVaultUrl = process.env.OVERDECK_VAULT_URL;
    beforeEach(() => { process.env.OVERDECK_VAULT_URL = 'https://vault.test'; });
    afterEach(() => {
      if (originalVaultUrl === undefined) delete process.env.OVERDECK_VAULT_URL;
      else process.env.OVERDECK_VAULT_URL = originalVaultUrl;
    });

    /** Signs in; `vault` answers the requests to the vault service. Resolves with the output before the vault answered. */
    async function signIn(vault: (init?: RequestInit) => Promise<Response>) {
      const { env, deps } = setup(OWNER);
      const service = serviceFetch(env, deps);
      const asked: string[] = [];
      const io = makeIo();
      const login = loginCommand({ baseUrl: TEST_BASE_URL }, io, {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (!String(input).startsWith('https://vault.test')) return service(input, init);
          asked.push(String(input));
          return vault(init);
        }) as typeof fetch,
      });
      await flushRealIo(() => io.stdout.some((line) => line.startsWith('Waiting')));
      await approveInBrowser(env, deps, extractUserCode(io.stdout));
      await vi.advanceTimersByTimeAsync(5000);
      return { io, login, asked };
    }
    const exists = (value: boolean) => async () => Response.json({ exists: value });

    it('says that there is one when the vault is off here', async () => {
      const { io, login, asked } = await signIn(exists(true));
      await login;
      expect(asked).toEqual(['https://vault.test/v1/vault']);
      expect(io.stdout.at(-1)).toBe(HINT);
    });

    it('says nothing without a vault, or when one is on here', async () => {
      const none = await signIn(exists(false));
      await none.login;
      expect(none.io.stdout).not.toContain(HINT);

      await writeVaultConfig({ backend: 'dir:/somewhere' });
      const on = await signIn(exists(true));
      await on.login;
      expect(on.asked).toEqual([]);
      expect(on.io.stdout).not.toContain(HINT);
    });

    it('waits at most 5 seconds, and a failure does not matter', async () => {
      const { io, login, asked } = await signIn(
        (init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
      );
      await flushRealIo(() => asked.length === 1);
      await vi.advanceTimersByTimeAsync(5000);
      await login;
      expect(io.stdout.at(-1)).toContain('as owner');
      expect(io.stderr).toEqual([]);
      expect(io.exitCode).toBeNull();
    });
  });
});
