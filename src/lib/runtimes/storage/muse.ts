/**
 * Muse transcript storage (PAN-3958 CH-7, D11): the only place that knows where
 * Muse Code 1.0.2 keeps its durable sessions, isolated by Overdeck agent identity —
 * `<agentsRoot>/<agentId>/muse-data/muse/sessions/YYYY/MM/DD/<session-id>/session.jsonl`.
 *
 * Leaf module: imports only `node:*`, `access-denied.ts` and `../../paths.js`, so any layer can import
 * it without creating a cycle. `npm run lint:harness-storage` keeps these paths from
 * being rebuilt anywhere else.
 */

/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `resolveMuseSessionPathSync` (async: `resolveMuseSessionPath`): src/lib/agents/recovery.ts:107,
 *   src/lib/runtimes/muse.ts:25.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */
import { readdir, stat } from 'node:fs/promises';
import { readdirSync, statSync, type Dirent } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { getOverdeckHome } from '../../paths.js';
import { reportDenied } from './access-denied.js';

export function museDataHome(agentId: string, agentsRoot = join(getOverdeckHome(), 'agents')): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) throw new Error('Invalid Muse agent identity');
  return join(agentsRoot, agentId, 'muse-data');
}

export function museSessionsRoot(agentId: string, agentsRoot?: string): string {
  return join(museDataHome(agentId, agentsRoot), 'muse', 'sessions');
}

/** Whether `path` is a Muse session transcript (`…/muse-data/muse/sessions/<id>/session.jsonl`). */
export function isMuseSessionPath(path: string): boolean {
  return path.includes('/muse-data/muse/sessions/') && path.endsWith('/session.jsonl');
}

export function museSessionId(path: string): string {
  return basename(dirname(path));
}

/** Only root logs at YYYY/MM/DD/UUID/session.jsonl; never select a subagent. A folder that may not be read goes to `onDenied`. */
export async function listMuseSessionPaths(agentId: string, agentsRoot?: string, onDenied?: (folder: string) => void): Promise<string[]> {
  let dirs = [museSessionsRoot(agentId, agentsRoot)];
  for (let depth = 0; depth < 4; depth++) {
    const children = await Promise.all(dirs.map(async dir => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(reportDenied<Dirent[]>(dir, [], onDenied));
      return entries.filter(entry => entry.isDirectory()).map(entry => join(dir, entry.name));
    }));
    dirs = children.flat();
  }
  const logs = await Promise.all(dirs.map(async dir => {
    const path = join(dir, 'session.jsonl');
    const info = await stat(path).catch(reportDenied(dir, null, onDenied));
    return info?.isFile() ? { path, id: basename(dir) } : null;
  }));
  // UUIDv7 order is creation order; activity in an older session must not steal resume.
  return logs.filter(log => log !== null).sort((a, b) => b.id.localeCompare(a.id)).map(log => log.path);
}

export async function resolveMuseSessionPath(agentId: string, agentsRoot?: string): Promise<string | null> {
  return (await listMuseSessionPaths(agentId, agentsRoot))[0] ?? null;
}

/** Legacy runtime introspection interface is synchronous; server resolvers use the async door above. */
export function resolveMuseSessionPathSync(agentId: string): string | null {
  let dirs = [museSessionsRoot(agentId)];
  for (let depth = 0; depth < 4; depth++) {
    dirs = dirs.flatMap(dir => {
      try {
        return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(dir, entry.name));
      } catch { return []; }
    });
  }
  return dirs.sort((a, b) => basename(b).localeCompare(basename(a))).map(dir => join(dir, 'session.jsonl')).find(path => {
    try { return statSync(path).isFile(); } catch { return false; }
  }) ?? null;
}
