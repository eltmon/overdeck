/**
 * Client for the integration management routes (PAN-6528 WI-7a, FR-1): `/api/anywhere/integrations`
 * and its install, members, allowlist and uninstall routes. The wire types mirror
 * `src/dashboard/server/routes/anywhere-integrations.ts` (D-4). Every fetcher returns
 * `{ status, body }` (see anywhereApi.ts) so the panel can show the server's error text.
 */
import type { IntegrationInstallView, IntegrationUser } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { apiError, type ApiResult, isOk } from './anywhereApi';

export interface IntegrationInstallRow extends IntegrationInstallView {
  /** Where this install's events go. `label` is the directory's machine label, null when unknown. */
  readonly target: { readonly thisMachine: boolean; readonly label: string | null };
}

export interface IntegrationRequestRow {
  readonly at: number;
  readonly deliveryId: string;
  readonly provider: string;
  readonly installationId: string;
  readonly action: string;
  readonly disposition: 'run' | 'dashboard';
  readonly actorId: string;
  readonly subject: { readonly tracker: string; readonly ref: string; readonly url: string | null } | null;
}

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

export const INTEGRATIONS_QUERY_KEY = ['anywhere-integrations'] as const;

/** Thrown by `loadIntegrations`; `status` lets the panel tell a 403 from other failures. */
export class IntegrationsLoadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationsLoadError';
  }
}

async function readResult<T>(response: Response): Promise<ApiResult<T>> {
  const body = (await response.json().catch(() => null)) as T | { error?: string } | null;
  return { status: response.status, body };
}

async function send<T>(method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<ApiResult<T>> {
  return readResult(
    await fetch(path, {
      method,
      headers: await dashboardMutationJsonHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

const enc = encodeURIComponent;

function installPath(provider: string, workspaceId: string): string {
  return `/api/anywhere/integrations/${enc(provider)}/${enc(workspaceId)}`;
}

/** `fresh` asks the directory again instead of reading this machine's cache (D-3). */
export async function fetchIntegrations(fresh: boolean): Promise<ApiResult<IntegrationsResponse>> {
  return readResult(await fetch(fresh ? '/api/anywhere/integrations?fresh=1' : '/api/anywhere/integrations'));
}

/** Query function for `INTEGRATIONS_QUERY_KEY`: the cached view, or a thrown `IntegrationsLoadError`. */
export async function loadIntegrations(): Promise<IntegrationsResponse> {
  const result = await fetchIntegrations(false);
  if (!isOk(result)) throw new IntegrationsLoadError(result.status, apiError(result));
  return result.body;
}

/** Install or reconnect: a single-use URL that opens Linear's install page. */
export function startInstall(provider: 'linear'): Promise<ApiResult<IntegrationInstallUrlResponse>> {
  return send('POST', '/api/anywhere/integrations/install', { provider });
}

export function uninstallIntegration(provider: string, workspaceId: string): Promise<ApiResult<IntegrationInstallsResponse>> {
  return send('DELETE', installPath(provider, workspaceId));
}

export function setAllowlist(
  provider: string,
  workspaceId: string,
  edit: { readonly add: readonly IntegrationUser[]; readonly remove: readonly string[] },
): Promise<ApiResult<IntegrationInstallsResponse>> {
  return send('POST', `${installPath(provider, workspaceId)}/allowlist`, edit);
}

export async function fetchMembers(provider: string, workspaceId: string): Promise<ApiResult<IntegrationMembersResponse>> {
  return readResult(await fetch(`${installPath(provider, workspaceId)}/members`));
}
