/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `listRunningAgentsSync` (async: `listRunningAgents`): 6 sites in cli/commands/health.ts,
 *   cli/commands/status.ts, lib/cloister/concurrency.ts, lib/parked/resolver.ts.
 * It blocks on a child process: never call it from src/dashboard/** or src/lib/cloister/** (FR-8).
 * Long lists name files under src/; `node scripts/audit-effect-boundary.mjs --json --usage` has the lines.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { Effect } from 'effect';
import { FsError, TmuxError } from '../errors.js';
import type { AgentStatus } from '@overdeck/contracts';
import type { AgentState, Role } from '../agents.js';
import { getAgentState, isRole, normalizeAgentId } from '../agents.js';
import { killSession, listSessionsSync } from '../tmux.js';
import { getRuntimeCensus, getRuntimeCensusSnapshot } from '../runtime-census.js';
import { AGENTS_DIR } from '../paths.js';
// PAN-3917/lint:circular: agent-state.ts's write side chains back to
// agents.ts (via registry/feature-registry-population.ts); import the
// read-only leaf so this pure query module doesn't close that cycle.
import { getAgentStateFilePath, listAgentStatesAsync, listAgentStatesSync } from './agent-state-read.js';
import { removeAgentStateDir } from './state-dir-removal.js';

export function listRunningAgentsSync(): (AgentState & { tmuxActive: boolean })[] {
  // Match liveness against ALL overdeck-socket sessions, not just `agent-*`.
  // Agent state dirs are named by role prefix (planning-/agent-/conv-/strike-);
  // getAgentSessions only returns `agent-*`, so planning/conv/strike sessions
  // would always read tmuxActive:false and get dropped by the enrichment poller.
  const census = getRuntimeCensusSnapshot();
  const tmuxNames = census
    ? census.sessionNames
    : new Set(listSessionsSync().map((session) => session.name));
  const tmuxUnavailable = census?.tmuxAvailable === false;

  return listAgentStatesSync().map((state) => {
    const normalizedId = normalizeAgentId(state.id);
    return {
      ...state,
      id: normalizedId,
      tmuxActive: tmuxUnavailable || tmuxNames.has(normalizedId),
    };
  });
}

/**
 * List all agents (scanned from each ~/.overdeck/agents/<id>/state.json) with
 * optional filtering. PAN-3917: the SQLite mirror is gone; the per-agent JSON
 * file is the only copy.
 */
export function listAgentStates(options?: { status?: AgentStatus; role?: Role }): AgentState[] {
  return listAgentStatesSync()
    .filter((state) => {
      if (options?.status && state.status !== options.status) return false;
      if (options?.role && state.role !== options.role) return false;
      return true;
    });
}


export const listRunningAgents = (): Effect.Effect<(AgentState & { tmuxActive: boolean })[], FsError | TmuxError> =>
  Effect.gen(function* () {
    // PAN-3917: authoritative registry is the per-agent state.json file, scanned
    // via listAgentStatesAsync (no SQLite mirror any more; PAN-6440 made it async).
    //
    // TRAP — `tmuxActive` reflects whether THIS process can see the agent's tmux
    // session on the `overdeck` socket. A one-off `tsx -e`/CLI process may not;
    // unavailable census evidence deliberately fails open rather than declaring
    // every agent dead. Trust the dashboard server's view (it owns the socket) or
    // check the tmux session directly with `tmux -L overdeck list-sessions`.
    //
    // Use the UNFILTERED session list (not getAgentSessions, which is `agent-*`
    // only): agent state dirs carry role prefixes (planning-/agent-/conv-/strike-),
    // and planning/conv/strike sessions must read tmuxActive:true so the
    // enrichment poller scans them for AskUserQuestion / pending input (PAN-1395).
    const [runtimeCensus, states] = yield* Effect.promise(() =>
      Promise.all([getRuntimeCensus(), listAgentStatesAsync()]),
    );
    const tmuxNames = runtimeCensus.sessionNames;

    return states.map((state) => {
      const normalizedId = normalizeAgentId(state.id);
      return {
        ...state,
        id: normalizedId,
        tmuxActive: !runtimeCensus.tmuxAvailable || tmuxNames.has(normalizedId),
      };
    });
  });

/**
 * PAN-1048 P2: async startup migration.
 *
 * The previous synchronous version used readdirSync, readFileSync,
 * killSession (sync tmux subprocess), and rmSync — all on the Node
 * event loop. Called from warnOnBareNumericIssueIds() during dashboard
 * read-model bootstrap, this blocked all HTTP/WebSocket/PTY traffic on
 * server startup while it scanned every agent dir, killed stale tmux
 * sessions, and recursively cleaned directories.
 *
 * This async variant does the same work using fs/promises and the
 * already-async killSessionAsync() so the bootstrap path no longer
 * stalls the event loop.
 */
export async function dropLegacyAgentStatesMissingRoleAsync(): Promise<number> {
  if (!existsSync(AGENTS_DIR)) return 0;

  const fsp = await import('fs/promises');
  let entries: string[];
  try {
    entries = await fsp.readdir(AGENTS_DIR);
  } catch {
    return 0;
  }

  let dropped = 0;
  await Promise.all(
    entries.map(async (entry) => {
      const dirPath = join(AGENTS_DIR, entry);
      let stat;
      try {
        stat = await fsp.stat(dirPath);
      } catch {
        return;
      }
      if (!stat.isDirectory()) return;

      const agentId = normalizeAgentId(entry);
      const stateFile = getAgentStateFilePath(agentId);
      let raw: { role?: unknown };
      try {
        const contents = await fsp.readFile(stateFile, 'utf8');
        raw = JSON.parse(contents) as { role?: unknown };
      } catch {
        return;
      }
      if (isRole(raw.role)) return;

      try { await Effect.runPromise(killSession(agentId)); } catch { /* best effort */ }
      try {
        await removeAgentStateDir(dirPath);
        dropped++;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[agents] Failed to drop legacy agent state ${agentId}: ${msg}`);
      }
    }),
  );

  return dropped;
}

/**
 * Scan ~/.overdeck/agents/ for state files with bare numeric issueIds
 * (e.g. "484" instead of "PAN-484") and log warnings to stderr.
 *
 * These workspaces were created before the pan- prefix convention and may
 * cause cross-tracker pollution if their in_review transition is triggered.
 * Called once at server startup to surface legacy state files.
 */
/**
 * PAN-1048 P2: bootstrap-path migration is async.
 *
 * Sweeps legacy state files missing a `role` field and warns on bare
 * numeric issueIds. Both passes used to be synchronous (readdirSync,
 * readFileSync, killSession, rmSync), which blocked the dashboard
 * server's event loop on startup. The async version scans the same
 * directory once per concern and uses fs/promises throughout.
 */
export async function warnOnBareNumericIssueIds(): Promise<void> {
  const droppedLegacyAgents = await dropLegacyAgentStatesMissingRoleAsync();
  if (droppedLegacyAgents > 0) {
    console.warn(`[agents] Dropped ${droppedLegacyAgents} legacy agent state file(s) missing role`);
  }

  if (!existsSync(AGENTS_DIR)) return;

  const fsp = await import('fs/promises');
  let entries: string[];
  try {
    entries = await fsp.readdir(AGENTS_DIR);
  } catch {
    return;
  }

  const legacy: string[] = [];
  await Promise.all(
    entries.map(async (entry) => {
      const dirPath = join(AGENTS_DIR, entry);
      try {
        const stat = await fsp.stat(dirPath);
        if (!stat.isDirectory()) return;
      } catch {
        return;
      }
      const state = getAgentState(entry);
      if (state?.issueId && /^\d+$/.test(state.issueId)) {
        legacy.push(`${entry} (issueId: "${state.issueId}")`);
      }
    }),
  );

  if (legacy.length > 0) {
    console.warn(
      `[agents] WARNING: ${legacy.length} agent state file(s) have bare numeric issueIds ` +
      `(created before the pan- prefix convention). These agents will not be able to ` +
      `transition tracker state. Consider removing or updating them:\n` +
      legacy.map(l => `  ~/.overdeck/agents/${l}`).join('\n')
    );
  }
}
