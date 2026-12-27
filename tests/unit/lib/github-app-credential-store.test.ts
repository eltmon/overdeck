import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commitNewApp,
  GitHubAppAlreadyConfiguredError,
  GitHubAppDirNotEmptyError,
  readAppKey,
  readAppSlug,
  readMissingAppFile,
  readSetupState,
  writeInstallationId,
} from '../../../src/lib/github-app-credential-store.js';

const APP = {
  appId: '4242',
  slug: 'overdeck-acme',
  privateKey: 'fake key text\n',
  webhookSecret: 'fake-hook-value',
  smeeUrl: 'https://smee.io/fake',
};

let home: string;
let appDir: string;
let credentials: string;

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;
const put = async (files: Record<string, string>) => {
  await mkdir(appDir, { recursive: true });
  for (const [name, value] of Object.entries(files)) await writeFile(join(appDir, name), value);
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-app-store-'));
  appDir = join(home, 'github-app');
  credentials = join(home, 'credentials');
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('readSetupState', () => {
  it.each([
    ['none', []],
    ['none', ['smee-url']],
    ['incomplete', ['app-id']],
    ['incomplete', ['private-key.pem', 'installation-id']],
    ['created', ['app-id', 'private-key.pem']],
    ['connected', ['app-id', 'private-key.pem', 'installation-id']],
  ] as const)('%s with %j', async (state, names) => {
    if (names.length > 0) await put(Object.fromEntries(names.map((name) => [name, 'x'])));
    expect(await readSetupState({ appDir })).toBe(state);
  });

  it('names the file an incomplete setup lacks', async () => {
    expect(await readMissingAppFile({ appDir })).toBeNull();
    await put({ 'app-id': '1' });
    expect(await readMissingAppFile({ appDir })).toBe('private-key.pem');
    await rm(join(appDir, 'app-id'));
    await put({ 'private-key.pem': 'x' });
    expect(await readMissingAppFile({ appDir })).toBe('app-id');
  });
});

describe('commitNewApp', () => {
  it('creates five private files in a private folder and leaves no staging folder', async () => {
    await commitNewApp(APP, { appDir });
    expect((await readdir(appDir)).sort()).toEqual(['app-id', 'app-slug', 'private-key.pem', 'smee-url', 'webhook-secret']);
    expect(await modeOf(appDir)).toBe(0o700);
    for (const name of await readdir(appDir)) expect(await modeOf(join(appDir, name)), name).toBe(0o600);
    expect(await modeOf(credentials)).toBe(0o700);
    expect(await readdir(credentials)).toEqual([]);
    expect(await readSetupState({ appDir })).toBe('created');
    expect(await readAppKey({ appDir })).toEqual({ appId: APP.appId, privateKey: APP.privateKey });
    expect(await readAppSlug({ appDir })).toBe(APP.slug);
    expect(await readFile(join(appDir, 'webhook-secret'), 'utf8')).toBe(APP.webhookSecret);
  });

  it('leaves nothing after a write that fails part way', async () => {
    let writes = 0;
    const failing = (async (...args: Parameters<typeof writeFile>) => {
      writes += 1;
      if (writes === 4) throw new Error('disk full');
      return writeFile(...args);
    }) as typeof writeFile;
    await expect(commitNewApp(APP, { appDir, writeFile: failing })).rejects.toThrow('disk full');
    expect(await readSetupState({ appDir })).toBe('none');
    expect(await readdir(home)).toEqual(['credentials']);
    expect(await readdir(credentials)).toEqual([]);
  });

  it.each([
    ['incomplete', ['app-id']],
    ['created', ['app-id', 'private-key.pem']],
    ['connected', ['app-id', 'private-key.pem', 'installation-id']],
  ] as const)('refuses in state %s', async (state, names) => {
    await put(Object.fromEntries(names.map((name) => [name, 'mine'])));
    const error = await commitNewApp(APP, { appDir }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GitHubAppAlreadyConfiguredError);
    expect((error as GitHubAppAlreadyConfiguredError).state).toBe(state);
    expect((await readdir(appDir)).sort()).toEqual([...names].sort());
  });

  it('refuses a folder with any other file and names it', async () => {
    await put({ 'smee-url': 'old', 'webhook-secret': 'mine' });
    const error = await commitNewApp(APP, { appDir }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GitHubAppDirNotEmptyError);
    expect((error as Error).message).toContain('webhook-secret');
    expect((error as GitHubAppDirNotEmptyError).entries).toEqual(['webhook-secret']);
    expect(await readFile(join(appDir, 'webhook-secret'), 'utf8')).toBe('mine');
  });

  it('replaces the relay files an older script left, and the tokens of an App that was removed', async () => {
    await put({ 'smee-url': 'old', 'smee.pid': '1', 'tokens.json': '{}' });
    await commitNewApp(APP, { appDir });
    expect(await readFile(join(appDir, 'smee-url'), 'utf8')).toBe(APP.smeeUrl);
    expect((await readdir(appDir)).sort()).toEqual(['app-id', 'app-slug', 'private-key.pem', 'smee-url', 'webhook-secret']);
  });

  it('removes only its own staging folders that are older than an hour', async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    for (const name of ['github-app-staging-abc123', 'github-app-staging-new456', 'someone-else']) {
      await mkdir(join(credentials, name), { recursive: true });
    }
    await utimes(join(credentials, 'github-app-staging-abc123'), old, old);
    await utimes(join(credentials, 'someone-else'), old, old);
    await commitNewApp(APP, { appDir });
    expect((await readdir(credentials)).sort()).toEqual(['github-app-staging-new456', 'someone-else']);
  });
});

describe('writeInstallationId', () => {
  it('adds a private file in state created, and keeps an id that is there', async () => {
    await commitNewApp(APP, { appDir });
    await writeInstallationId('77', { appDir });
    expect(await readSetupState({ appDir })).toBe('connected');
    expect(await readFile(join(appDir, 'installation-id'), 'utf8')).toBe('77');
    expect(await modeOf(join(appDir, 'installation-id'))).toBe(0o600);
    await writeInstallationId('88', { appDir });
    expect(await readFile(join(appDir, 'installation-id'), 'utf8')).toBe('77');
    expect((await readdir(appDir)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('keeps an id that another writer adds at the same moment', async () => {
    await put({ 'app-id': '1', 'private-key.pem': 'x' });
    const racing = (async (...args: Parameters<typeof writeFile>) => {
      await writeFile(join(appDir, 'installation-id'), 'theirs');
      return writeFile(...args);
    }) as typeof writeFile;
    await writeInstallationId('88', { appDir, writeFile: racing });
    expect(await readFile(join(appDir, 'installation-id'), 'utf8')).toBe('theirs');
    expect((await readdir(appDir)).sort()).toEqual(['app-id', 'installation-id', 'private-key.pem']);
  });

  it('writes nothing without an App, and refuses an id that is not a number', async () => {
    await writeInstallationId('77', { appDir });
    expect(await readdir(home)).toEqual([]);
    await put({ 'app-id': '1' });
    await writeInstallationId('77', { appDir });
    expect(await readdir(appDir)).toEqual(['app-id']);
    await expect(writeInstallationId('../x', { appDir })).rejects.toThrow('not a number');
  });
});

it('changes nothing in a hand-made App folder', async () => {
  await put({ 'app-id': '1\n', 'private-key.pem': 'mine', 'installation-id': '5', 'webhook-secret': 's', 'notes.txt': 'n' });
  await chmod(join(appDir, 'private-key.pem'), 0o640);
  await chmod(appDir, 0o755);
  const past = new Date('2026-01-01T00:00:00Z');
  for (const name of await readdir(appDir)) await utimes(join(appDir, name), past, past);
  await utimes(appDir, past, past);
  const snapshot = async () => Promise.all(['.', ...(await readdir(appDir)).sort()].map(async (name) => {
    const info = await stat(join(appDir, name));
    return [name, info.mode, info.mtimeMs, info.ino, name === '.' ? null : await readFile(join(appDir, name), 'utf8')];
  }));
  const before = await snapshot();
  await readSetupState({ appDir });
  await readMissingAppFile({ appDir });
  await readAppKey({ appDir });
  await readAppSlug({ appDir });
  await commitNewApp(APP, { appDir }).catch(() => undefined);
  await writeInstallationId('99', { appDir });
  expect(await snapshot()).toEqual(before);
});
