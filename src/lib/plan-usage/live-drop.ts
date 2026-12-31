/**
 * plan-usage/live-drop.ts — the live-drop file channel (PAN-6054).
 *
 * A live drop is a small JSON file another process writes under
 * `${OVERDECK_HOME}/cache/plan-usage/live/` for the dashboard's plan-usage
 * service to ingest on its scheduler tick: the Codex app-server host writes
 * `account/rateLimits/updated` params per agent (`codex-<agentId>.json`), and
 * `statusline.cjs` writes Claude's stdin `rate_limits`
 * (`claude-statusline.json`). Writes go through a temp file and a rename so
 * a reader never sees half a file. A live drop is best-effort: write errors
 * are swallowed.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

/** The live-drop directory under an Overdeck home (default: the current one). */
export function liveDropDir(overdeckHome: string = getOverdeckHome()): string {
  return join(overdeckHome, 'cache', 'plan-usage', 'live');
}

/** Write `payload` as JSON to `<dir>/<fileName>` atomically. Never throws. */
export async function writeLiveDrop(fileName: string, payload: unknown, dir: string = liveDropDir()): Promise<void> {
  const target = join(dir, fileName);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, JSON.stringify(payload ?? null), 'utf8');
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** The per-agent Codex live-drop file name, with unsafe characters replaced. */
export function codexLiveDropName(agentId: string): string {
  return `codex-${agentId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}
