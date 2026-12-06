/**
 * Pack metadata (PAN-6152): display fields for a pack id, and alias resolution for pack ids.
 *
 * A leaf module: it imports only `./adapters.js`, so `known.ts`, `skill-overrides/store.ts` and
 * `skill-overrides/conversation-flags.ts` can all use it without a cycle.
 */
import { KNOWN_PACKS, type KnownPack } from './adapters.js';

export interface PackMetadata {
  displayName: string | null;
  author: string | null;
  aliases: string[];
  summary: string | null;
}

/** The KNOWN_PACKS metadata for an id; nulls and [] for a pack outside KNOWN_PACKS. */
export function packMetadata(id: string): PackMetadata {
  const known = Object.prototype.hasOwnProperty.call(KNOWN_PACKS, id) ? KNOWN_PACKS[id] : undefined;
  return {
    displayName: known?.displayName ?? null,
    author: known?.author ?? null,
    aliases: [...(known?.aliases ?? [])],
    summary: known?.summary ?? null,
  };
}

export type PackAliasResult = { ok: true; id: string } | { ok: false; reason: 'none' | 'ambiguous'; candidates: string[] };

/**
 * D-4: `name` as a registered pack id, looked up in `table`. An exact registered id wins; otherwise a
 * registered pack whose alias or author equals `name` (case-insensitive). Two such packs → ambiguous.
 * Exported for tests that inject a table with a collision.
 */
export function resolvePackAliasFrom(
  name: string,
  registeredIds: readonly string[],
  table: Readonly<Record<string, Pick<KnownPack, 'author' | 'aliases'>>>,
): PackAliasResult {
  if (registeredIds.includes(name)) return { ok: true, id: name };
  const needle = name.trim().toLowerCase();
  if (!needle) return { ok: false, reason: 'none', candidates: [] };
  const candidates = registeredIds
    .filter((id) => {
      const entry = Object.prototype.hasOwnProperty.call(table, id) ? table[id] : undefined;
      if (!entry) return false;
      const names = [entry.author, ...(entry.aliases ?? [])];
      return names.some((candidate) => candidate?.toLowerCase() === needle);
    })
    .sort((a, b) => a.localeCompare(b));
  if (candidates.length === 1) return { ok: true, id: candidates[0]! };
  return { ok: false, reason: candidates.length === 0 ? 'none' : 'ambiguous', candidates };
}

/** D-4 against KNOWN_PACKS: `name` as one of `registeredIds`, by exact id, alias or author. */
export function resolvePackAlias(name: string, registeredIds: readonly string[]): PackAliasResult {
  return resolvePackAliasFrom(name, registeredIds, KNOWN_PACKS);
}
