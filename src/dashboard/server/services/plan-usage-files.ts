/**
 * PAN-6054: the plan-usage service's file-backed pieces, kept out of
 * plan-usage-service.ts (file-size ceiling): the live-drop listing and its
 * change test, and the claude-native.json / claude-native.ttl pair
 * statusline.cjs reads.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { PlanUsageWindow } from '@overdeck/contracts';

/** The statusline live drop; `codex-<agentId>.json` drops come from the Codex app-server host. */
export const CLAUDE_STATUSLINE_DROP = 'claude-statusline.json';
/** PAN-6058: the account read's rate limits, written as a `codex-*` live drop. */
export const CODEX_RESET_CREDIT_DROP = 'codex-reset-credit.json';
/** The cache file statusline.cjs reads instead of polling Anthropic itself (FR-9). */
export const CLAUDE_NATIVE_CACHE_FILE = 'claude-native.json';
/** How many seconds statusline.cjs may treat claude-native.json as fresh (refresh interval + margin). */
export const CLAUDE_NATIVE_TTL_FILE = 'claude-native.ttl';
/** Margin past the refresh interval: a tick (15 s) plus the request and some slack. */
export const CLAUDE_NATIVE_TTL_MARGIN_SECONDS = 60;

/** One live-drop file: its name, mtime and a reader for its JSON (null when unreadable). */
export interface LiveDrop {
  name: string;
  mtimeMs: number;
  read: () => Promise<unknown>;
  /** Delete the file (a stale per-agent Codex drop). Never throws. */
  remove: () => Promise<void>;
}

/** List the live drops in `dir` (missing directory → none). */
export async function listLiveDropsIn(dir: string): Promise<LiveDrop[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const drops: LiveDrop[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const { mtimeMs } = await stat(path);
      drops.push({
        name,
        mtimeMs,
        read: async () => {
          try {
            return JSON.parse(await readFile(path, 'utf8')) as unknown;
          } catch {
            return null;
          }
        },
        remove: () => rm(path, { force: true }).catch(() => undefined),
      });
    } catch {
      // Removed between readdir and stat.
    }
  }
  return drops;
}

async function writeAtomic(target: string, text: string): Promise<void> {
  const tmp = `${target}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Write the raw OAuth usage body to `<dir>/claude-native.json`, and to
 * `<dir>/claude-native.ttl` how many seconds statusline.cjs may treat it as
 * fresh, both atomically. Best-effort.
 */
export async function writeClaudeNativeCache(dir: string, body: unknown, ttlSeconds: number): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    return;
  }
  await writeAtomic(join(dir, CLAUDE_NATIVE_TTL_FILE), `${Math.round(ttlSeconds)}\n`);
  await writeAtomic(join(dir, CLAUDE_NATIVE_CACHE_FILE), JSON.stringify(body));
}

function resetMs(window: PlanUsageWindow): number | null {
  if (window.resetsAt === null) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isNaN(at) ? null : at;
}

/** Reset times this close name the same window: sources round them differently. */
export const SAME_RESET_MS = 60_000;

/**
 * PAN-8081: is the live reading older than the stored window? It is when its
 * reset is earlier, or the same with less use: use only rises until a reset.
 * A missing or unreadable reset time answers false.
 */
export function isOlderWindow(stored: PlanUsageWindow, live: PlanUsageWindow): boolean {
  const storedReset = resetMs(stored);
  const liveReset = resetMs(live);
  if (storedReset === null || liveReset === null) return false;
  if (Math.abs(liveReset - storedReset) <= SAME_RESET_MS) return live.usedPercent < stored.usedPercent;
  return liveReset < storedReset;
}

/** D-19: does `next` change any window in `prev`? Reset times compare as instants, not strings. */
export function windowsChanged(prev: readonly PlanUsageWindow[], next: readonly PlanUsageWindow[]): boolean {
  return next.some((window) => {
    const before = prev.find((entry) => entry.id === window.id);
    return !before || before.usedPercent !== window.usedPercent || resetMs(before) !== resetMs(window);
  });
}
