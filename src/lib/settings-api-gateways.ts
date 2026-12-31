/**
 * PAN-8204: `models.custom_gateways` of the settings API, kept out of settings-api.ts (a god file).
 *
 * A read answers whether a key is stored, never the key. In a save, a gateway that is absent stays
 * as it is, so a page loaded before another one was added cannot remove it; `null` removes one. A
 * `key` goes to the key store (`fleet/gateway-keys.ts`) and never to config.yaml.
 */
import type { Document } from 'yaml';

import { gatewayToYaml, isUsableGatewayModelId, NO_GATEWAYS, parseGateway, type GatewayConfig, type NormalizedGateways, type YamlGatewayConfig } from './config-yaml/gateways.js';
import { GATEWAY_NAME_PATTERN, parseGatewayModel } from './fleet/gateway-model-id.js';
import { hasGatewayKey, readStoredGatewayKey, removeGatewayKey, usableGatewayKey, writeGatewayKey } from './fleet/gateway-keys.js';
import { forgetGatewayCatalogs } from './fleet/gateway-catalog.js';

export interface ApiGateway extends YamlGatewayConfig {
  /** Read only. */
  hasKey?: boolean;
  /** Write only. */
  key?: string;
}

export type ApiGateways = Record<string, ApiGateway | null>;

const YAML_PATH = ['models', 'providers', 'custom'];

export function gatewaySettingsFromConfig(config: NormalizedGateways = NO_GATEWAYS): ApiGateways {
  return Object.fromEntries([...config.gateways.values()].map((gateway) => [
    gateway.name,
    { ...gatewayToYaml(gateway), hasKey: hasGatewayKey(gateway.keyRef) },
  ]));
}

function split(entry: unknown): { raw: unknown; key: unknown } {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { raw: entry, key: undefined };
  const { hasKey: _hasKey, key, ...raw } = entry as ApiGateway;
  return { raw, key };
}

/** Names the gateway, unless its name is what is wrong: anything can stand there. */
function gatewayError(name: string, error: string): string {
  return GATEWAY_NAME_PATTERN.test(name) ? `Custom gateway ${name}: ${error}` : `Custom gateway: ${error}`;
}

/**
 * True for a well-formed gateway model id. Its gateway need not exist: Settings
 * sends the whole form, so a removed gateway must not block other changes. A
 * launch refuses such a model.
 */
export function isGatewayModelRef(ref: string): boolean {
  const parsed = parseGatewayModel(ref);
  return parsed !== null && isUsableGatewayModelId(parsed.gateway, parsed.modelId);
}

export function validateGatewaySettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('models.custom_gateways must be an object');
    return;
  }
  for (const [name, entry] of Object.entries(value)) {
    if (entry === null) continue;
    const { raw, key } = split(entry);
    const parsed = parseGateway(name, raw);
    if (!parsed.ok) errors.push(gatewayError(name, parsed.error));
    else if (key !== undefined && usableGatewayKey(key) === null) {
      errors.push(`Custom gateway ${name}: the key must be printable characters without spaces`);
    }
  }
}

export interface GatewayChanges {
  /** Name → its config.yaml entry, or null to remove it. */
  entries: ReadonlyMap<string, YamlGatewayConfig | null>;
  keys: ReadonlyArray<{ keyRef: string; key: string }>;
  /** Stored keys that no gateway uses after the save. */
  unusedKeyRefs: readonly string[];
}

/** What a save changes. Throws on an invalid entry, before anything is written. */
export function gatewayChanges(value: ApiGateways | undefined, current: NormalizedGateways = NO_GATEWAYS): GatewayChanges {
  const errors: string[] = [];
  validateGatewaySettings(value, errors);
  if (errors.length > 0) throw new Error(errors.join('; '));

  const entries = new Map<string, YamlGatewayConfig | null>();
  const keys: Array<{ keyRef: string; key: string }> = [];
  const after = new Map<string, GatewayConfig>(current.gateways);
  for (const [name, entry] of Object.entries(value ?? {})) {
    if (entry === null) {
      entries.set(name, null);
      after.delete(name);
      continue;
    }
    const { raw, key } = split(entry);
    const parsed = parseGateway(name, raw);
    if (!parsed.ok) throw new Error(gatewayError(name, parsed.error));
    const yaml = gatewayToYaml(parsed.gateway);
    const before = current.gateways.get(name);
    if (!before || JSON.stringify(gatewayToYaml(before)) !== JSON.stringify(yaml)) entries.set(name, yaml);
    after.set(name, parsed.gateway);
    const usable = usableGatewayKey(key);
    if (usable !== null) keys.push({ keyRef: parsed.gateway.keyRef, key: usable });
  }
  const used = new Set([...after.values()].map((gateway) => gateway.keyRef));
  const unusedKeyRefs = [...current.gateways.values()].map((gateway) => gateway.keyRef).filter((keyRef) => !used.has(keyRef));
  return { entries, keys, unusedKeyRefs };
}

/** Writes the changed entries only, so comments and entries that did not load stay. */
export function applyGatewayEntries(doc: Document, changes: GatewayChanges): void {
  for (const [name, entry] of changes.entries) {
    if (entry === null) {
      if (doc.hasIn([...YAML_PATH, name])) doc.deleteIn([...YAML_PATH, name]);
      continue;
    }
    if (!doc.hasIn(YAML_PATH) || doc.getIn(YAML_PATH) === null) doc.setIn(YAML_PATH, doc.createNode({}));
    doc.setIn([...YAML_PATH, name], doc.createNode(entry));
  }
}

/**
 * Runs `writeConfig` with the new keys in place, so that a saved gateway never misses its key. When it
 * fails, the old keys come back: else the old address would get the new key. Unused keys go last.
 */
export async function saveWithGatewayKeys(changes: GatewayChanges, writeConfig: () => Promise<void>): Promise<void> {
  const replaced: Array<{ keyRef: string; key: string | undefined }> = [];
  try {
    for (const { keyRef, key } of changes.keys) {
      replaced.push({ keyRef, key: await readStoredGatewayKey(keyRef) });
      await writeGatewayKey(keyRef, key);
    }
    await writeConfig();
  } catch (error) {
    for (const { keyRef, key } of replaced.reverse()) {
      const restored = usableGatewayKey(key);
      await (restored === null ? removeGatewayKey(keyRef) : writeGatewayKey(keyRef, restored));
    }
    throw error;
  }
  for (const keyRef of changes.unusedKeyRefs) await removeGatewayKey(keyRef);
  if (changes.entries.size > 0 || changes.keys.length > 0) forgetGatewayCatalogs();
}
