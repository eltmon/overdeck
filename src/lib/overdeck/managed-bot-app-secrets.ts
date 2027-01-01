/**
 * PAN-8197: what the operator typed or signed in with for the apps of managed bots: `<overdeck home>/secrets/apps/<name>`, directory
 * 0700, file 0600. Isolated agents cannot read `secrets/` (`OVERDECK_HOME_SECRET_ENTRIES`).
 *
 * `google` and `composio` hold what belongs to all bots of this computer: the OAuth client and the API key. `mpa_…` holds the sign-in
 * of one connection, so the one bot of it. Each goes from here to its service, and into no row of the database, no answer, no
 * error and no log line.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

/** A "Desktop app" client that the user made in their own Google Cloud project. */
export interface GoogleClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface ManagedBotAppSecrets {
  readonly google: GoogleClient;
  /** `events`: the webhook that Overdeck made there, and the trigger that hears it here. */
  readonly composio: { readonly apiKey: string; readonly events?: { readonly subscription: string; readonly trigger: string } };
}

const folder = (): string => join(getOverdeckHome(), 'secrets', 'apps');

function fileOf(name: string): string {
  if (!/^(?:google|composio|mpa_[0-9a-f]{32})$/.test(name)) throw new Error('there is no such credential of an app');
  return join(folder(), name);
}

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/** Both as Google shows them; null when they are not. */
export function readGoogleClient(clientId: unknown, clientSecret: unknown): GoogleClient | null {
  const [id, secret] = [clientId, clientSecret].map((value) => (typeof value === 'string' ? value.trim() : ''));
  return isText(id, /^[\w.-]{10,200}\.apps\.googleusercontent\.com$/) && isText(secret, /^[\x21-\x7e]{10,200}$/) ? { clientId: id, clientSecret: secret } : null;
}

/** A project key. A user key (`uak_`) is refused, because it opens every project of the person. */
export function readComposioKey(value: unknown): string | null {
  const key = typeof value === 'string' ? value.trim() : '';
  return /^[\w-]{10,200}$/.test(key) && !key.startsWith('uak_') ? key : null;
}

async function write(name: string, value: unknown): Promise<void> {
  const file = fileOf(name);
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  await chmod(folder(), 0o700); // mkdir's mode applies only to a directory it creates
  const partial = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

async function read(name: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(fileOf(name), 'utf8')) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // The message of a parser quotes what it read.
    throw new Error(`the credential of ${name} cannot be read`);
  }
}

export const writeAppSecret = <T extends keyof ManagedBotAppSecrets>(name: T, value: ManagedBotAppSecrets[T]): Promise<void> => write(name, value);
export const readAppSecret = async <T extends keyof ManagedBotAppSecrets>(name: T): Promise<ManagedBotAppSecrets[T] | null> => await read(name) as ManagedBotAppSecrets[T] | null;

/** The long-lived token of one Google connection. */
export const writeAppToken = (appId: string, refreshToken: string): Promise<void> => write(appId, { refreshToken });
export async function readAppToken(appId: string): Promise<string | null> {
  const token = (await read(appId))?.['refreshToken'];
  return typeof token === 'string' ? token : null;
}

export const removeAppSecret = (name: string): Promise<void> => rm(fileOf(name), { force: true });
