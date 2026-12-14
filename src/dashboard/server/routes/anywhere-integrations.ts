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
 * `installs: null` and `installsError`. `POST /api/anywhere/integrations/install` answers a
 * single-use install URL (install and reconnect). `GET …/:provider/:workspaceId/members` lists the
 * Linear workspace's members, only on the install's target machine (D-6).
 *
 * Errors map through one table (D-5, PRD 6.3). Log lines carry the route and an error code only:
 * never a token, an install URL or a member name.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { DELEGATION_PROVIDERS, type DirectoryMachineView, type IntegrationInstallView, type IntegrationProvider } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { currentDirectoryClient } from '../services/directory-client.js';
import { currentIntegrationInstalls } from '../services/integration-installs.js';
import { currentIntegrationLedger, type RecordedRequest } from '../services/integration-ledger.js';
import { INTEGRATION_OFFLINE_MESSAGE, IntegrationRequestError, requestIntegration } from '../services/integration-requests.js';
import { currentIntegrationTokens, ProviderUnauthorizedError } from '../services/integration-tokens.js';
import { INTEGRATION_USER_ID_RE, LinearApiError, listLinearMembers } from '../services/linear-agent-api.js';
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

const RECONNECT_MESSAGE = 'Linear refused the access token; reconnect the installation';

/**
 * D-5: an `IntegrationRequestError` or `LinearApiError` answers its own fixed message; a
 * `ProviderUnauthorizedError` that survived the token client's retry asks for a reconnect (PRD 6.3);
 * anything else is a logged 500 without its text.
 */
function errorAnswer(error: unknown, route: string): HttpServerResponse.HttpServerResponse {
  if (error instanceof IntegrationRequestError) {
    return json({ error: error.message, code: error.code }, statusOfIntegrationError(error.code));
  }
  if (error instanceof LinearApiError) return json({ error: error.message, code: `linear_${error.code}` }, 502);
  if (error instanceof ProviderUnauthorizedError) return json({ error: RECONNECT_MESSAGE, code: 'reconnect_required' }, 409);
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

/** The request body parsed as JSON, or `undefined` when it is missing or not JSON. */
function parseJsonBody(text: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** D-10: the install body is exactly `{ provider: "linear" }`, the only provider the Worker serves. */
function isLinearInstallBody(body: unknown): boolean {
  return isRecord(body) && Object.keys(body).length === 1 && body['provider'] === 'linear';
}

/** FR-5: a single-use install URL; the same route reconnects. The URL appears only in this body (NFR-1). */
const installRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/install',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    if (!isLinearInstallBody(body)) return json({ error: 'The body must be { "provider": "linear" }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      requestIntegration(currentDirectoryClient(), { type: 'integration-install-start', provider: 'linear' }).then(
        (answer) => json({ url: answer.url, expiresAt: answer.expiresAt } satisfies IntegrationInstallUrlResponse),
        (error: unknown) => errorAnswer(error, 'POST /api/anywhere/integrations/install'),
      ),
    );
  }),
);

/** D-10: `:provider` and `:workspaceId` checked; an error answer when either is bad. */
function installParams(params: Readonly<Record<string, string | undefined>>): { provider: IntegrationProvider; workspaceId: string } | HttpServerResponse.HttpServerResponse {
  const provider = params['provider'] ?? '';
  const workspaceId = params['workspaceId'] ?? '';
  if (!(DELEGATION_PROVIDERS as readonly string[]).includes(provider)) return json({ error: 'Unknown integration provider', code: 'bad_request' }, 400);
  if (!INTEGRATION_USER_ID_RE.test(workspaceId)) return json({ error: 'The workspace id is not valid', code: 'bad_request' }, 400);
  return { provider: provider as IntegrationProvider, workspaceId };
}

const UNKNOWN_INSTALL = 'Overdeck is not installed in that workspace';

function notTargetAnswer(label: string | null): HttpServerResponse.HttpServerResponse {
  const where = label ?? 'the machine this installation sends events to';
  return json({ error: `Only ${where} can read the Linear member list`, code: 'not_target_machine', targetLabel: label }, 409);
}

/** FR-3, D-6: checked locally (install known, this machine is its target) before any token request. */
async function membersAnswer(provider: IntegrationProvider, workspaceId: string): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  const tokens = currentIntegrationTokens();
  if (!cache || !tokens) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const install = await cache.get(provider, workspaceId);
  if (!install) return json({ error: UNKNOWN_INSTALL, code: 'unknown_install' }, 404);
  const label = directoryMachines().find((machine) => machine.environmentId === install.environmentId)?.label ?? null;
  if (install.environmentId !== (await ensureEnvironmentIdentity()).environmentId) return notTargetAnswer(label);
  try {
    const { members, truncated } = await listLinearMembers({ tokens }, workspaceId);
    return json({ members, truncated } satisfies IntegrationMembersResponse);
  } catch (error) {
    // The Worker moved the target meanwhile: the same answer as the local check.
    if (error instanceof IntegrationRequestError && error.code === 'not_target_machine') return notTargetAnswer(null);
    throw error;
  }
}

const membersRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations/:provider/:workspaceId/members',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const params = installParams(yield* HttpRouter.params);
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    return yield* Effect.promise(() =>
      membersAnswer(params.provider, params.workspaceId).catch((error: unknown) =>
        errorAnswer(error, 'GET /api/anywhere/integrations/:provider/:workspaceId/members'),
      ),
    );
  }),
);

export const anywhereIntegrationsRouteLayer = Layer.mergeAll(listRoute, installRoute, membersRoute);
