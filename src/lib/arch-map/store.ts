/**
 * Architecture map storage (PAN-6658 FR-3, D-3, V9).
 *
 * Maps live at `<planHome>/.pan/maps/<name>.map.json`. A map name is
 * pattern-checked before it becomes a path (NFR-3), and a file is size-checked
 * with `stat` before it is read (NFR-4). Async `fs/promises` only: the
 * dashboard (PAN-6711) will import this module.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { ArchMap, ArchMapSummary } from '@overdeck/contracts';

import { ARCH_MAP_NAME_PATTERN, validateArchMap } from './validate.js';
import type { ArchMapContext, ArchMapValidation } from './validate.js';

export const ARCH_MAPS_DIR = '.pan/maps';
export const ARCH_MAP_SUFFIX = '.map.json';
export const MAX_ARCH_MAP_BYTES = 1024 * 1024;
export const ARCH_MAP_NAME = ARCH_MAP_NAME_PATTERN;
/** The map `loadArchMap` picks when no name is given and it exists (D-3). */
export const DEFAULT_ARCH_MAP_NAME = 'architecture';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Map names (file stems) in `<planHome>/.pan/maps`, sorted; empty when the directory does not exist. */
async function mapNames(planHome: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(planHome, ARCH_MAPS_DIR), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(ARCH_MAP_SUFFIX))
    .map((entry) => entry.name.slice(0, -ARCH_MAP_SUFFIX.length))
    .sort();
}

export async function readArchMapFile(file: string, ctx: ArchMapContext): Promise<ArchMapValidation> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch (err) {
    return { ok: false, errors: [`cannot read ${file}: ${errorMessage(err)}`] };
  }
  if (size > MAX_ARCH_MAP_BYTES) {
    return { ok: false, errors: [`${file} is ${size} bytes; a map file may be at most ${MAX_ARCH_MAP_BYTES} bytes (1 MiB)`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, errors: [`invalid JSON: ${err.message}`] };
    return { ok: false, errors: [`cannot read ${file}: ${errorMessage(err)}`] };
  }
  return validateArchMap(raw, ctx);
}

export async function listArchMaps(planHome: string, ctx: ArchMapContext): Promise<ArchMapSummary[]> {
  const summaries: ArchMapSummary[] = [];
  for (const name of await mapNames(planHome)) {
    const file = join(planHome, ARCH_MAPS_DIR, `${name}${ARCH_MAP_SUFFIX}`);
    const result = await readArchMapFile(file, ctx);
    summaries.push(
      result.ok
        ? { name, title: result.map.title, file, boxes: result.map.boxes.length, edges: result.map.edges?.length ?? 0, errors: [] }
        : { name, title: null, file, boxes: 0, edges: 0, errors: result.errors },
    );
  }
  return summaries;
}

/**
 * Loads a map by name, or by the D-3 default rule when `name` is null:
 * `architecture` when it exists, else the only map, else an error listing the maps.
 */
export async function loadArchMap(
  planHome: string,
  name: string | null,
  ctx: ArchMapContext,
): Promise<{ ok: true; map: ArchMap; file: string } | { ok: false; errors: string[] }> {
  if (name !== null && !ARCH_MAP_NAME.test(name)) {
    return { ok: false, errors: [`map name ${JSON.stringify(name)} must match ^[a-z0-9][a-z0-9-]{0,63}$`] };
  }
  let chosen = name;
  if (chosen === null) {
    const names = await mapNames(planHome);
    if (names.includes(DEFAULT_ARCH_MAP_NAME)) chosen = DEFAULT_ARCH_MAP_NAME;
    else if (names.length === 1) chosen = names[0];
    else if (names.length === 0) return { ok: false, errors: [`no maps in ${join(planHome, ARCH_MAPS_DIR)}`] };
    else return { ok: false, errors: [`several maps and none is named ${DEFAULT_ARCH_MAP_NAME}; choose one of: ${names.join(', ')}`] };
  }
  const file = join(planHome, ARCH_MAPS_DIR, `${chosen}${ARCH_MAP_SUFFIX}`);
  const result = await readArchMapFile(file, ctx);
  return result.ok ? { ok: true, map: result.map, file } : { ok: false, errors: result.errors };
}
