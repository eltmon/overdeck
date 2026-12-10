/**
 * The observation file, `raw/artifacts/live.yaml` (PAN-6400, D7): the live
 * version of each artifact as last looked up. Lint compares it with the
 * manifest to report stale diagrams. node:fs/promises only; imported by
 * lint.ts, so it must not import the HTML or extraction modules.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export const OBSERVATIONS_FILE = 'raw/artifacts/live.yaml';

export interface Observation {
  version: string;
  updated_at: string;
  observed_at: string;
}

/** Every recorded observation by slug; `{}` when live.yaml is absent. */
export async function readObservations(rootDir: string): Promise<Record<string, Observation>> {
  let text: string;
  try {
    text = await readFile(join(rootDir, OBSERVATIONS_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const parsed = (parseYaml(text) ?? {}) as { artifacts?: Record<string, Observation> | null };
  return { ...(parsed.artifacts ?? {}) };
}

/** Record one artifact's live version; other slugs' entries are kept and slugs are sorted. */
export async function recordObservation(
  rootDir: string,
  slug: string,
  obs: { version: string; updated_at: string; now?: Date },
): Promise<void> {
  const current = await readObservations(rootDir);
  current[slug] = {
    version: obs.version,
    updated_at: obs.updated_at,
    observed_at: (obs.now ?? new Date()).toISOString(),
  };
  const artifacts: Record<string, Observation> = {};
  for (const key of Object.keys(current).sort()) {
    const entry = current[key];
    artifacts[key] = { version: entry.version, updated_at: entry.updated_at, observed_at: entry.observed_at };
  }
  const path = join(rootDir, OBSERVATIONS_FILE);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyYaml({ artifacts }), 'utf8');
}
