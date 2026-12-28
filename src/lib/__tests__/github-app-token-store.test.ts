/** PAN-7439: an installation token outlives the process that minted it. No network; the App folder is a temporary one. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const { mkdtempSync: make } = await import('node:fs');
  home.dir = make(`${actual.tmpdir()}/app-tokens-`);
  process.env.OVERDECK_HOME = `${home.dir}/.overdeck`; // The module fixes its App folder when it is imported (PAN-7850).
  return { ...actual, homedir: () => home.dir };
});

import { forgetRefusedInstallationToken, getInstallationAccessToken, refreshInstallationPermissions, resetInstallationTokenCacheForTests } from '../github-app-auth.js';
import { AppTokenStore } from '../github-app-token-store.js';
import { githubApi } from '../github-app.js';
import { resetRepoInstallationCache } from '../github-app-installations.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { flushLedgerWrites } from '../github-quota/ledger.js';
import { resetNetworkCallsForTests, withNetworkLane } from '../network/network-call.js';

const HOUR = 60 * 60_000;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

let overdeckHome: string;
let appDir: string;
let file: string;
let minted: number;
let refusal: { status: number; message: string } | null;
const fetchMock = vi.fn(async (url: string) => {
  if (url.endsWith('/access_tokens')) {
    minted += 1;
    return Response.json({ token: `ghs_${minted}`, expires_at: new Date(Date.now() + HOUR).toISOString() }, { status: 201 });
  }
  if (refusal) return Response.json({ message: refusal.message }, { status: refusal.status });
  return Response.json({ ok: true });
});

/** Another process: it knows only what is on disk. */
const newProcess = () => resetInstallationTokenCacheForTests();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 26, 20) });
  overdeckHome = join(home.dir, '.overdeck');
  appDir = join(overdeckHome, 'github-app');
  file = join(appDir, 'tokens.json');
  mkdirSync(appDir, { recursive: true });
  for (const [name, text] of [['app-id', '12'], ['installation-id', '34'], ['private-key.pem', privateKey]] as const) writeFileSync(join(appDir, name), text);
  vi.stubEnv('OVERDECK_HOME', overdeckHome);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  [minted, refusal] = [0, null];
  resetNetworkCallsForTests();
  resetRepoInstallationCache();
  newProcess();
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(overdeckHome, { recursive: true, force: true });
});
afterAll(() => { rmSync(home.dir, { recursive: true, force: true }); });

describe('the token of an installation', () => {
  it('a second process mints nothing', async () => {
    expect(await getInstallationAccessToken()).toBe('ghs_1');
    newProcess();
    expect(await getInstallationAccessToken()).toBe('ghs_1');
    expect(await getInstallationAccessToken('35')).toBe('ghs_2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(appDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('a look at the permissions of today takes a new token into use (PAN-7580)', async () => {
    expect(await getInstallationAccessToken()).toBe('ghs_1');
    fetchMock.mockResolvedValueOnce(Response.json({ token: 'ghs_with_workflows', expires_at: new Date(Date.now() + HOUR).toISOString(), permissions: { workflows: 'write' } }, { status: 201 }));
    expect(await refreshInstallationPermissions('34')).toEqual({ workflows: 'write' });
    expect(await getInstallationAccessToken()).toBe('ghs_with_workflows');
  });

  it('two callers at once share one mint; one that somebody waits for joins no background mint', async () => {
    expect(await Promise.all([getInstallationAccessToken(), getInstallationAccessToken()])).toEqual(['ghs_1', 'ghs_1']);
    const [background, live] = [getInstallationAccessToken('35'), withNetworkLane('foreground', () => getInstallationAccessToken('35'))];
    await Promise.all([background, live]);
    expect(minted).toBe(3);
  });

  it('an expiring token is minted anew', async () => {
    await getInstallationAccessToken();
    newProcess();
    vi.setSystemTime(Date.now() + HOUR - 5 * 60_000);
    expect(await getInstallationAccessToken()).toBe('ghs_2');
    newProcess();
    expect(await getInstallationAccessToken()).toBe('ghs_2');
  });

  it('another home writes nothing and reads nothing', async () => {
    vi.stubEnv('OVERDECK_HOME', mkdtempSync(join(home.dir, 'peer-')));
    await getInstallationAccessToken();
    expect(existsSync(file)).toBe(false);
    newProcess();
    expect(await getInstallationAccessToken()).toBe('ghs_2');
  });

  it('counts the file of another App as empty, and a torn one too', async () => {
    await getInstallationAccessToken();
    writeFileSync(join(appDir, 'app-id'), '13');
    newProcess();
    expect(await getInstallationAccessToken()).toBe('ghs_2');
    writeFileSync(file, '{"appId":');
    newProcess();
    expect(await getInstallationAccessToken()).toBe('ghs_3');
  });
});

describe('a refused token', () => {
  const call = () => withGitHubCaller('cli', () => githubApi('/user/installations'));

  it.each([
    [401, 'Bad credentials'],
    [403, 'Resource not accessible by integration'],
  ])('%i forgets it: the next call mints a new one', async (status, message) => {
    refusal = { status, message };
    await expect(call()).rejects.toThrow(String(status));
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ appId: '12', tokens: {} });
    refusal = null;
    await call();
    expect(minted).toBe(2);
  });

  it('stays after another refusal, and a token that another process minted since stays too', async () => {
    refusal = { status: 403, message: 'Must have admin rights' };
    await expect(call()).rejects.toThrow('403');
    expect(new AppTokenStore(appDir).get('12', '34')?.token).toBe('ghs_1');
    new AppTokenStore(appDir).set('12', '34', { token: 'ghs_newer', expiresAt: new Date(Date.now() + HOUR).toISOString() });
    forgetRefusedInstallationToken('ghs_1', 401, undefined);
    expect(await getInstallationAccessToken()).toBe('ghs_newer');
  });
});
