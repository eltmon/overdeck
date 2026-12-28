/**
 * The files of the user's GitHub App in `APP_DIR` (PAN-6896 WI-4).
 *
 * A new App is written all at once: the files go to a staging folder inside `credentials/`, which
 * isolated agents cannot read, and one rename puts the folder in place. After any failure neither
 * an App file nor the staging folder is left (FR-6).
 *
 * An App that is already there is never changed (FR-12, D-10). The one file Overdeck may add to it
 * is a missing `installation-id`. No error here carries the key or the webhook secret.
 */

import { randomBytes } from 'node:crypto';
import { access, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { GitHubAppSetupState } from '@overdeck/contracts';
import { APP_DIR } from './github-app-auth.js';

const STAGING_PREFIX = 'github-app-staging-';
const STAGING_MAX_AGE_MS = 60 * 60_000;
/** Files an older setup script could leave behind before it had an App, and the tokens of an App that was removed. */
const REPLACEABLE_ENTRIES: ReadonlySet<string> = new Set(['smee-url', 'smee.pid', 'tokens.json']);

export interface CredentialStoreOptions {
  appDir?: string;
  stagingRoot?: string;
  /** Tests make one write fail. */
  writeFile?: typeof writeFile;
}

export interface NewGitHubApp {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  smeeUrl: string;
}

export class GitHubAppAlreadyConfiguredError extends Error {
  readonly _tag = 'GitHubAppAlreadyConfiguredError';

  constructor(readonly state: GitHubAppSetupState) {
    super('A GitHub App is already set up on this machine.');
    this.name = 'GitHubAppAlreadyConfiguredError';
  }
}

export class GitHubAppDirNotEmptyError extends Error {
  readonly _tag = 'GitHubAppDirNotEmptyError';

  constructor(readonly appDir: string, readonly entries: readonly string[]) {
    super(`${appDir} holds files Overdeck did not expect: ${entries.join(', ')}. Move them away, then connect again.`);
    this.name = 'GitHubAppDirNotEmptyError';
  }
}

function locations(options: CredentialStoreOptions): { appDir: string; stagingRoot: string } {
  const appDir = options.appDir ?? APP_DIR;
  return { appDir, stagingRoot: options.stagingRoot ?? join(dirname(appDir), 'credentials') };
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readTrimmed(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim() || null;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

/** The setup state from file presence alone. */
export async function readSetupState(options: CredentialStoreOptions = {}): Promise<GitHubAppSetupState> {
  const { appDir } = locations(options);
  const [id, key, installation] = await Promise.all(
    ['app-id', 'private-key.pem', 'installation-id'].map((name) => exists(join(appDir, name))),
  );
  if (!id && !key) return 'none';
  if (!id || !key) return 'incomplete';
  return installation ? 'connected' : 'created';
}

/** In state `incomplete`, the file that is missing; null in every other state. */
export async function readMissingAppFile(options: CredentialStoreOptions = {}): Promise<'app-id' | 'private-key.pem' | null> {
  if (await readSetupState(options) !== 'incomplete') return null;
  return await exists(join(locations(options).appDir, 'app-id')) ? 'private-key.pem' : 'app-id';
}

/** What an App JWT needs, or null when a file is missing. */
export async function readAppKey(options: CredentialStoreOptions = {}): Promise<{ appId: string; privateKey: string } | null> {
  const { appDir } = locations(options);
  const [appId, privateKey] = await Promise.all([
    readTrimmed(join(appDir, 'app-id')),
    readTrimmed(join(appDir, 'private-key.pem')),
  ]);
  return appId && privateKey ? { appId, privateKey: `${privateKey}\n` } : null;
}

export async function readAppSlug(options: CredentialStoreOptions = {}): Promise<string | null> {
  return readTrimmed(join(locations(options).appDir, 'app-slug'));
}

/** The secret GitHub signs webhooks with, or null when this machine has none. Never print it. */
export async function readWebhookSecret(options: CredentialStoreOptions = {}): Promise<string | null> {
  return readTrimmed(join(locations(options).appDir, 'webhook-secret'));
}

/** Staging folders that a crash left behind. Only folders this module names are touched. */
async function removeOldStaging(stagingRoot: string): Promise<void> {
  for (const name of await readdir(stagingRoot)) {
    if (!/^github-app-staging-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(stagingRoot, name);
    const info = await lstat(path).catch(() => null);
    if (info?.isDirectory() && Date.now() - info.mtimeMs > STAGING_MAX_AGE_MS) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

async function entriesOf(appDir: string): Promise<string[]> {
  try {
    return await readdir(appDir);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

/**
 * Files in the App folder that stop a new setup although there is no id and no key, such as a
 * `webhook-secret` from a manual setup that was not finished. Ask before the user leaves for
 * GitHub: afterwards the App exists and its only key would be lost.
 */
export async function readUnexpectedEntries(options: CredentialStoreOptions = {}): Promise<string[]> {
  return (await entriesOf(locations(options).appDir)).filter((name) => !REPLACEABLE_ENTRIES.has(name)).sort();
}

/** Writes every file of a new App, or none. Refuses when any App file is already there (FR-7). */
export async function commitNewApp(app: NewGitHubApp, options: CredentialStoreOptions = {}): Promise<void> {
  const { appDir, stagingRoot } = locations(options);
  const write = options.writeFile ?? writeFile;
  const state = await readSetupState(options);
  if (state !== 'none') throw new GitHubAppAlreadyConfiguredError(state);
  const unexpected = await readUnexpectedEntries(options);
  if (unexpected.length > 0) throw new GitHubAppDirNotEmptyError(appDir, unexpected);

  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  await removeOldStaging(stagingRoot);
  const staging = await mkdtemp(join(stagingRoot, STAGING_PREFIX)); // mkdtemp makes it 0700.
  try {
    const files = {
      'app-id': app.appId,
      'app-slug': app.slug,
      'private-key.pem': app.privateKey,
      'webhook-secret': app.webhookSecret,
      'smee-url': app.smeeUrl,
    };
    for (const [name, value] of Object.entries(files)) {
      await write(join(staging, name), value, { mode: 0o600, flag: 'wx' });
    }
    for (const name of REPLACEABLE_ENTRIES) await rm(join(appDir, name), { force: true });
    // Replaces a missing or an empty folder in one step, and fails when a file has appeared in it.
    await rename(staging, appDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Adds `installation-id` to an App that has none yet. Never replaces an id that is there. */
export async function writeInstallationId(id: string, options: CredentialStoreOptions = {}): Promise<void> {
  if (!/^[1-9]\d*$/.test(id)) throw new Error('GitHub sent an installation id that is not a number.');
  if (await readSetupState(options) !== 'created') return;
  const { appDir } = locations(options);
  const temp = join(appDir, `.installation-id-${randomBytes(6).toString('hex')}`);
  try {
    await (options.writeFile ?? writeFile)(temp, id, { mode: 0o600, flag: 'wx' });
    await link(temp, join(appDir, 'installation-id'));
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  } finally {
    await rm(temp, { force: true });
  }
}
