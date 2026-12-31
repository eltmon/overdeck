/**
 * WAL Import — scan project repos and import cost events through the overdeck cost door
 *
 * Called:
 * - On `pan up` (after startup) to pick up events written by other developers
 * - By `pan sync-costs` CLI command for on-demand sync
 */

import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { Effect } from 'effect';
import { listProjectsSync } from '../projects.js';
import type { CostEvent } from './events.js';
import { CostDoorLive, CostWriter, type CostEvent as OverdeckCostEvent } from '../overdeck/cost.js';
import type { IssueId } from '../overdeck/issues.js';

const DEFAULT_EVENTS_SUBDIR = '.pan/events';

export interface SyncResult {
  /** Total events imported across all projects */
  imported: number;
  /** Total duplicates skipped (already in DB) */
  duplicates: number;
  /** Files processed */
  filesScanned: number;
  /** Per-project breakdown */
  byProject: Record<string, { imported: number; duplicates: number; files: number }>;
  /** Any errors encountered (non-fatal) */
  errors: string[];
}

/**
 * Import every project's cost WAL into the cost store. Per-file errors are
 * collected in `result.errors` rather than thrown.
 */
export async function syncWalFromAllProjects(): Promise<SyncResult> {
  const result: SyncResult = {
    imported: 0,
    duplicates: 0,
    filesScanned: 0,
    byProject: {},
    errors: [],
  };

  const projects = listProjectsSync();

  for (const { key, config } of projects) {
    const repoPath = config.events_repo ?? config.path;
    const eventsSubdir = config.events_path ?? DEFAULT_EVENTS_SUBDIR;
    const eventsDir = join(repoPath, eventsSubdir);

    if (!existsSync(eventsDir)) continue;

    const projectStats = { imported: 0, duplicates: 0, files: 0 };

    let files: string[];
    try {
      files = (await readdir(eventsDir)).filter(f => f.endsWith('.jsonl'));
    } catch (err) {
      result.errors.push(`${key}: failed to read events dir: ${err}`);
      continue;
    }

    for (const file of files) {
      const filePath = join(eventsDir, file);
      const events = await parseWalFile(filePath, result.errors);
      if (events.length === 0) continue;

      try {
        const { inserted, duplicates } = await recordCostEventsThroughOverdeck(events, filePath);
        projectStats.imported += inserted;
        projectStats.duplicates += duplicates;
        projectStats.files++;
        result.filesScanned++;
      } catch (err) {
        result.errors.push(`${key}/${file}: import failed: ${err}`);
      }
    }

    if (projectStats.files > 0 || projectStats.imported > 0) {
      result.byProject[key] = projectStats;
      result.imported += projectStats.imported;
      result.duplicates += projectStats.duplicates;
    }
  }

  return result;
}

// ============== Helpers ==============

/** Test seam: exported so tests can check the WAL row mapping (PAN-6056). */
export function toOverdeckCostEvent(event: CostEvent, sourceFile: string): OverdeckCostEvent {
  return {
    ts: new Date(event.ts),
    issueId: event.issueId ? (event.issueId as IssueId) : null,
    agentId: event.agentId ?? null,
    sessionId: event.sessionId ?? null,
    sessionType: event.sessionType ?? null,
    provider: event.provider ?? null,
    model: event.model ?? null,
    input: event.input ?? 0,
    output: event.output ?? 0,
    cacheRead: event.cacheRead ?? 0,
    cacheWrite: event.cacheWrite ?? 0,
    cost: event.cost ?? 0,
    requestId: event.requestId ?? null,
    sourceFile,
    effort: event.effort ?? null,
    accountKey: event.accountKey ?? null,
    cacheWrite1h: event.cacheWrite1h ?? null,
    contextTokens: event.contextTokens ?? null,
    costBasis: event.costBasis ?? null,
    ...(event.correction ? { correction: event.correction, cacheWriteKnown: event.cacheWriteKnown } : {}),
  };
}

async function recordCostEventsThroughOverdeck(
  events: CostEvent[],
  sourceFile: string,
): Promise<{ inserted: number; duplicates: number }> {
  let inserted = 0;
  let duplicates = 0;
  for (const event of events) {
    const didInsert = await Effect.runPromise(
      CostWriter.use((writer) => writer.record(toOverdeckCostEvent(event, sourceFile))).pipe(
        Effect.provide(CostDoorLive),
      ),
    );
    if (didInsert) inserted++;
    else duplicates++;
  }
  return { inserted, duplicates };
}

async function parseWalFile(filePath: string, errors: string[]): Promise<CostEvent[]> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (err) {
    errors.push(`Failed to read ${filePath}: ${err}`);
    return [];
  }

  const events: CostEvent[] = [];
  const lines = content.split('\n').filter(l => l.trim());

  for (const line of lines) {
    try {
      const event = JSON.parse(line) as CostEvent;
      // Basic validation
      if (event.ts && event.agentId && event.issueId && event.model) {
        events.push(event);
      }
    } catch {
      // Skip malformed lines
    }
  }

  return events;
}
