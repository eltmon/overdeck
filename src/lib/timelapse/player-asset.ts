/**
 * The timelapse player IIFE bundle (`timelapse.global.js`) that the HTML
 * export inlines (PAN-6669 WI-10, PRD D15). Packed installs ship `dist/` but
 * not `packages/`, so `scripts/build-cli.mjs` copies the bundle into
 * `dist/extensions/`; a dev checkout falls back to the package build.
 */
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { packageRoot } from '../paths.js';

export function timelapsePlayerCandidates(): string[] {
  return [
    join(packageRoot, 'dist', 'extensions', 'timelapse.global.js'),
    join(packageRoot, 'packages', 'timelapse', 'dist', 'timelapse.global.js'),
  ];
}

let cached: Promise<string> | null = null;

/** The text of the first candidate that exists; rejects naming every candidate when none does. */
export async function readFirstPlayer(candidates: readonly string[] = timelapsePlayerCandidates()): Promise<string> {
  for (const path of candidates) {
    try {
      await access(path);
    } catch {
      continue;
    }
    return readFile(path, 'utf8');
  }
  throw new Error(`timelapse player bundle not found; looked in ${candidates.join(', ')}. Run npm run build:timelapse.`);
}

/** The player source, read once per process; a failed read is retried on the next call. */
export function readTimelapsePlayer(): Promise<string> {
  cached ??= readFirstPlayer().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  return cached;
}
