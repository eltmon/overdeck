import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { pauseAfterFailure } from '../../lib/readAgain';
import type { PickupConstraint, PickupFacts } from './pickupStatus';
import { writePickupLabels, type PickupLabelBody } from './pickupWrites';

// PAN-6327: the pickup state of ONE issue, from GET /api/backlog/issue-state. The
// top of the issue, "Why it waits" and "Plan ahead" share the query key
// ['backlog-issue-state', id], so one request serves all three.

interface IssueStateFacts {
  ready: boolean; planned: boolean; parked: boolean; vetoed: boolean;
  blocksMain: boolean; inPipeline: boolean; released: boolean; objection: boolean;
  gate: 'auto' | 'promote' | 'vetoed';
  epic?: boolean;
}

export interface IssueStateResponse {
  issueId: string; state: IssueStateFacts; gate: string; planning: string | null; inSequence: boolean;
  rank: number | null; autoPickupBacklog: boolean; activeBookMember: boolean;
  /** PAN-6395: the dependency or zone wait; null when none, or from a server that sends none. */
  constraint: PickupConstraint | null;
  /** PAN-8078: the server could not check the wait, so `constraint: null` says nothing. False from a server that sends none. */
  constraintUnread: boolean;
  /** PAN-8032: the sequencer's condition, for example "stale"; null when the issue is not ranked. */
  condition: string | null;
}

function isIssueStateBody(value: unknown): value is Omit<IssueStateResponse, 'rank' | 'autoPickupBacklog' | 'activeBookMember' | 'constraint' | 'constraintUnread' | 'condition'> & Partial<IssueStateResponse> {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<IssueStateResponse>;
  return (
    typeof candidate.issueId === 'string' &&
    !!candidate.state &&
    typeof candidate.state === 'object' &&
    typeof (candidate.state as Partial<IssueStateFacts>).ready === 'boolean' &&
    typeof (candidate.state as Partial<IssueStateFacts>).planned === 'boolean' &&
    typeof (candidate.state as Partial<IssueStateFacts>).parked === 'boolean' &&
    typeof (candidate.state as Partial<IssueStateFacts>).blocksMain === 'boolean' &&
    typeof (candidate.state as Partial<IssueStateFacts>).released === 'boolean' &&
    typeof (candidate.state as Partial<IssueStateFacts>).objection === 'boolean' &&
    typeof candidate.gate === 'string' &&
    (typeof candidate.planning === 'string' || candidate.planning === null) &&
    typeof candidate.inSequence === 'boolean'
  );
}

/** PAN-6395: keep a constraint only when it has a kind this client knows. */
function parseConstraint(value: unknown): PickupConstraint | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<PickupConstraint> & { kind?: unknown };
  if (candidate.kind === 'blocked-by' && Array.isArray((candidate as { blockers?: unknown }).blockers)) return candidate as PickupConstraint;
  if (candidate.kind === 'zone-busy' && typeof (candidate as { holder?: unknown }).holder === 'string') return candidate as PickupConstraint;
  return null;
}

/**
 * Validates the response. A server older than PAN-6327 (seen during a rolling
 * restart) lacks rank, autoPickupBacklog and activeBookMember: default them.
 * One older than PAN-6395 sends no constraint, and one older than PAN-8032 no
 * condition: null. One older than PAN-8078 sends no constraintUnread: false.
 */
export function parseIssueStateResponse(value: unknown): IssueStateResponse | null {
  if (!isIssueStateBody(value)) return null;
  return {
    ...value,
    rank: typeof value.rank === 'number' ? value.rank : null,
    autoPickupBacklog: value.autoPickupBacklog === true,
    activeBookMember: value.activeBookMember === true,
    constraint: parseConstraint(value.constraint),
    constraintUnread: value.constraintUnread === true,
    condition: typeof value.condition === 'string' ? value.condition : null,
  };
}

function normalizeGate(gate: unknown): PickupFacts['gate'] {
  return gate === 'promote' || gate === 'vetoed' ? gate : 'auto';
}

export interface PickupStateHook {
  loaded: boolean; error: unknown;
  /**
   * The first read is over, with an answer or a failure (PAN-8089). It stays true while a failed read is tried
   * again, when the query is pending once more and has no error.
   */
  answered: boolean;
  facts: PickupFacts;
  inSequence: boolean; autoPickupBacklog: boolean; activeBookMember: boolean;
  /** PAN-6395: why pickup holds the issue back, or null. */
  constraint: PickupConstraint | null;
  condition: string | null;
  /** A write of this view is on its way. */
  busy: boolean;
  write(body: PickupLabelBody): Promise<void>;
}

/** How long a read may take, with its body. Then it has failed, and the top of the issue shows its button (PAN-8078). */
const READ_LIMIT_MS = 5_000;

/** Its own abort, not the signal of React Query: a drawer that closes would then end a read that others share. */
async function readIssueState(issueId: string, signal: AbortSignal): Promise<IssueStateResponse> {
  const r = await fetch(`/api/backlog/issue-state?issueId=${encodeURIComponent(issueId)}`, { signal });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const parsed = parseIssueStateResponse(await r.json());
  if (!parsed) throw new Error('Invalid pickup state response');
  return parsed;
}

/** The read of one issue's pickup state. A failed one waits before it asks again (PAN-8032). */
export function pickupStateQuery(issueId: string) {
  return {
    queryKey: ['backlog-issue-state', issueId],
    queryFn: (): Promise<IssueStateResponse> => {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The server did not answer in time'));
          abort.abort();
        }, READ_LIMIT_MS);
      });
      return Promise.race([readIssueState(issueId, abort.signal), late]).finally(() => clearTimeout(timer));
    },
    staleTime: 10_000,
    ...pauseAfterFailure(false),
  };
}

export function usePickupState(issueId: string, enabled = true): PickupStateHook {
  const queryClient = useQueryClient();
  const { data, error, isFetched } = useQuery<IssueStateResponse>({ ...pickupStateQuery(issueId), enabled });
  const [busy, setBusy] = useState(false);

  async function write(body: PickupLabelBody) {
    setBusy(true);
    await writePickupLabels(queryClient, issueId, body);
    setBusy(false);
  }

  const server = data?.state;
  return {
    loaded: !!data, error, answered: isFetched,
    facts: {
      ready: server?.ready === true,
      planned: server?.planned === true,
      parked: server?.parked === true,
      vetoed: server?.vetoed === true,
      blocksMain: server?.blocksMain === true,
      inPipeline: server?.inPipeline === true,
      released: server?.released === true,
      objection: server?.objection === true,
      gate: normalizeGate(server?.gate),
      ...(server?.epic === true ? { epic: true } : {}),
    },
    inSequence: data?.inSequence === true,
    autoPickupBacklog: data?.autoPickupBacklog === true,
    activeBookMember: data?.activeBookMember === true,
    constraint: data?.constraint ?? null,
    condition: data?.condition ?? null,
    busy,
    write,
  };
}
