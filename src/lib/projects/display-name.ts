/**
 * PAN-6230 FR-3: a project's display name (`name:` in projects.yaml) for its
 * registration key, so tool results can show the name a person knows beside
 * the key that stores and routes use. Reads the mtime-cached registry; never
 * blocks the event loop.
 */
import { listProjectsAsync } from '../projects.js';

/** A project's display name for its registration key, or null when the key is not registered here. */
export async function projectNameForKey(key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  return (await listProjectsAsync()).find((p) => p.key === key)?.config.name ?? null;
}

/** One registry read for many rows: registration key → display name. */
export async function projectNameMap(): Promise<ReadonlyMap<string, string>> {
  const map = new Map<string, string>();
  for (const { key, config } of await listProjectsAsync()) {
    if (config.name) map.set(key, config.name);
  }
  return map;
}
