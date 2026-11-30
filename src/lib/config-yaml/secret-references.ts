/**
 * PAN-5738: the provider keys and tracker tokens config.yaml holds as whole `$VAR` references,
 * read from the raw file. The resolved config replaces a set reference with its value, so a
 * settings save that worked from it wrote the secret over the reference. The settings API shows
 * these references as written and writes them back for any secret the save did not change.
 */
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { isEnvReference } from '@overdeck/contracts';

import { getGlobalConfigPath } from './load.js';

export interface RawSecretReferences {
  apiKeys: Record<string, string>;
  trackerKeys: Record<string, string>;
}

function referencesIn(block: unknown): Record<string, string> {
  if (typeof block !== 'object' || block === null) return {};
  return Object.fromEntries(Object.entries(block).filter((entry): entry is [string, string] => isEnvReference(entry[1])));
}

/** Whole references under `api_keys`, `models.providers.<provider>.api_key` and `tracker_keys`. */
export function rawSecretReferences(path: string = getGlobalConfigPath()): RawSecretReferences {
  let doc: unknown;
  try {
    doc = yaml.load(readFileSync(path, 'utf-8'));
  } catch {
    return { apiKeys: {}, trackerKeys: {} };
  }
  const root = (typeof doc === 'object' && doc !== null ? doc : {}) as { api_keys?: unknown; tracker_keys?: unknown; models?: { providers?: unknown } };
  const providers = typeof root.models?.providers === 'object' && root.models.providers !== null ? root.models.providers as Record<string, unknown> : {};
  const providerKeys = Object.fromEntries(
    Object.entries(providers)
      .map(([provider, config]) => [provider, (config as { api_key?: unknown } | null)?.api_key] as const)
      .filter((entry): entry is readonly [string, string] => isEnvReference(entry[1])),
  );
  return { apiKeys: { ...providerKeys, ...referencesIn(root.api_keys) }, trackerKeys: referencesIn(root.tracker_keys) };
}
