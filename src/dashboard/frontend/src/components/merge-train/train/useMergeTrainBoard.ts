/**
 * Data hooks for the `MergeTrain` component (PAN-4753 WI-10).
 *
 * `useMergeTrainBoard` reads `GET /api/merge-train/board` (WI-7), one query
 * per placement (`all` or one project key), polled every 15 s while the
 * surface is on screen. The board's batch part runs one UAT stack probe per
 * batch, so it never polls faster. Every mutation invalidates the
 * `['merge-train','board']` prefix so every placement refreshes. The project
 * train write (Train switch, project settings Merge train control) instead
 * goes through `useApplyProjectTrainWrite` (PAN-5363), which patches the
 * board and settings caches with the server-confirmed value and then
 * invalidates only the board, so the switch never flickers back to a stale
 * read (PAN-5688: the settings query already holds the confirmed value).
 *
 * `useMergeRuns` polls `GET /api/merge-queue` every 3 s, and only while a car
 * or strike is merging, so the step tracker advances between board polls.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { useOpening } from '../../../lib/useOpening';
import { MergeTrainRequestError, fetchJson } from '../mergeTrainApi';
import type { BoardProject, MergeStepKey, MergeTrainBoard, UatGenerationPayload } from './boardTypes';

/** Prefix every board query shares; invalidate it after a mutation. */
export const MERGE_TRAIN_BOARD_KEY = ['merge-train', 'board'] as const;

export function boardQueryKey(projectKey?: string): readonly string[] {
  return [...MERGE_TRAIN_BOARD_KEY, projectKey ?? 'all'];
}

export function boardUrl(projectKey?: string): string {
  return projectKey
    ? `/api/merge-train/board?project=${encodeURIComponent(projectKey)}`
    : '/api/merge-train/board';
}

function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

/**
 * The board with every list present, so a malformed or partial answer (an
 * older server, a proxy error page parsed as `{}`) renders as empty instead
 * of throwing inside every placement that reads it.
 */
export function normalizeBoard(raw: unknown): MergeTrainBoard {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Partial<MergeTrainBoard>;
  return {
    masterEnabled: body.masterEnabled !== false,
    projects: list<BoardProject>(body.projects)
      .filter((p) => p && typeof p.projectKey === 'string')
      .map((p) => ({
        ...p,
        window: p.window ?? null,
        manualMerge: p.manualMerge ?? null,
        notices: list<string>(p.notices),
        cars: list(p.cars),
        strikes: list(p.strikes),
        batches: list(p.batches),
        recent: list(p.recent),
      })),
  };
}

export function useMergeTrainBoard({ projectKey, active, enabled = true }: { projectKey?: string; active: boolean; enabled?: boolean }) {
  const opening = useOpening(projectKey);
  return useQuery({
    queryKey: boardQueryKey(projectKey),
    queryFn: async () => normalizeBoard(await fetchJson<unknown>(boardUrl(projectKey), opening())),
    refetchInterval: active ? 15_000 : false,
    enabled,
  });
}

const IN_PLAY = new Set(['assembling', 'ready', 'superseded']);

/** Cars, strikes, a batch in play, an error or a notice: anything worth a line. */
export function hasSomethingToMerge(project: BoardProject): boolean {
  return project.cars.length > 0
    || project.strikes.length > 0
    || project.batches.some((b) => IN_PLAY.has(b.status))
    || !!project.error
    || (project.notices ?? []).length > 0;
}

/** What `MergeTrainLine` says of a project: that the read failed, the project with something to merge, or nothing. */
export function whatToMerge(board: MergeTrainBoard | undefined, isError: boolean, projectKey: string): { failed: boolean; project?: BoardProject } {
  return { failed: isError && !board, project: board?.projects.find((p) => p.projectKey === projectKey && hasSomethingToMerge(p)) };
}

/** The place of `MergeTrainLine` in `useHeldLanes`, which measures the element with this as its `data-place`. */
export const TRAIN_PLACE = 'train';

/** PAN-8285: whether `MergeTrainLine` shows, for the page that keeps its place. `answered`: also after an error. It never polls. */
export function useMergeTrainShown(projectKey: string | undefined): { answered: boolean; shown: boolean } {
  const { data, isError, isFetched } = useMergeTrainBoard({ projectKey, active: false, enabled: projectKey !== undefined });
  const { failed, project } = whatToMerge(data, isError, projectKey ?? '');
  return { answered: isFetched, shown: failed || project !== undefined };
}

/** A DELETE with the dashboard's CSRF headers; throws the server's error text. */
export async function deleteJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { method: 'DELETE', headers: await dashboardMutationJsonHeaders() });
  const payload = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new MergeTrainRequestError(payload.error ?? `${url} → ${res.status}`, res.status);
  return payload;
}

/** Invalidates every board query (all placements). */
export function useInvalidateBoard(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: MERGE_TRAIN_BOARD_KEY });
  };
}

/** The answer of `POST /api/projects/:key/merge-train`. */
export interface ProjectTrainWrite { value: 'enabled' | 'disabled' | null; effective: boolean }

/** The project settings disclosure's read of the same override. */
export function projectTrainQueryKey(projectKey: string): readonly string[] {
  return ['project-merge-train', projectKey];
}

/**
 * PAN-5363: shows a confirmed project train write in every cached read of it.
 * Cancels in-flight board and settings reads first (cancelQueries reverts a
 * query to its pre-fetch state, which would undo an earlier patch), patches
 * the project's `override`/`enabled` in every board placement, sets the
 * settings query, then invalidates the board only, without waiting for the
 * refetch. PAN-5688: the settings query is not invalidated, because it already
 * holds the server-confirmed value and a failed refetch would replace it with
 * `{ value: null }`.
 */
export function useApplyProjectTrainWrite(): (projectKey: string, write: ProjectTrainWrite) => Promise<void> {
  const queryClient = useQueryClient();
  return async (projectKey, write) => {
    const settingsKey = projectTrainQueryKey(projectKey);
    await Promise.all([
      queryClient.cancelQueries({ queryKey: MERGE_TRAIN_BOARD_KEY }),
      queryClient.cancelQueries({ queryKey: settingsKey }),
    ]);
    queryClient.setQueriesData<MergeTrainBoard>({ queryKey: MERGE_TRAIN_BOARD_KEY }, (board) => board && {
      ...board,
      projects: board.projects.map((p) => (p.projectKey === projectKey
        ? { ...p, override: write.value, enabled: write.effective }
        : p)),
    });
    queryClient.setQueryData<ProjectTrainWrite>(settingsKey, write);
    void queryClient.invalidateQueries({ queryKey: MERGE_TRAIN_BOARD_KEY });
  };
}

/** A live batch whose members render inside the hero batch, not as cars. */
export function isHeroLiveStatus(status: UatGenerationPayload['status']): boolean {
  return status === 'ready' || status === 'assembling';
}

/** True when the car's `liveBatch` names a `ready`/`assembling` batch of the project. */
export function inLiveHeroBatch(
  car: { liveBatch: string | null },
  batches: readonly Pick<UatGenerationPayload, 'name' | 'status'>[],
): boolean {
  if (!car.liveBatch) return false;
  return batches.some((b) => b.name === car.liveBatch && isHeroLiveStatus(b.status));
}

/**
 * Totals across the board for a host's one-line summary: cars not inside a
 * live `ready`/`assembling` batch, batches ready to test, and strike PRs.
 */
export function trainTotals(board: MergeTrainBoard | undefined | null): { waiting: number; batchesReady: number; strikes: number } {
  let waiting = 0;
  let batchesReady = 0;
  let strikes = 0;
  for (const project of board?.projects ?? []) {
    waiting += project.cars.filter((car) => !inLiveHeroBatch(car, project.batches)).length;
    batchesReady += project.batches.filter((b) => b.status === 'ready').length;
    strikes += project.strikes.length;
  }
  return { waiting, batchesReady, strikes };
}

/** True when any car or strike on the board is merging. */
export function boardHasMerging(board: MergeTrainBoard | undefined | null): boolean {
  return (board?.projects ?? []).some((p) =>
    p.cars.some((c) => c.state === 'merging') || p.strikes.some((s) => s.state === 'merging'));
}

interface MergeRunEntry { issueId: string; phase: string; step?: string; notes?: string }

export interface LiveMergeRun { step: MergeStepKey | null; notes: string | null; failed: boolean; /** PAN-7238: it holds no merge slot; `notes` says what it waits for. */ waiting?: boolean }

const MERGE_STEP_KEYS = new Set<string>([
  'queued', 'validating-pr', 'preparing-work-agent', 'rebasing', 'stripping-planning',
  'verifying', 'reporting-statuses', 'squash-merging', 'post-merge-cleanup',
]);

/** Merge runs by upper-cased issue id; polls only while `active`. */
export function useMergeRuns(active: boolean): ReadonlyMap<string, LiveMergeRun> {
  const { data } = useQuery({
    queryKey: ['merge-train', 'merge-runs'],
    queryFn: () => fetchJson<{ runs?: MergeRunEntry[] }>('/api/merge-queue'),
    enabled: active,
    refetchInterval: active ? 3_000 : false,
  });
  const runs = new Map<string, LiveMergeRun>();
  if (!active) return runs;
  for (const run of data?.runs ?? []) {
    runs.set(run.issueId.toUpperCase(), {
      step: run.step && MERGE_STEP_KEYS.has(run.step) ? (run.step as MergeStepKey) : null,
      notes: run.notes ?? null,
      failed: run.phase === 'failed',
      waiting: run.phase === 'queued',
    });
  }
  return runs;
}

/** A clock that re-renders every `intervalMs` while `enabled`. */
export function useNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, enabled]);
  return now;
}

/**
 * Whether no merge backend (GitHub App or `gh` CLI) is configured, from
 * `GET /api/merge-train/merge-backend`. Carried over from the retired view so
 * the operator still learns why nothing merges.
 */
export function useMergeBackendUnavailable(active: boolean): boolean {
  const query = useQuery({
    queryKey: ['merge-train-merge-backend'],
    queryFn: () => fetchJson<{ available?: boolean }>('/api/merge-train/merge-backend'),
    refetchInterval: active ? 60_000 : false,
    retry: false,
  });
  return query.data?.available === false;
}
