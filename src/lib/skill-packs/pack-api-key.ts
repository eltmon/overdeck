/**
 * The API key a known pack's MCP server needs (PAN-7837 D-7).
 *
 * The key lives once in `~/.overdeck/config.yaml` under `api_keys.<slot>` (or in the environment, see
 * `config-yaml/load.ts`). A launch adds it as a header, and only to the URL the known pack declares.
 * Nothing here returns the key to a caller outside the launch: `packApiKeyState` says only whether one
 * is saved.
 */
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { clearConfigCache, getGlobalConfigPath, loadConfigNoMigration } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { KNOWN_PACKS, type PackMcpServer } from './adapters.js';
import type { PackApiKeySlot } from './known-pack-types.js';

export type PackApiKeys = Partial<Record<PackApiKeySlot['slot'], string>>;

/** What a person may see about a pack's key: never the key itself. */
export interface PackApiKeyState {
  label: string;
  getKeyUrl: string;
  saved: boolean;
}

export class PackApiKeyError extends Error {
  constructor(readonly code: 'no-key-slot' | 'bad-key', message: string) {
    super(message);
    this.name = 'PackApiKeyError';
  }
}

/** Printable ASCII without spaces: a line break or another character would break the request header. */
const API_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

/** The key slot of the first server of a known pack that needs a key, or null. */
export function packApiKeySlot(packId: string): PackApiKeySlot | null {
  const servers = Object.hasOwn(KNOWN_PACKS, packId) ? KNOWN_PACKS[packId]?.mcpServers : undefined;
  return Object.values(servers ?? {}).find((server) => server.apiKey)?.apiKey ?? null;
}

/** The saved keys; a config that cannot be read counts as no key saved. */
export async function readPackApiKeys(): Promise<PackApiKeys> {
  try {
    return { stitch: (await loadConfigNoMigration()).config.apiKeys.stitch };
  } catch {
    return {};
  }
}

/**
 * Add each server's key header, or leave out a server whose key is not saved (named in `missing`). A
 * server that needs no key passes unchanged. The input is never mutated.
 */
export function withPackApiKey(
  packId: string,
  servers: Record<string, PackMcpServer>,
  apiKeys: PackApiKeys,
): { servers: Record<string, PackMcpServer>; missing: string[] } {
  const declared = Object.hasOwn(KNOWN_PACKS, packId) ? KNOWN_PACKS[packId]?.mcpServers : undefined;
  const result: Record<string, PackMcpServer> = {};
  const missing: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    const known = declared && Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (!known?.apiKey || known.url !== server.url) {
      result[name] = server;
      continue;
    }
    const key = apiKeys[known.apiKey.slot]?.trim();
    if (key) result[name] = { ...server, headers: { ...server.headers, [known.apiKey.header]: key } };
    else missing.push(name);
  }
  return { servers: result, missing };
}

/** The key state of a known pack, or null when its servers need no key. */
export async function packApiKeyState(packId: string, apiKeys?: PackApiKeys): Promise<PackApiKeyState | null> {
  const slot = packApiKeySlot(packId);
  if (!slot) return null;
  const saved = Boolean((apiKeys ?? (await readPackApiKeys()))[slot.slot]?.trim());
  return { label: slot.label, getKeyUrl: slot.getKeyUrl, saved };
}

/**
 * Save, replace or (with '') delete a pack's key. Edits only `api_keys.<slot>`: a whole-settings save
 * keeps a key that is missing from it, so it could not delete one.
 */
export async function savePackApiKey(packId: string, key: string): Promise<PackApiKeyState> {
  const slot = packApiKeySlot(packId);
  if (!slot) throw new PackApiKeyError('no-key-slot', `pack ${packId} needs no API key`);
  const value = key.trim();
  if (value && !API_KEY_PATTERN.test(value)) {
    throw new PackApiKeyError('bad-key', 'the key must be one word of at most 512 printable characters');
  }
  await runSettingsWriteSerialized(async () => {
    const path = getGlobalConfigPath();
    const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const doc = parseDocument(text);
    if (doc.errors.length > 0) throw new Error(`cannot parse ${path}: ${configLoadErrorSummary(doc.errors[0])}`);
    if (value) {
      if (!isMap(doc.getIn(['api_keys']))) doc.setIn(['api_keys'], doc.createNode({}));
      doc.setIn(['api_keys', slot.slot], value);
    } else {
      if (!isMap(doc.getIn(['api_keys'])) || !doc.hasIn(['api_keys', slot.slot])) return;
      doc.deleteIn(['api_keys', slot.slot]);
    }
    await mkdir(dirname(path), { recursive: true });
    // writeFileAtomic keeps an existing mode, so tighten it before a key goes in.
    await chmod(path, 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await writeFileAtomic(path, doc.toString({ lineWidth: 0 }), 0o600);
    clearConfigCache();
  });
  return { label: slot.label, getKeyUrl: slot.getKeyUrl, saved: Boolean((await readPackApiKeys())[slot.slot]) };
}
