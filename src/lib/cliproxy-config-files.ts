/**
 * cliproxy-config-files.ts
 *
 * Async file helpers for CLIProxy's generated config (PAN-5282): the
 * management key file (`~/.overdeck/cliproxy/management-key`, mode 0600) and
 * the operator-owned `config.extra.yaml`, parsed as YAML.
 *
 * The per-install client key file (`~/.overdeck/cliproxy/client-key`, mode
 * 0600, PAN-6255) is read through `readClientKeyFile`, which resets a
 * permissive mode to 0600 on every read, and created by `ensureClientKeyFile`,
 * which publishes a fsynced temp file with `link` so concurrent first use
 * yields one key. An empty key file is never repaired in place: it rejects
 * with `EmptyClientKeyError`. `configAcceptsClientKey` checks that
 * `config.yaml` lists a key in `access.api-keys`. No helper logs a key.
 *
 * `writeCliproxyConfig` builds the v8 config (`cliproxy-config.ts`) and writes
 * `config.yaml` in place, mode 0600, only when its parsed content differs.
 *
 * Every function takes its paths as arguments; the default paths live in
 * `cliproxy.ts`. This module never imports `cliproxy.ts` (lint:circular).
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, link, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Data } from 'effect';
import { parse as parseYaml } from 'yaml';
import { buildCliproxyConfigV8, configNeedsWrite } from './cliproxy-config.js';

/** A random management key: 24 bytes as base64url (32 characters). */
export function generateManagementKey(): string {
  return randomBytes(24).toString('base64url');
}

/** The trimmed key file contents, or null when the file is missing or empty. */
export async function readManagementKeyFile(path: string): Promise<string | null> {
  try {
    const key = (await readFile(path, 'utf8')).trim();
    return key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

/** Write the key file with mode 0600 (chmod covers a file that already existed). */
export async function writeManagementKeyFile(path: string, key: string): Promise<void> {
  await writeFile(path, `${key}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

/** A random client key: 32 bytes as base64url (43 characters). */
export function generateClientKey(): string {
  return randomBytes(32).toString('base64url');
}

/** The client-key file exists but holds no key; it is never repaired in place. */
export class EmptyClientKeyError extends Data.TaggedError('EmptyClientKeyError')<{
  readonly path: string;
}> {}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * The trimmed client key, or null when the file is missing. An empty or
 * whitespace-only file rejects with `EmptyClientKeyError`. A file whose mode
 * is not 0600 is reset to 0600 before the key is returned.
 */
export async function readClientKeyFile(path: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  const key = text.trim();
  if (key.length === 0) throw new EmptyClientKeyError({ path });
  if (process.platform !== 'win32' && ((await stat(path)).mode & 0o777) !== 0o600) {
    await chmod(path, 0o600);
  }
  return key;
}

async function readPublishedClientKey(path: string): Promise<string> {
  const key = await readClientKeyFile(path);
  if (key === null) throw new Error('client-key disappeared during creation');
  return key;
}

/**
 * The client key, created (mode 0600) when the file is missing. The new key
 * goes to a unique fsynced temp file that `link` publishes, so exactly one
 * concurrent caller wins and every loser reads the winner's complete key.
 * Without hard links (`EPERM`/`ENOTSUP`) it falls back to an exclusive
 * `'wx'` create of the target, which it removes again if the write fails; a
 * concurrent reader in that short window sees an empty file and rejects with
 * `EmptyClientKeyError`. `EmptyClientKeyError` from an existing empty file
 * propagates.
 */
export async function ensureClientKeyFile(path: string): Promise<string> {
  const existing = await readClientKeyFile(path);
  if (existing !== null) return existing;

  const key = generateClientKey();
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(`${key}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, path);
      return key;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') return await readPublishedClientKey(path);
      if (code !== 'EPERM' && code !== 'ENOTSUP') throw error;
    }
    let target;
    try {
      target = await open(path, 'wx', 0o600);
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return await readPublishedClientKey(path);
      throw error;
    }
    // This caller created the target, so a failed write removes it rather
    // than leave an empty key file that would fail every later read.
    try {
      await target.writeFile(`${key}\n`, 'utf8');
      await target.sync();
    } catch (error) {
      await target.close();
      await rm(path, { force: true });
      throw error;
    }
    await target.close();
    return key;
  } finally {
    await rm(tmp, { force: true });
  }
}

/** True only when `config.yaml`'s `access.api-keys` array lists `key`. */
export async function configAcceptsClientKey(configPath: string, key: string): Promise<boolean> {
  let value: unknown;
  try {
    value = parseYaml(await readFile(configPath, 'utf8'));
  } catch {
    return false;
  }
  if (!isPlainObject(value) || !isPlainObject(value.access)) return false;
  const apiKeys = value.access['api-keys'];
  return Array.isArray(apiKeys) && apiKeys.includes(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse `config.extra.yaml`. A missing, empty, invalid or non-mapping file
 * yields `{}` so the proxy still starts; the last two are logged.
 */
export async function readConfigExtraFile(
  path: string,
  log: (message: string) => void = console.warn,
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return {};
  }
  if (text.trim().length === 0) return {};

  let value: unknown;
  try {
    value = parseYaml(text);
  } catch {
    log('[cliproxy] config.extra.yaml is not valid YAML; ignoring it');
    return {};
  }
  if (!isPlainObject(value)) {
    log('[cliproxy] config.extra.yaml is not a YAML mapping; ignoring it');
    return {};
  }
  return value;
}

export interface WriteCliproxyConfigOptions {
  configPath: string;
  extraPath: string;
  keyPath: string;
  /** `client-key` file; created (mode 0600) when missing. */
  clientKeyPath: string;
  host: string;
  port: number;
  authDir: string;
  geminiApiKey: string | null;
  log?: (message: string) => void;
}

/**
 * Ensure `config.yaml` holds the generated v8 config. The client key comes from
 * the `client-key` file (created when missing) and is listed in
 * `access.api-keys`. The management key file
 * always ends up holding the active plaintext key (created when missing; an
 * extra plaintext key is written back). `config.yaml` is written in place with
 * `writeFile`, never temp file plus rename: CLIProxy's hot-reload watcher
 * missed a rename in the PAN-5282 probe.
 */
export async function writeCliproxyConfig(
  opts: WriteCliproxyConfigOptions,
): Promise<{ wrote: boolean; activeManagementKey: string; activeClientKey: string }> {
  const log = opts.log ?? console.warn;
  const clientKey = await ensureClientKeyFile(opts.clientKeyPath);
  const stored = await readManagementKeyFile(opts.keyPath);
  const managementKey = stored ?? generateManagementKey();
  const extra = await readConfigExtraFile(opts.extraPath, log);
  const out = buildCliproxyConfigV8({
    host: opts.host,
    port: opts.port,
    clientToken: clientKey,
    authDir: opts.authDir,
    geminiApiKey: opts.geminiApiKey,
    managementKey,
    extra,
  });
  for (const warning of out.warnings) log(`[cliproxy] ${warning}`);

  const keyChanged = out.activeManagementKey !== stored;
  if (keyChanged) await writeManagementKeyFile(opts.keyPath, out.activeManagementKey);

  let existing: string | null;
  try {
    existing = await readFile(opts.configPath, 'utf8');
  } catch {
    existing = null;
  }
  const wrote = configNeedsWrite(existing, out.config, keyChanged);
  if (wrote) await writeFile(opts.configPath, out.yaml, { mode: 0o600 });
  // writeFile applies the mode only when it creates the file.
  await chmod(opts.configPath, 0o600);

  return { wrote, activeManagementKey: out.activeManagementKey, activeClientKey: clientKey };
}
