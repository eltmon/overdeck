/**
 * PAN-8195: the tokens of the connected Telegram and Discord bots: `<overdeck home>/secrets/messengers/<provider>-<id>`, directory
 * 0700, file 0600. Isolated agents cannot read `secrets/` (`OVERDECK_HOME_SECRET_ENTRIES`).
 *
 * The operator types a token into the dashboard. It goes from there to this file and to the service, and into nothing else: no row of
 * a database, no answer, no error and no log line has it.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ManagedBotMessengerProvider } from '@overdeck/contracts';

import { getOverdeckHome } from '../paths.js';
import type { ManagedBotMessengerRef } from './managed-bot-messenger-records.js';

/** What the services give out. Anything else is refused before it goes anywhere. */
const TOKEN_OF: Record<ManagedBotMessengerProvider, RegExp> = {
  telegram: /^\d{5,20}:[A-Za-z0-9_-]{30,80}$/,
  discord: /^[A-Za-z0-9_-]{20,40}\.[A-Za-z0-9_-]{5,10}\.[A-Za-z0-9_-]{25,80}$/,
};

const folder = (): string => join(getOverdeckHome(), 'secrets', 'messengers');

function fileOf({ provider, installationId }: ManagedBotMessengerRef): string {
  if (!/^\d{1,20}$/.test(installationId)) throw new Error('the id of a bot has only digits');
  return join(folder(), `${provider}-${installationId}`);
}

/** The token without the space around it; null when it is none. */
export function readMessengerToken(provider: ManagedBotMessengerProvider, value: unknown): string | null {
  const token = typeof value === 'string' ? value.trim() : '';
  return TOKEN_OF[provider].test(token) ? token : null;
}

export async function writeMessengerToken(ref: ManagedBotMessengerRef, token: string): Promise<void> {
  const file = fileOf(ref);
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  await chmod(folder(), 0o700); // mkdir's mode applies only to a directory it creates
  const partial = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, token, { flag: 'wx', mode: 0o600 });
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

export async function removeMessengerToken(ref: ManagedBotMessengerRef): Promise<void> {
  await rm(fileOf(ref), { force: true });
}

/** Null: there is none. */
export async function messengerToken(ref: ManagedBotMessengerRef): Promise<string | null> {
  try {
    return readMessengerToken(ref.provider, await readFile(fileOf(ref), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
