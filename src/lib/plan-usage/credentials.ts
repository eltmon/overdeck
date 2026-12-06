/**
 * plan-usage/credentials.ts — the usage credential store (PAN-6055, D-1).
 *
 * Keys and tokens a plan-usage collector needs that no other app already
 * holds: the z.ai, MiniMax, DeepSeek and OpenCode Go keys, the Cursor session
 * token, and a hub's or HTTP source's token (`source-<sourceId>`). One file
 * per credential at `~/.overdeck/secrets/plan-usage/<credentialId>`, the
 * directory mode 0700 and each file mode 0600, written to a `.partial` file
 * and renamed into place so a reader never sees half a value.
 *
 * `config.yaml` never holds a credential, and no route returns a value: the
 * setup route reports only whether one is set. Errors never include the value.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

const CREDENTIAL_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const USAGE_CREDENTIAL_MAX_LENGTH = 4096;

export function usageCredentialDir(): string {
  return join(getOverdeckHome(), 'secrets', 'plan-usage');
}

export function isUsageCredentialId(id: string): boolean {
  return CREDENTIAL_ID_PATTERN.test(id);
}

function credentialPath(id: string): string {
  if (!isUsageCredentialId(id)) throw new Error('usage credential id must match ^[a-z][a-z0-9-]{0,63}$');
  return join(usageCredentialDir(), id);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** The saved value without its trailing newline; null when none is saved. */
export async function readUsageCredential(id: string): Promise<string | null> {
  try {
    const value = (await readFile(credentialPath(id), 'utf8')).replace(/\r?\n$/, '');
    return value === '' ? null : value;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function writeUsageCredential(id: string, value: string): Promise<void> {
  const file = credentialPath(id);
  if (value.length === 0) throw new Error('usage credential is empty');
  if (value.length > USAGE_CREDENTIAL_MAX_LENGTH) {
    throw new Error(`usage credential is longer than ${USAGE_CREDENTIAL_MAX_LENGTH} characters`);
  }
  const dir = usageCredentialDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode applies only to a directory it creates.
  await chmod(dir, 0o700);
  const partial = join(dir, `${id}.${randomUUID()}.partial`);
  try {
    await writeFile(partial, value, { flag: 'wx', mode: 0o600 });
    await rename(partial, file);
  } catch (error) {
    await unlink(partial).catch(() => undefined);
    throw error;
  }
}

export async function deleteUsageCredential(id: string): Promise<void> {
  try {
    await unlink(credentialPath(id));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export async function hasUsageCredential(id: string): Promise<boolean> {
  try {
    return (await stat(credentialPath(id))).size > 0;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
