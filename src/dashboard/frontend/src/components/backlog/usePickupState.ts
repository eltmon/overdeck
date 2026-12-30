import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { pauseAfterFailure } from '../../lib/readAgain';
import { postPickupLabels } from './pickupLabelAnswer';
import type { PickupConstraint, PickupFacts } from './pickupStatus';

// PAN-6327: the pickup state of ONE issue and its mutations, in one hook.
// It fetches GET /api/backlog/issue-state (query key ['backlog-issue-state', id],
// shared by the header chip, the next-step button and the pickup panel, so one
// request serves all three), keeps an optimistic copy of the operator labels and
// the gate, and invalidates both its own cache and ['backlog-sequence'] after a
// change so every surface stays in sync. Moved from PickupGateControls.tsx; the
// optimistic copy is a patch over the server response instead of a sync effect.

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
  /** PAN-8032: the sequencer's condition, for example "stale"; null when the issue is not ranked. */
  condition: string | null;
}

function isIssueStateBody(value: unknown): value is Omit<IssueStateResponse, 'rank' | 'autoPickupBacklog' | 'activeBookMember' | 'constraint' | 'condition'> & Partial<IssueStateResponse> {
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
 * condition: null.
 */
export function parseIssueStateResponse(value: unknown): IssueStateResponse | null {
  if (!isIssueStateBody(value)) return null;
  return {
    ...value,
    rank: typeof value.rank === 'number' ? value.rank : null,
    autoPickupBacklog: value.autoPickupBacklog === true,
    activeBookMember: value.activeBookMember === true,
    constraint: parseConstraint(value.constraint),
    condition: typeof value.condition === 'string' ? value.condition : null,
  };
}

function normalizeGate(gate: unknown): PickupFacts['gate'] {
  return gate === 'promote' || gate === 'vetoed' ? gate : 'auto';
}

export type PickupLabelField = 'ready' | 'parked' | 'blocksMain' | 'released' | 'objection';
type OptimisticPatch = Partial<Pick<PickupFacts, PickupLabelField | 'gate'>>;

export interface PickupStateHook {
  isLoading: boolean; error: unknown; loaded: boolean;
  facts: PickupFacts;
  inSequence: boolean; rank: number | null; autoPickupBacklog: boolean; activeBookMember: boolean;
  /** PAN-6395: why pickup holds the issue back, or null. */
  constraint: PickupConstraint | null;
  condition: string | null;
  busy: boolean;
  toggleLabel(field: PickupLabelField, value: boolean): Promise<void>;
  setGate(gate: 'auto' | 'promote' | 'vetoed'): Promise<void>;
  dismissObjection(): Promise<void>;
  parkOnObjection(): Promise<void>;
}

/** The read of one issue's pickup state. A failed one waits before it asks again (PAN-8032). */
export function pickupStateQuery(issueId: string) {
  return {
    queryKey: ['backlog-issue-state', issueId],
    queryFn: async (): Promise<IssueStateResponse> => {
      const r = await fetch(`/api/backlog/issue-state?issueId=${encodeURIComponent(issueId)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const parsed = parseIssueStateResponse(await r.json());
      if (!parsed) throw new Error('Invalid pickup state response');
      return parsed;
    },
    staleTime: 10_000,
    ...pauseAfterFailure(false),
  };
}

export function usePickupState(issueId: string, enabled = true): PickupStateHook {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery<IssueStateResponse>({ ...pickupStateQuery(issueId), enabled });

  const [busy, setBusy] = useState(false);
  // Optimistic labels and gate. A patch belongs to the server response it was
  // made against; a newer response from the server replaces it, which is what the
  // old sync effect did, without setting state inside an effect.
  const [optimistic, setOptimistic] = useState<{ base: IssueStateResponse | undefined; patch: OptimisticPatch }>({ base: undefined, patch: {} });
  const patch = optimistic.base === data ? optimistic.patch : {};

  function applyPatch(next: OptimisticPatch) {
    const base = qc.getQueryData<IssueStateResponse>(['backlog-issue-state', issueId]);
    setOptimistic((prev) => ({ base, patch: prev.base === base ? { ...prev.patch, ...next } : next }));
  }

  function invalidate() {
    void qc.invalidateQueries({ queryKey: ['backlog-issue-state', issueId] });
    void qc.invalidateQueries({ queryKey: ['backlog-sequence'] });
  }

  // Busy for the length of one request. Promise.finally, not try/finally: the
  // React Compiler skips a try without a catch.
  async function whileBusy(run: () => Promise<void>) {
    setBusy(true);
    await run().finally(() => setBusy(false));
  }

  async function toggleLabel(field: PickupLabelField, value: boolean) {
    applyPatch({ [field]: value });
    await whileBusy(async () => {
      const answer = await postPickupLabels(issueId, { [field]: value });
      if (!answer.ok) {
        toast.error(answer.error);
        setOptimistic({ base: undefined, patch: {} });
      } else if (answer.note) toast.info(answer.note);
      invalidate();
    });
  }

  async function parkOnObjection() {
    await toggleLabel('objection', false);
    await toggleLabel('parked', true);
  }

  async function setGate(v: 'auto' | 'promote' | 'vetoed') {
    applyPatch({ gate: v });
    await whileBusy(async () => {
      await fetch('/api/backlog/sequence/gate', {
        method: 'POST', headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ issueId, gate: v }),
      });
      invalidate();
    });
  }

  const server = data?.state;
  const gate = patch.gate ?? normalizeGate(server?.gate);
  // The server's vetoed is "vetoed label OR gate vetoed" (classifyIssue). Keep the
  // label part and recompute the gate part from the optimistic gate.
  const vetoedByLabel = server ? server.vetoed && normalizeGate(server.gate) !== 'vetoed' : false;
  const facts: PickupFacts = {
    ready: patch.ready ?? server?.ready === true,
    parked: patch.parked ?? server?.parked === true,
    blocksMain: patch.blocksMain ?? server?.blocksMain === true,
    released: patch.released ?? server?.released === true,
    objection: patch.objection ?? server?.objection === true,
    gate,
    planned: server?.planned === true,
    vetoed: vetoedByLabel || gate === 'vetoed',
    inPipeline: server?.inPipeline === true,
    ...(server?.epic === true ? { epic: true } : {}),
  };

  return {
    isLoading, error, loaded: !!data,
    facts,
    inSequence: data?.inSequence === true,
    rank: data?.rank ?? null,
    autoPickupBacklog: data?.autoPickupBacklog === true,
    activeBookMember: data?.activeBookMember === true,
    constraint: data?.constraint ?? null,
    condition: data?.condition ?? null,
    busy,
    toggleLabel,
    setGate,
    dismissObjection: () => toggleLabel('objection', false),
    parkOnObjection,
  };
}
