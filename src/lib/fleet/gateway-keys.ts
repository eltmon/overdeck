/**
 * The keys of custom gateways (PAN-8204): `<overdeck home>/secrets/gateways/<keyRef>`,
 * directory 0700, file 0600. Isolated agents cannot read `secrets/`
 * (`OVERDECK_HOME_SECRET_ENTRIES`). config.yaml holds only the reference.
 *
 * A key comes from the operator: typed into Settings, or as the answer to an
 * agent's `request_secret`. An environment variable of the same name counts when
 * no key is stored. No error here holds a key.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { GATEWAY_KEY_REF_PATTERN } from '../config-yaml/gateways.js';
import { getOverdeckHome } from '../paths.js';

const MAX_KEY_LENGTH = 4096;

function keyDir(): string {
  return join(getOverdeckHome(), 'secrets', 'gateways');
}

function keyFile(keyRef: string): string {
  if (!GATEWAY_KEY_REF_PATTERN.test(keyRef)) throw new Error('A gateway key reference looks like GATEWAY_ACME_KEY.');
  return join(keyDir(), keyRef);
}

/** The key without surrounding space, or null when no header could carry it. */
export function usableGatewayKey(value: unknown): string | null {
  const key = typeof value === 'string' ? value.trim() : '';
  return key.length <= MAX_KEY_LENGTH && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

export async function writeGatewayKey(keyRef: string, value: string): Promise<void> {
  const file = keyFile(keyRef);
  const key = usableGatewayKey(value);
  if (key === null) throw new Error(`The key must be 1 to ${MAX_KEY_LENGTH} printable characters without spaces.`);
  await mkdir(keyDir(), { recursive: true, mode: 0o700 });
  await chmod(keyDir(), 0o700); // mkdir's mode applies only to a directory it creates
  const partial = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, key, { flag: 'wx', mode: 0o600 });
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

export async function removeGatewayKey(keyRef: string): Promise<void> {
  await rm(keyFile(keyRef), { force: true });
}

/** The content of the key file, or undefined when there is none. */
export async function readStoredGatewayKey(keyRef: string): Promise<string | undefined> {
  try {
    return await readFile(keyFile(keyRef), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** The stored key, else the environment variable of that name, else null. */
export async function readGatewayKey(keyRef: string): Promise<string | null> {
  return usableGatewayKey(await readStoredGatewayKey(keyRef) ?? process.env[keyRef]);
}

/** Sync because its caller, `loadSettingsApi`, is. */
export function hasGatewayKey(keyRef: string): boolean {
  return existsSync(keyFile(keyRef)) || usableGatewayKey(process.env[keyRef]) !== null;
}
