/**
 * PAN-5738: the provider keys and tracker tokens config.yaml holds as whole `$VAR` references,
 * read from the raw file. The resolved config replaces a set reference with its value, so a
 * settings save that worked from it wrote the secret over the reference. The settings API shows
 * these references as written and writes them back for any secret the save did not change.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import { isEnvReference } from '@overdeck/contracts';

import { getGlobalConfigPath } from './load.js';

export interface RawSecretReferences {
  apiKeys: Record<string, string>;
  trackerKeys: Record<string, string>;
}

/** Every string secret config.yaml itself holds, as written: references and literal values. */
function rawSecretValues(path: string): RawSecretReferences {
  try {
    return secretValuesIn(readFileSync(path, 'utf-8'));
  } catch {
    return { apiKeys: {}, trackerKeys: {} };
  }
}

/** Throws when the text is not YAML. */
function secretValuesIn(text: string): RawSecretReferences {
  const doc = yaml.load(text);
  const root = (typeof doc === 'object' && doc !== null ? doc : {}) as { api_keys?: unknown; tracker_keys?: unknown; models?: { providers?: unknown } };
  const providers = typeof root.models?.providers === 'object' && root.models.providers !== null ? root.models.providers as Record<string, unknown> : {};
  const providerKeys = Object.fromEntries(
    Object.entries(providers)
      .map(([provider, config]) => [provider, (config as { api_key?: unknown } | null)?.api_key] as const)
      .filter((entry): entry is readonly [string, string] => typeof entry[1] === 'string'),
  );
  return { apiKeys: { ...providerKeys, ...stringsIn(root.api_keys) }, trackerKeys: stringsIn(root.tracker_keys) };
}

function stringsIn(block: unknown): Record<string, string> {
  if (typeof block !== 'object' || block === null) return {};
  return Object.fromEntries(Object.entries(block).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/**
 * PAN-8315: the tracker keys that config.yaml itself holds, without the empty ones. A missing file holds
 * none; a file that cannot be read throws, because its caller must not take that for "no tracker".
 */
export async function fileTrackerKeys(path: string = getGlobalConfigPath()): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  return Object.fromEntries(Object.entries(secretValuesIn(text).trackerKeys).filter(([, value]) => value.trim() !== ''));
}

const onlyReferences = (map: Record<string, string>) =>
  Object.fromEntries(Object.entries(map).filter(([, value]) => isEnvReference(value)));

/** Whole references under `api_keys`, `models.providers.<provider>.api_key` and `tracker_keys`. */
export function rawSecretReferences(path: string = getGlobalConfigPath()): RawSecretReferences {
  const values = rawSecretValues(path);
  return { apiKeys: onlyReferences(values.apiKeys), trackerKeys: onlyReferences(values.trackerKeys) };
}

/**
 * PAN-5746: the resolved secrets a settings save may restore a mask to: only those config.yaml
 * itself holds. The resolved config also fills keys from the environment (OPENAI_API_KEY,
 * GITHUB_TOKEN, …); restoring a mask to one of those would write it into config.yaml.
 */
export function fileHeldSecrets(
  resolved: { apiKeys?: object; trackerKeys?: object },
  path: string = getGlobalConfigPath(),
): { apiKeys: Record<string, unknown>; trackerKeys: Record<string, unknown> } {
  const held = rawSecretValues(path);
  const pick = (map: object | undefined, keep: Record<string, string>) =>
    Object.fromEntries(Object.entries(map ?? {}).filter(([key]) => Object.hasOwn(keep, key)));
  return { apiKeys: pick(resolved.apiKeys, held.apiKeys), trackerKeys: pick(resolved.trackerKeys, held.trackerKeys) };
}

/**
 * PAN-5746: drop each secret config.yaml does not hold whose value is still the one the
 * environment supplied. Internal writers save the whole resolved document, so an environment-only
 * key arrives here as its plain value; only a value the user entered (one that differs) is kept.
 */
export function withoutEnvironmentOnlySecrets<T extends { api_keys?: object; tracker_keys?: object }>(
  settings: T,
  resolved: { apiKeys?: object; trackerKeys?: object },
  path: string = getGlobalConfigPath(),
): T {
  const held = rawSecretValues(path);
  const keep = (map: object | undefined, fromEnv: object | undefined, inFile: Record<string, string>) => {
    if (!map) return map;
    const env = (fromEnv ?? {}) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(map).filter(([key, value]) =>
      Object.hasOwn(inFile, key) || !Object.hasOwn(env, key) || value !== env[key]));
  };
  return {
    ...settings,
    ...(settings.api_keys ? { api_keys: keep(settings.api_keys, resolved.apiKeys, held.apiKeys) } : {}),
    ...(settings.tracker_keys ? { tracker_keys: keep(settings.tracker_keys, resolved.trackerKeys, held.trackerKeys) } : {}),
  };
}
