import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { getDerivedIssueState, loadIssueStatesForIssues } from '../../services/derived-issue-state.js';
import { getSharedIssueService } from '../../services/issue-service-singleton.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import type { ResourceStack } from './stacks.js';

export type ReclaimCandidateKind = 'stack' | 'venv' | 'docker-prune' | 'exited-container';

export interface ReclaimCandidate {
  kind: ReclaimCandidateKind;
  label: string;
  why: string;
  ramBytes: number;
  diskBytes: number;
  action: string;
  issueId?: string;
}

export interface ReclaimPayload {
  reclaimCandidates: ReclaimCandidate[];
  reclaimTotals: {
    ramBytes: number;
    diskBytes: number;
  };
  reclaimThresholdBytes: number;
}

export interface ReclaimAgentLike {
  issueId?: string | null;
  hasLiveTmuxSession?: boolean;
}

export interface ReclaimVenvCandidate {
  issueId: string;
  path: string;
  diskBytes: number;
}

const RECLAIM_THRESHOLD_BYTES = 500 * 1024 ** 2;
const VENV_THRESHOLD_BYTES = 1024 ** 3;

let cachedVenvCandidates: ReclaimVenvCandidate[] = [];
let venvDelete: (path: string) => Promise<void> = async (path) => {
  await rm(path, { recursive: true, force: true });
};
const CLOSED_ISSUE_CACHE_TTL_MS = 60_000;
const closedIssueCache = new Map<string, { closed: boolean; expiresAt: number }>();
/** Test seam (PAN-6438 D11): when set, every closed-issue read goes through it. */
let customIssueClosedReader: ((issueId: string) => Promise<boolean>) | null = null;
let projectRootReader: () => string = () => resolve(process.cwd(), '..', '..');

export function buildReclaimPayload(
  stacks: ResourceStack[],
  agents: ReclaimAgentLike[],
  options: {
    venvs?: ReclaimVenvCandidate[];
    /**
     * Issues whose work is over (derived state `merged` or `closed`). The
     * caller loads these — this function stays pure so the grouping and
     * threshold logic is testable without a forge.
     */
    closedIssueIds?: ReadonlySet<string>;
  } = {},
): ReclaimPayload {
  const closedIssueIds = options.closedIssueIds ?? new Set<string>();
  const liveIssueIds = new Set(
    agents
      .filter((agent) => agent.hasLiveTmuxSession === true)
      .map((agent) => agent.issueId?.toUpperCase())
      .filter((issueId): issueId is string => Boolean(issueId)),
  );

  const candidates: ReclaimCandidate[] = [
    ...stacks
      .filter((stack) => stack.issueId && isClosedStack(stack) && !liveIssueIds.has(stack.issueId.toUpperCase()))
      .map((stack): ReclaimCandidate => ({
        kind: 'stack',
        label: stack.issueId ?? stack.composeProject,
        why: 'Issue is merged or closed and no live agent references it.',
        ramBytes: stack.aggregates.memoryBytes,
        diskBytes: stack.aggregates.diskBytes,
        action: `GET /api/resources/stacks/${stack.issueId}/teardown-estimate`,
        issueId: stack.issueId ?? undefined,
      })),
    ...(options.venvs ?? cachedVenvCandidates)
      .filter((venv) => venv.diskBytes >= VENV_THRESHOLD_BYTES && closedIssueIds.has(venv.issueId.toUpperCase()))
      .map((venv): ReclaimCandidate => ({
        kind: 'venv',
        label: `${venv.issueId} virtualenv`,
        why: 'Closed issue has an orphaned workspace .venv over 1 GB.',
        ramBytes: 0,
        diskBytes: venv.diskBytes,
        action: `DELETE /api/resources/venvs/${venv.issueId}`,
        issueId: venv.issueId,
      })),
  ];

  return {
    reclaimCandidates: candidates,
    reclaimTotals: {
      ramBytes: candidates.reduce((sum, candidate) => sum + candidate.ramBytes, 0),
      diskBytes: candidates.reduce((sum, candidate) => sum + candidate.diskBytes, 0),
    },
    reclaimThresholdBytes: RECLAIM_THRESHOLD_BYTES,
  };
}

export function setReclaimVenvCandidatesForTests(candidates: ReclaimVenvCandidate[]): void {
  cachedVenvCandidates = candidates.map((candidate) => ({ ...candidate }));
}

export function setReclaimIssueClosedReaderForTests(reader: (issueId: string) => Promise<boolean>): void {
  customIssueClosedReader = reader;
  closedIssueCache.clear();
}

export function setReclaimVenvDeleteForTests(deleteFn: (path: string) => Promise<void>): void {
  venvDelete = deleteFn;
}

export function setReclaimProjectRootForTests(projectRoot: string): void {
  projectRootReader = () => projectRoot;
}

export function resetReclaimForTests(): void {
  cachedVenvCandidates = [];
  venvDelete = async (path) => {
    await rm(path, { recursive: true, force: true });
  };
  customIssueClosedReader = null;
  closedIssueCache.clear();
  projectRootReader = () => resolve(process.cwd(), '..', '..');
}

export const deleteResourceVenvRoute = HttpRouter.add(
  'DELETE',
  '/api/resources/venvs/:issue',
  httpHandler(Effect.gen(function* () {
    const params = (yield* HttpRouter.schemaParams<{ issue: string }>()) as { issue: string };
    return yield* deleteResourceVenvEffect(params.issue);
  })),
);

export function deleteResourceVenvEffect(issue: string): Effect.Effect<ReturnType<typeof jsonResponse>, never, never> {
  return Effect.gen(function* () {
    const issueId = issue.toUpperCase();
    // The authoritative single-issue read, never the cache-first batch answer.
    const finished = yield* Effect.promise(() => (customIssueClosedReader ? customIssueClosedReader(issueId) : isIssueFinished(issueId)));
    if (!finished) {
      return jsonResponse({ ok: false, error: `${issueId} is not closed; refusing to delete workspace venv.` }, { status: 409 });
    }
    const venvPath = join(projectRootReader(), 'workspaces', `feature-${issueId.toLowerCase()}`, '.venv');
    yield* Effect.tryPromise({
      try: () => venvDelete(venvPath),
      catch: (error) => error,
    }).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    return jsonResponse({ ok: true, issueId, path: venvPath });
  });
}

/** A stack whose issue is finished: the PR merged, or the issue closed. */
export function isClosedStack(stack: ResourceStack): boolean {
  return stack.state === 'merged' || stack.state === 'closed';
}

/** Derived (FR-6): the work is over when the PR merged or the issue closed. */
async function isIssueFinished(issueId: string): Promise<boolean> {
  const derived = await getDerivedIssueState(issueId);
  return derived.state === 'merged' || derived.state === 'closed';
}

/** Issue ids of the cached venv candidates — what `loadClosedIssueIds` needs. */
export function listReclaimVenvIssueIds(venvs?: ReclaimVenvCandidate[]): string[] {
  return (venvs ?? cachedVenvCandidates).map((venv) => venv.issueId.toUpperCase());
}

/** IssueDataService's derived answer (an O(1) map read): true/false when known, null when it has none. */
function closedFromIssueService(issueId: string): boolean | null {
  try {
    const service = getSharedIssueService();
    const derived = typeof service.getDerivedState === 'function' ? service.getDerivedState(issueId) : null;
    if (derived) return derived.state === 'merged' || derived.state === 'closed';
  } catch {
    // No issue service yet (early boot, tests).
  }
  return null;
}

/**
 * PAN-6438: the subset of these issues whose work is over, for
 * `buildReclaimPayload`, with no per-issue `gh` or pane read. Order:
 * IssueDataService's derived cache, a 60 s per-id cache, then one batched
 * `loadIssueStatesForIssues` call for the rest.
 */
export async function loadClosedIssueIds(issueIds: Iterable<string>): Promise<ReadonlySet<string>> {
  const closed = new Set<string>();
  const ids = [...new Set([...issueIds].map((id) => id.toUpperCase()))];
  if (ids.length === 0) return closed;
  if (customIssueClosedReader) {
    const reader = customIssueClosedReader;
    const results = await Promise.allSettled(ids.map(async (id) => [id, await reader(id)] as const));
    for (const outcome of results) {
      if (outcome.status === 'fulfilled' && outcome.value[1]) closed.add(outcome.value[0]);
    }
    return closed;
  }
  const now = Date.now();
  const missing: string[] = [];
  for (const id of ids) {
    const known = closedFromIssueService(id);
    if (known !== null) {
      if (known) closed.add(id);
      continue;
    }
    const cached = closedIssueCache.get(id);
    if (cached && cached.expiresAt > now) {
      if (cached.closed) closed.add(id);
      continue;
    }
    missing.push(id);
  }
  if (missing.length === 0) return closed;
  try {
    const states = await loadIssueStatesForIssues(missing);
    const expiresAt = Date.now() + CLOSED_ISSUE_CACHE_TTL_MS;
    for (const id of missing) {
      // An id the batch left out (its project's read failed, or no project) is retried next call.
      if (!states.has(id)) continue;
      const state = states.get(id)?.state;
      const isClosed = state === 'merged' || state === 'closed';
      closedIssueCache.set(id, { closed: isClosed, expiresAt });
      if (isClosed) closed.add(id);
    }
  } catch {
    // A failed batch leaves these ids "not closed" for this build only (nothing cached).
  }
  return closed;
}
