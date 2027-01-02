/**
 * Client for the Overdeck Anywhere routes (PAN-4445): paired devices, pairing
 * links, trusted addresses and the Anywhere status. These call the same server
 * routes as `pan pair` and `pan devices`. Webhook triggers (PAN-4648) use
 * `/api/triggers`, the routes behind `pan triggers`.
 *
 * Every fetcher returns `{ status, body }` so a caller can branch on 403 (a
 * paired device's session cannot create pairing links or add addresses).
 */
import type { DirectoryPlan, McpSignInApproval, PeerOwner, PeerOwnersResponse } from '@overdeck/contracts';
import type { EnvironmentDescriptor } from '@overdeck/contracts';

import { firstVisitSession } from '../../../lib/firstVisitSession';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { AccessTokensForbiddenError, type AccessTokenRecord } from '../sections/accessTokensShared';

export interface DeviceRow {
  id: string;
  name: string;
  /** 'phone' for a paired phone app record (PAN-4835); absent on an older server. */
  kind?: 'device' | 'phone';
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export type AnywhereVaultState = 'off' | 'locked' | 'rotation-pending' | 'ready';

export type AnywhereAction =
  | { kind: 'pair-dialog' }
  | { kind: 'settings-section'; section: 'session-vault' }
  | { kind: 'tailscale-setup' }
  | { kind: 'none'; docsUrl?: string };

/** Mirrors `TailscaleNextStep` in src/lib/tailscale/state.ts, plus `not-installed`. */
export type AnywhereTailscaleStep =
  | 'not-installed'
  | 'install'
  | 'start-daemon'
  | 'operator'
  | 'login'
  | 'enable-https'
  | 'serve'
  | 'protect'
  | 'ready';

export interface AnywhereProblem {
  code: 'identity-unreadable' | 'no-reachable-address' | 'vault-locked' | 'vault-rotation-pending' | 'tailscale-serve-unprotected';
  message: string;
  action: AnywhereAction;
}

/** Mirrors `AnywhereStatus` in src/lib/remote-access/anywhere-status.ts. */
export interface AnywhereStatus {
  machine: { environmentId: string; label: string } | null;
  addresses: Array<{ origin: string; loopback: boolean }>;
  devices: { active: number };
  vault: { state: AnywhereVaultState; backend: string | null };
  /** PAN-4645: the enforced require_token_mint and why it is on by itself; absent on older servers. */
  tokenMint?: { effective: boolean; configured: boolean; autoReasons: string[] };
  problems: AnywhereProblem[];
  /** Tailscale on this machine (PAN-1254 FR-9). */
  tailscale: { nextStep: AnywhereTailscaleStep; serveUrl: string | null; magicDnsName: string | null };
  /** Who is asking (PAN-4455 D-3); null when no credential resolves. */
  viewer: { kind: 'root-session' | 'device' | 'token' | 'internal-token' | 'machine' | null };
  /** The overdeck.ai directory (PAN-2356); null when signed out; absent on older servers. */
  directory?: { state: 'off' | 'connecting' | 'online' | 'refused'; plan: DirectoryPlan | null; url: string | null; refusal: string | null } | null;
  /** The relay add-on (PAN-2356); null when the plan has no relay; absent on older servers. */
  relay?: { using: boolean; bytesUsed: number; capBytes: number; stopped: boolean } | null;
}

export interface PairingLinkBody {
  credential: string;
  expiresAt: string;
  pairingPath: string;
}

export interface ApiResult<T> {
  status: number;
  body: T | { error?: string } | null;
}

export const ANYWHERE_DEVICES_QUERY_KEY = ['anywhere-devices'] as const;
export const ANYWHERE_STATUS_QUERY_KEY = ['anywhere-status'] as const;
export const ANYWHERE_ENVIRONMENT_QUERY_KEY = ['anywhere-environment'] as const;
/** Shared with `sections/AccessTokensSection` so a revoke or mint refreshes both surfaces. */
export const ANYWHERE_ACCESS_TOKENS_QUERY_KEY = ['access-tokens'] as const;
export const ANYWHERE_TRIGGERS_QUERY_KEY = ['anywhere-triggers'] as const;

/** The default scopes of an MCP token (PAN-4649 D-4649-3); mirrors MCP_DEFAULT_SCOPES in src/lib/mcp/server.ts. */
export const MCP_DEFAULT_SCOPES = ['read:state', 'read:conversations', 'operate'] as const;

/** An MCP OAuth sign-in's access level (PAN-4946); mirrors OAUTH_LEVELS in src/lib/mcp/oauth-flow.ts. */
export const MCP_OAUTH_LEVELS = ['read', 'message', 'operate', 'approve'] as const;
export type McpOAuthLevel = (typeof MCP_OAUTH_LEVELS)[number];

/** Mirrors LEVEL_LABELS in src/lib/mcp/oauth-flow.ts. */
export const MCP_OAUTH_LEVEL_LABELS: Readonly<Record<McpOAuthLevel, string>> = {
  read: 'Read only',
  message: 'Can message',
  operate: 'Can operate',
  approve: 'Can approve',
};

export function isMcpOAuthLevel(value: unknown): value is McpOAuthLevel {
  return (MCP_OAUTH_LEVELS as readonly unknown[]).includes(value);
}

/** Mirrors `PendingApprovalView` in src/lib/mcp/oauth-service.ts. */
export type { McpSignInApproval };

/** Mirrors `SignInView` in src/lib/mcp/oauth-service.ts. */
export interface McpSignIn {
  familyId: string;
  clientId: string;
  clientName: string;
  level: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string;
  headless: boolean;
  /** PAN-6240 D-8: the client registered through the shared address mcp.overdeck.ai. */
  sharedAddress: boolean;
}

export const MCP_OAUTH_APPROVALS_QUERY_KEY = ['mcp-oauth-approvals'] as const;
export const MCP_SIGN_INS_QUERY_KEY = ['mcp-oauth-sign-ins'] as const;

export interface CreatedAccessToken {
  token: string;
  record: { id: string; name: string; scopes: string[] };
}

/** Mirrors `PublicTrigger` in src/lib/triggers/store.ts. No secret ever reaches the client in a list. */
export interface TriggerRow {
  id: string;
  name: string;
  target:
    | { kind: 'conversation'; conversation: string }
    | { kind: 'project'; projectKey: string; model?: string; harness?: string; effort?: string }
    /** PAN-6508: runs Jira issues of a project; created with `pan triggers add --jira-project`. */
    | { kind: 'jira'; projectKey: string; startLabel: string; allowedActors: Array<{ id: string; name: string }> }
    /** PAN-8192: starts a rule of a managed bot; created with `pan triggers add --bot-rule`. */
    | { kind: 'bot-rule'; ruleId: string }
    /** PAN-8197: the events of Composio; the Bots page makes and removes it. */
    | { kind: 'bot-apps' };
  template: string | null;
  verify: 'none' | 'github' | 'stripe' | 'composio';
  signingSecretSet: boolean;
  createdAt: string;
  /** The overdeck.ai inbox that holds events while this machine is offline (PAN-2356). */
  inbox?: { id: string; createdAt: string } | null;
}

export interface TriggersList {
  triggers: TriggerRow[];
  funnel: { port: number; baseUrl: string | null; command: string };
}

async function readResult<T>(response: Response): Promise<ApiResult<T>> {
  const body = (await response.json().catch(() => null)) as T | { error?: string } | null;
  return { status: response.status, body };
}

/** The `error` text of a failed result, or a fallback naming the status. */
export function apiError(result: ApiResult<unknown>): string {
  const body = result.body as { error?: unknown } | null;
  return typeof body?.error === 'string' ? body.error : `Request failed (${result.status})`;
}

export function isOk<T>(result: ApiResult<T>): result is { status: number; body: T } {
  return result.status >= 200 && result.status < 300 && result.body !== null;
}

export async function fetchDevices(): Promise<ApiResult<{ devices: DeviceRow[] }>> {
  return readResult(await fetch('/api/devices'));
}

export async function revokeDevice(id: string): Promise<ApiResult<{ ok: true; device: DeviceRow }>> {
  return readResult(await fetch(`/api/devices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  }));
}

export async function fetchAnywhereStatus(): Promise<ApiResult<AnywhereStatus>> {
  await firstVisitSession();
  return readResult(await fetch('/api/anywhere/status'));
}

export async function fetchEnvironment(): Promise<ApiResult<EnvironmentDescriptor>> {
  return readResult(await fetch('/api/environment'));
}

/** Query function for `['anywhere-environment']`: this machine's descriptor, or a thrown error. */
export async function loadEnvironment(): Promise<EnvironmentDescriptor> {
  const result = await fetchEnvironment();
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body;
}

/** "Expires in N minutes · works once" for a pairing code. */
export function pairingExpiresInText(expiresAt: number): string {
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  return `Expires in ${minutes} minute${minutes === 1 ? '' : 's'} · works once`;
}

/**
 * A future timestamp as "in N minute(s)" / "in N hour(s)" / "in N day(s)", or
 * "expired" once past (PAN-4946 review — `formatRelativeTime` is "ago"-only
 * and reads every future timestamp as "just now").
 */
export function expiresInText(expiresAt: string, now: Date = new Date()): string {
  const diffMs = new Date(expiresAt).getTime() - now.getTime();
  if (diffMs <= 0) return 'expired';
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

export async function issuePairingLink(): Promise<ApiResult<PairingLinkBody>> {
  return readResult(await fetch('/api/pairing/credentials', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({}),
  }));
}

export async function addTrustedAddress(origin: string): Promise<ApiResult<{ origin: string; added: boolean }>> {
  return readResult(await fetch('/api/anywhere/trusted-origins', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ origin }),
  }));
}

/** Query function for `['anywhere-devices']`: the device rows, or a thrown error. */
export async function loadDevices(): Promise<DeviceRow[]> {
  const result = await fetchDevices();
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body.devices;
}

/** Query function for `['anywhere-status']`: the status, or a thrown error. */
export async function loadAnywhereStatus(): Promise<AnywhereStatus> {
  const result = await fetchAnywhereStatus();
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body;
}

/** Mint a `kind: 'token'` access token (PAN-4649). Only a root browser may; a paired device gets 403. */
export async function createAccessToken(name: string, scopes: readonly string[]): Promise<ApiResult<CreatedAccessToken>> {
  return readResult(await fetch('/api/access-tokens', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ name, scopes }),
  }));
}

/** A client config carrying the MCP URL and its Authorization header; the token never goes in the URL. */
export function mcpClientConfig(url: string, token: string): string {
  return JSON.stringify({ mcpServers: { overdeck: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

/** Query function for the access-token rows (`kind: 'token'` only); a 403 throws `AccessTokensForbiddenError`. */
export async function loadAccessTokens(): Promise<AccessTokenRecord[]> {
  const result = await readResult<{ tokens: AccessTokenRecord[] }>(await fetch('/api/access-tokens'));
  if (result.status === 403) throw new AccessTokensForbiddenError(apiError(result));
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body.tokens ?? [];
}

export async function revokeAccessToken(id: string): Promise<ApiResult<{ ok: true }>> {
  return readResult(await fetch(`/api/access-tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  }));
}

export async function fetchTriggers(): Promise<ApiResult<TriggersList>> {
  return readResult(await fetch('/api/triggers'));
}

export async function removeTrigger(id: string): Promise<ApiResult<{ removed: true }>> {
  return readResult(await fetch(`/api/triggers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  }));
}

export interface CreateTriggerInput {
  name: string;
  target: { kind: 'conversation'; conversation: string } | { kind: 'project'; projectKey: string };
  template: string | null;
  verify: TriggerRow['verify'];
  signingSecret: string | null;
  /** Ask the overdeck.ai directory for an inbox (PAN-2356). */
  inbox?: boolean;
}

/** The create response: the only time the URL secret and a generated signing secret are shown. */
export interface CreatedTriggerBody {
  trigger: TriggerRow;
  hookPath: string;
  url: string | null;
  urlSecretShownOnce: true;
  generatedSigningSecret: string | null;
  /** The inbox URL, shown once, when the trigger was created with `inbox: true`. */
  inboxUrl?: string | null;
}

export async function createTrigger(input: CreateTriggerInput): Promise<ApiResult<CreatedTriggerBody>> {
  return readResult(await fetch('/api/triggers', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(input),
  }));
}

export async function setTriggerSigningSecret(id: string, secret: string): Promise<ApiResult<{ trigger: TriggerRow }>> {
  return readResult(await fetch(`/api/triggers/${encodeURIComponent(id)}/signing-secret`, {
    method: 'PUT',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ secret }),
  }));
}

/** Query function for `['anywhere-triggers']`: the triggers and Funnel facts, or a thrown error. */
export async function loadTriggers(): Promise<TriggersList> {
  const result = await fetchTriggers();
  if (!isOk(result)) throw new Error(apiError(result));
  return { ...result.body, triggers: result.body.triggers ?? [] };
}

/** Query function for `MCP_OAUTH_APPROVALS_QUERY_KEY`: sign-ins waiting for a decision, or `[]` on any failure. */
export async function fetchMcpSignInApprovals(signal?: AbortSignal): Promise<McpSignInApproval[]> {
  try {
    const result = await readResult<{ approvals: McpSignInApproval[] }>(await fetch('/api/mcp-oauth/approvals', { signal }));
    return isOk(result) ? result.body.approvals ?? [] : [];
  } catch {
    return [];
  }
}

/** Approve or deny a pending MCP sign-in; `level` is required to approve and is never sent to deny. */
export async function decideMcpSignIn(
  id: string,
  decision: 'approve' | 'deny',
  level?: McpOAuthLevel,
  /** PAN-6231: the code the operator read off the client's page; required to approve. */
  code?: string,
): Promise<ApiResult<{ status: 'approved' | 'denied' }>> {
  return readResult(await fetch(`/api/mcp-oauth/approvals/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(decision === 'approve' ? { decision, level, code } : { decision }),
  }));
}

/** Query function for `MCP_SIGN_INS_QUERY_KEY`: active MCP sign-ins; a 403 throws `AccessTokensForbiddenError`. */
export async function loadMcpSignIns(): Promise<McpSignIn[]> {
  const result = await readResult<{ signIns: McpSignIn[] }>(await fetch('/api/mcp-oauth/sign-ins'));
  if (result.status === 403) throw new AccessTokensForbiddenError(apiError(result));
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body.signIns ?? [];
}

export async function revokeMcpSignIn(familyId: string): Promise<ApiResult<{ revoked: true }>> {
  return readResult(await fetch(`/api/mcp-oauth/sign-ins/${encodeURIComponent(familyId)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  }));
}

export const ANYWHERE_PUBLIC_MCP_QUERY_KEY = ['anywhere-public-mcp'] as const;

// Mirrors PublicMcpUsageView in src/dashboard/server/public-mcp-usage.ts.
export interface PublicMcpUsageCounts { ok: number; refused: number }
export interface PublicMcpUsageRow {
  clientId: string | null;
  clientName: string | null;
  lastHour: PublicMcpUsageCounts;
  lastDay: PublicMcpUsageCounts;
  lastWeek: PublicMcpUsageCounts;
}
export interface PublicMcpUsage { bucketMinutes: 10; clients: PublicMcpUsageRow[] }

/** `GET /api/mcp/public` (PAN-4947): the switch, the Funnel commands and the public `/mcp` URL. */
export interface PublicMcpStatus {
  enabled: boolean;
  funnelCommands: string[];
  funnelOffCommands: string[];
  mcpUrl: string | null;
  /** PAN-6731 FR-7: per-client request counts; absent when the server's read failed or omits it. */
  usage?: PublicMcpUsage;
}

/** Query function for `['anywhere-public-mcp']`, or a thrown error. */
export async function loadPublicMcp(): Promise<PublicMcpStatus> {
  const result = await readResult<PublicMcpStatus>(await fetch('/api/mcp/public'));
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body;
}

export async function savePublicMcp(enabled: boolean): Promise<ApiResult<PublicMcpStatus>> {
  return readResult(await fetch('/api/mcp/public', {
    method: 'PUT',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ enabled }),
  }));
}

export const ANYWHERE_MCP_RELAY_QUERY_KEY = ['anywhere-mcp-relay'] as const;

/** `GET /api/mcp/relay` (PAN-5494): mirrors McpRelayRouteStatus in routes/mcp-relay.ts. */
export interface McpRelayStatus {
  enabled: boolean;
  hostname: string | null;
  url: string | null;
  state: 'off' | 'connecting' | 'certificate' | 'online' | 'error';
  error: string | null;
  certificateExpiresAt: string | null;
  certificateRetryAt: string | null;
  ctAlert: boolean | null;
  /** PAN-6240: mcp.public.relay.shared, the saved switch, also while the relay is off. */
  shared: boolean;
  /** PAN-6240 D-23: the relay offers the shared address mcp.overdeck.ai. */
  sharedAvailable: boolean;
  sharedUrl: string;
  /** PAN-6240 D-16: mcp.public.relay.shared_auto_approve, or null. */
  sharedAutoApprove: 'read' | 'message' | 'operate' | null;
}

export async function loadMcpRelay(): Promise<McpRelayStatus> {
  const result = await readResult<McpRelayStatus>(await fetch('/api/mcp/relay'));
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body;
}

/** `PUT /api/mcp/relay` with the relay switch, the shared-address switch (PAN-6240), or both. */
export async function saveMcpRelay(patch: { enabled?: boolean; shared?: boolean }): Promise<ApiResult<McpRelayStatus>> {
  return readResult(await fetch('/api/mcp/relay', {
    method: 'PUT',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(patch),
  }));
}

export const PEER_OWNERS_QUERY_KEY = ['peer-owners'] as const;

/** Whose each linked machine and connected app is (PAN-7886), by peer key. Null when this browser may not ask. */
export async function loadPeerOwners(): Promise<PeerOwnersResponse['owners'] | null> {
  await firstVisitSession();
  const result = await readResult<PeerOwnersResponse>(await fetch('/api/peer-owners'));
  if (result.status === 403) return null;
  if (!isOk(result)) throw new Error(apiError(result));
  return result.body.owners;
}

/** `null` is "Not set". */
export async function setPeerOwner(peer: string, owner: PeerOwner['owner'] | null): Promise<ApiResult<{ ok: true }>> {
  return readResult(await fetch('/api/peer-owners', {
    method: 'PUT',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ peer, owner }),
  }));
}
