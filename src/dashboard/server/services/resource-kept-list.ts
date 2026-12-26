/**
 * Each project's last scanned issue list, kept over a restart (PAN-7251).
 *
 * After a start the scan reaches the projects one by one and needs about a
 * minute. Until a project was scanned, a reader that asks for kept rows gets
 * those of its last good scan, marked `kept`, with the time of that scan.
 *
 * A kept row says that the issue was in progress then, and nothing about now.
 * So it carries no derived state, agent, session, container or conversation:
 * those come from live reads only, and no merge, close or "needs you" can
 * follow from an old row. Only `?scan=1&kept=1` asks for them: a tab opened before
 * the update sends `scan=1` alone and could not mark them, and the CLI, the skills
 * and the Flywheel read the plain list.
 *
 * It is a cache in cache.db. Without it the page only says "loading" longer.
 */
import type { ResourceAllocatedIssue } from './resource-discovery-types.js';

export interface KeptListStore {
  getStale(tracker: string, cacheKey: string): { data: unknown; lastUpdatedAt: string } | null;
  set(tracker: string, cacheKey: string, data: unknown): void;
}

export interface KeptList {
  /** When the scan that found these rows ended. */
  at: string;
  rows: ResourceAllocatedIssue[];
}

const CACHE_TRACKER = 'resource-list';

let store: KeptListStore | null = null;
/** Read once per project and process: only a list from before the start is of use. */
const kept = new Map<string, KeptList | null>();

export function setKeptListStore(next: KeptListStore | null): void {
  store = next;
  kept.clear();
}

/** Call only after a scan that read everything: a partial list would come back as the last good one. */
export function keepProjectList(projectPath: string, rows: readonly ResourceAllocatedIssue[]): void {
  try {
    store?.set(CACHE_TRACKER, projectPath, rows);
  } catch (error) {
    console.warn('[resource-discovery] could not keep the issue list:', error instanceof Error ? error.message : String(error));
  }
}

function withoutLiveFacts(row: ResourceAllocatedIssue): ResourceAllocatedIssue {
  return {
    ...row,
    kept: true,
    status: 'idle',
    agentStatus: null,
    state: null,
    resourceDetails: {
      ...row.resourceDetails, tmuxSessionCount: 0, dockerContainerCount: 0, remoteAgent: null, conversations: [],
    },
  };
}

function isRow(value: unknown): value is ResourceAllocatedIssue {
  const row = value as Partial<ResourceAllocatedIssue> | null;
  return typeof row?.issueId === 'string' && typeof row.projectName === 'string'
    && Array.isArray(row.resourceSources) && Array.isArray(row.resourceDetails?.prs);
}

/** The project's list from before this start, or null when none is stored or it cannot be read. */
export function keptProjectList(projectPath: string): KeptList | null {
  if (!store) return null;
  const known = kept.get(projectPath);
  if (known !== undefined) return known;
  let list: KeptList | null = null;
  try {
    const entry = store.getStale(CACHE_TRACKER, projectPath);
    if (entry && Array.isArray(entry.data) && entry.data.every(isRow)) {
      list = { at: entry.lastUpdatedAt, rows: entry.data.map(withoutLiveFacts) };
    }
  } catch (error) {
    console.warn('[resource-discovery] could not read the kept issue list:', error instanceof Error ? error.message : String(error));
  }
  kept.set(projectPath, list);
  return list;
}
