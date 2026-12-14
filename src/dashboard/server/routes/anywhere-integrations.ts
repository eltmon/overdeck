/**
 * `/api/anywhere/integrations` (PAN-6528): the management routes behind Settings → Anywhere →
 * Integrations and `pan integrations`.
 *
 * Admin only (no `route-scopes.ts` row, D-1), and never from a channel: one machine must not edit
 * the account's installs through another machine's dashboard. Every answer, refusals included,
 * carries `Cache-Control: no-store` (NFR-1).
 *
 * `GET /api/anywhere/integrations` reads the installs cache (D-3; `?fresh=1` sends one
 * `integration-list`, whose answer also refills the cache), the recorded requests of the booted
 * ledger store (D-2, newest first), the directory state, this machine's environment id and the
 * delegation opt-in (D-12). When the installs cannot be read it still answers 200 with
 * `installs: null` and `installsError`.
 *
 * Errors map through one table (D-5, PRD 6.3). Log lines carry the route and an error code only:
 * never a token, an install URL or a member name.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { DirectoryMachineView, IntegrationInstallView } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { currentDirectoryClient } from '../services/directory-client.js';
import { currentIntegrationInstalls } from '../services/integration-installs.js';
import { currentIntegrationLedger, type RecordedRequest } from '../services/integration-ledger.js';
import { INTEGRATION_OFFLINE_MESSAGE, IntegrationRequestError, requestIntegration } from '../services/integration-requests.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

export interface IntegrationInstallRow extends IntegrationInstallView {
  /** Where this install's events go. `label` is the directory's machine label, null when unknown. */
  readonly target: { readonly thisMachine: boolean; readonly label: string | null };
}

export type IntegrationRequestRow = RecordedRequest;

export interface IntegrationsResponse {
  readonly directory: { readonly signedIn: boolean; readonly state: 'off' | 'connecting' | 'online' | 'refused' };
  readonly environmentId: string;
  /** null when the list could not be read; installsError then says why. */
  readonly installs: readonly IntegrationInstallRow[] | null;
  readonly installsError: { readonly code: string; readonly message: string } | null;
  /** Newest first, at most 100. */
  readonly requests: readonly IntegrationRequestRow[];
  readonly delegation: { readonly linear: boolean };
}

export interface IntegrationInstallsResponse {
  readonly installs: readonly IntegrationInstallRow[];
}

export interface IntegrationInstallUrlResponse {
  readonly url: string;
  readonly expiresAt: number;
}

export interface IntegrationMember {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
}

export interface IntegrationMembersResponse {
  readonly members: readonly IntegrationMember[];
  readonly truncated: boolean;
}

const CHANNEL_REFUSAL = 'A linked machine cannot manage this account\'s integrations here';

function noStore(response: HttpServerResponse.HttpServerResponse): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
}

function json(data: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return noStore(jsonResponse(data, { status }));
}

/** A channel request first (403), then the dashboard credential check; null when the request may proceed. */
function refuse(request: HttpServerRequest.HttpServerRequest, mutation: boolean): HttpServerResponse.HttpServerResponse | null {
  if (channelOfRequest(request) !== null) return json({ error: CHANNEL_REFUSAL, code: 'channel' }, 403);
  const refused = mutation ? rejectUnsafeDashboardMutationRequest(request) : rejectUnauthorizedDashboardRequest(request);
  return refused ? noStore(refused) : null;
}

/** PRD 6.3: the HTTP status of an `IntegrationRequestError` code. */
export function statusOfIntegrationError(code: string): number {
  switch (code) {
    case 'bad_frame':
      return 400;
    case 'unknown_install':
      return 404;
    case 'not_target_machine':
    case 'reconnect_required':
    case 'allowlist_full':
    case 'unknown_machine':
      return 409;
    case 'offline':
    case 'integration_not_configured':
    case 'unauthorized':
      return 503;
    case 'timeout':
      return 504;
    default:
      return 502;
  }
}

/** D-5: an `IntegrationRequestError` answers its own fixed message; anything else is a logged 500 without its text. */
function errorAnswer(error: unknown, route: string): HttpServerResponse.HttpServerResponse {
  if (error instanceof IntegrationRequestError) {
    return json({ error: error.message, code: error.code }, statusOfIntegrationError(error.code));
  }
  console.warn(`[integrations] ${route} internal`);
  return json({ error: 'Integration request failed', code: 'internal' }, 500);
}

function installRowOf(view: IntegrationInstallView, thisEnvironmentId: string, machines: readonly DirectoryMachineView[]): IntegrationInstallRow {
  const label = machines.find((machine) => machine.environmentId === view.environmentId)?.label ?? null;
  return { ...view, target: { thisMachine: view.environmentId === thisEnvironmentId, label } };
}

function directoryMachines(): readonly DirectoryMachineView[] {
  return currentDirectoryClient()?.status().machines ?? [];
}

/** The account's installs as rows, from the cache or (`fresh`) from one `integration-list`. */
async function readInstalls(fresh: boolean, environmentId: string): Promise<readonly IntegrationInstallRow[]> {
  const cache = currentIntegrationInstalls();
  if (!cache) throw new IntegrationRequestError('offline', INTEGRATION_OFFLINE_MESSAGE);
  const views = fresh ? (await requestIntegration(currentDirectoryClient(), { type: 'integration-list' })).installs : await cache.list();
  const machines = directoryMachines();
  return views.map((view) => installRowOf(view, environmentId, machines));
}

async function recordedRequests(): Promise<readonly IntegrationRequestRow[]> {
  const ledger = currentIntegrationLedger();
  if (!ledger) return [];
  try {
    // Copy before reversing: the snapshot is the store's own cached array.
    return [...(await ledger.snapshot()).requests].reverse();
  } catch {
    console.warn('[integrations] GET /api/anywhere/integrations ledger_unreadable');
    return [];
  }
}

async function linearDelegationEnabled(): Promise<boolean> {
  try {
    return (await loadConfigNoMigration()).config.integrations.linear.delegation === true;
  } catch {
    return false;
  }
}

export async function buildIntegrationsResponse(fresh: boolean): Promise<IntegrationsResponse> {
  const status = currentDirectoryClient()?.status();
  const { environmentId } = await ensureEnvironmentIdentity();
  let installs: readonly IntegrationInstallRow[] | null = null;
  let installsError: IntegrationsResponse['installsError'] = null;
  try {
    installs = await readInstalls(fresh, environmentId);
  } catch (error) {
    if (!(error instanceof IntegrationRequestError)) throw error;
    installsError = { code: error.code, message: error.message };
  }
  return {
    directory: { signedIn: status?.signedIn ?? false, state: status?.state ?? 'off' },
    environmentId,
    installs,
    installsError,
    requests: await recordedRequests(),
    delegation: { linear: await linearDelegationEnabled() },
  };
}

const listRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const fresh = new URL(request.url, 'http://localhost').searchParams.get('fresh') === '1';
    return yield* Effect.promise(() =>
      buildIntegrationsResponse(fresh).then(
        (body) => json(body),
        (error: unknown) => errorAnswer(error, 'GET /api/anywhere/integrations'),
      ),
    );
  }),
);

export const anywhereIntegrationsRouteLayer = Layer.mergeAll(listRoute);
