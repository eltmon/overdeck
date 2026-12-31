/**
 * PAN-8314: the landings of blockers, for any process. Only the dashboard knows whether main is green, so it registers
 * its reader here; the deacon and the CLI ask it over localhost. Without an answer there are no entries, and the closed
 * rule applies.
 *
 * It must not import `resolver.ts` or `release-prereqs.ts`: both read landings here.
 */
import { parseIssueId } from '../issue-id.js';
import type { BlockerLanding } from './blocker-landing.js';

export type BlockerLandingSource = (issueIds: readonly string[]) => Promise<ReadonlyMap<string, BlockerLanding>>;

/** What `GET /api/backlog/blocker-landings` takes in one request. */
export const MAX_LANDING_IDS = 200;
export const LANDING_REQUEST_TIMEOUT_MS = 5_000;
const STATES = new Set(['landed', 'main-checking', 'main-red', 'main-unknown', 'taken-back']);

let source: BlockerLandingSource | null = null;

/** The dashboard calls this once. Null takes it back. */
export function setBlockerLandingSource(next: BlockerLandingSource | null): void {
  source = next;
}

function parseLanding(value: unknown): BlockerLanding | null {
  const { state, why } = (value ?? {}) as { state?: unknown; why?: unknown };
  if (state === 'more-to-land') return typeof why === 'string' ? { state, why } : null;
  return typeof state === 'string' && STATES.has(state) ? { state } as BlockerLanding : null;
}

async function askDashboard(ids: readonly string[]): Promise<Array<[string, BlockerLanding]>> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('the dashboard did not answer in time'));
      abort.abort();
    }, LANDING_REQUEST_TIMEOUT_MS);
  });
  const ask = async (): Promise<unknown> => {
    // Lazy: the dashboard, which never asks itself, does not need the client.
    const { dashboardFetch } = await import('../dashboard-client/agent-credential.js');
    const response = await dashboardFetch(`/api/backlog/blocker-landings?issues=${ids.map(encodeURIComponent).join(',')}`, { signal: abort.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  try {
    const { landings } = await Promise.race([ask(), late]) as { landings?: unknown };
    if (typeof landings !== 'object' || landings === null) return [];
    return Object.entries(landings).flatMap(([id, value]): Array<[string, BlockerLanding]> => {
      const landing = parseLanding(value);
      return landing ? [[id.toUpperCase(), landing]] : [];
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** By upper-case id. An id without an entry keeps the closed rule. Never throws. */
export async function readBlockerLandings(issueIds: readonly string[]): Promise<ReadonlyMap<string, BlockerLanding>> {
  const ids = [...new Set(issueIds.map((id) => id.toUpperCase()))].filter((id) => parseIssueId(id) !== null);
  if (ids.length === 0) return new Map();
  if (source) return source(ids).catch(() => new Map<string, BlockerLanding>());
  const parts = Array.from({ length: Math.ceil(ids.length / MAX_LANDING_IDS) }, (_, index) => ids.slice(index * MAX_LANDING_IDS, (index + 1) * MAX_LANDING_IDS));
  return new Map((await Promise.all(parts.map(askDashboard))).flat());
}
