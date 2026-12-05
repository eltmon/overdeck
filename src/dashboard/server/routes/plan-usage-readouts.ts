/**
 * PAN-6058: plan-usage readouts beyond the snapshot route.
 *
 * - `GET /api/plan-usage/machines` (admin, like `/api/fleet/usage`): this
 *   machine's snapshot first, then each linked machine's, by label. An online
 *   link is asked for `GET /api/plan-usage?passive=1` (2.5 s), so the read
 *   never keeps that machine's poller awake. Only when the operator opens or
 *   picks a machine: no timer, no cache file (D-11). An older peer answers
 *   404 and gets an explicit row, and so does a peer whose snapshot does not
 *   decode (an older plan-usage contract).
 * - `GET /api/plan-usage/tightest` (`read:state`): the fullest window of any
 *   provider's active account (`tightestLimit`, shared with `/m` and the
 *   desktop tray). It records no client interest, so the tray's poll never
 *   keeps the plan-usage poller awake.
 */
import { PlanUsageSnapshot as PlanUsageSnapshotSchema, tightestLimit, type PlanUsageSnapshot } from '@overdeck/contracts';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { linkFetch } from '../../../lib/anywhere/link-client.js';
import { listLinks, type MachineLink } from '../../../lib/anywhere/link-store.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { currentLinkSupervisor } from '../services/anywhere-boot.js';
import { connectingStatusSource, type LinkStatusSource } from '../services/machine-link-service.js';
import { getPlanUsageSnapshot, redactSnapshotEmails } from '../services/plan-usage-service.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { refuseFleetRequest } from './machines-fleet.js';

export const PLAN_USAGE_PEER_TIMEOUT_MS = 2_500;

export interface PlanUsageMachineRow {
  environmentId: string;
  label: string;
  self: boolean;
  state: string;
  snapshot: PlanUsageSnapshot | null;
  error: string | null;
}

export interface PlanUsageReadoutDeps {
  self: () => Promise<{ environmentId: string; label: string }>;
  snapshot: () => PlanUsageSnapshot | null;
  links: () => Promise<MachineLink[]>;
  status: LinkStatusSource['status'];
  fetchPeer: (environmentId: string, path: string, signal: AbortSignal) => Promise<{ status: number; json: unknown }>;
}

export const defaultPlanUsageReadoutDeps = (): PlanUsageReadoutDeps => ({
  self: async () => {
    const identity = await ensureEnvironmentIdentity();
    return { environmentId: identity.environmentId, label: identity.label };
  },
  snapshot: getPlanUsageSnapshot,
  links: listLinks,
  status: (linkId) => (currentLinkSupervisor() ?? connectingStatusSource).status(linkId),
  fetchPeer: (environmentId, path, signal) => linkFetch(environmentId, path, { actor: 'operator', signal }),
});

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  // AbortController + setTimeout rather than AbortSignal.timeout, so fake timers drive it in tests.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLAN_USAGE_PEER_TIMEOUT_MS);
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const decodeSnapshot = Schema.decodeUnknownOption(PlanUsageSnapshotSchema);

async function readPeer(link: MachineLink, deps: PlanUsageReadoutDeps): Promise<Pick<PlanUsageMachineRow, 'snapshot' | 'error'>> {
  try {
    const response = await withTimeout((signal) => deps.fetchPeer(link.environmentId, '/api/plan-usage?passive=1', signal));
    if (response.status === 404) return { snapshot: null, error: 'This machine runs an Overdeck without plan usage' };
    if (response.status === 200) {
      const decoded = decodeSnapshot(response.json);
      if (Option.isSome(decoded)) return { snapshot: redactSnapshotEmails(decoded.value), error: null };
      return { snapshot: null, error: 'This machine runs an older Overdeck; update it to see its usage here' };
    }
  } catch {
    // Timeout or transport failure: reported below.
  }
  return { snapshot: null, error: 'Could not read this machine' };
}

/** Every machine's plan usage, this machine first; peers are read once, now. */
export async function buildPlanUsageMachines(deps: PlanUsageReadoutDeps = defaultPlanUsageReadoutDeps()): Promise<{ machines: PlanUsageMachineRow[] }> {
  const [self, links] = await Promise.all([deps.self(), deps.links()]);
  const own = deps.snapshot();
  const rows: PlanUsageMachineRow[] = [{
    ...self, self: true, state: 'self',
    snapshot: own ? redactSnapshotEmails(own) : null,
    error: own ? null : 'Plan usage is still loading',
  }];
  const peers = links.filter((link) => !link.revokedAt).sort((a, b) => a.label.localeCompare(b.label));
  rows.push(...await Promise.all(peers.map(async (link): Promise<PlanUsageMachineRow> => {
    const state = deps.status(link.id).state;
    const base = { environmentId: link.environmentId, label: link.label, self: false, state };
    if (state !== 'online') return { ...base, snapshot: null, error: 'Offline' };
    return { ...base, ...await readPeer(link, deps) };
  })));
  return { machines: rows };
}

const getPlanUsageMachinesRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/machines',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnauthorizedDashboardRequest(request));
    if (refused) return refused;
    return jsonResponse(yield* Effect.promise(() => buildPlanUsageMachines()));
  }),
);

/** The tightest limit of the published snapshot; never records client interest. */
export function planUsageTightest(snapshot: PlanUsageSnapshot | null = getPlanUsageSnapshot()) {
  if (snapshot === null) return { generatedAt: null, tightest: null };
  return { generatedAt: snapshot.generatedAt, tightest: tightestLimit(redactSnapshotEmails(snapshot)) };
}

const getPlanUsageTightestRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/tightest',
  Effect.sync(() => jsonResponse(planUsageTightest())),
);

export const planUsageReadoutsRouteLayer = Layer.mergeAll(getPlanUsageMachinesRoute, getPlanUsageTightestRoute);
