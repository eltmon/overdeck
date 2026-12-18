/**
 * Client for the overdeck.ai organization API, A1–A12 (PRD PAN-2608 "Client").
 *
 * One function per route, each `(baseUrl, token, …, opts)`. Every request sends `Authorization: Bearer <device
 * token>` and `redirect: 'error'`, so a redirect can never carry the token elsewhere. Results never throw:
 *
 * - 401 → `unauthorized` (the device token is invalid, revoked or its account deleted);
 * - 404 `{ error: 'not_found' }` → `unsupported` (an account service that predates these routes, FR-6);
 * - any other 4xx → `refused` with the service's `error` (and `field` for a 400);
 * - a thrown fetch, a timeout, a 5xx or a body that is not JSON → `unreachable`.
 *
 * Error text is redacted: the device token and anything shaped like an invitation code become `[redacted]`.
 * Node built-ins only, like `./client.ts`, whose `describeError` this duplicates rather than exports.
 */

export type OrgRole = 'owner' | 'admin' | 'member';
export type AccessRole = 'owner' | 'editor' | 'viewer';
export type AccessScope = 'instance' | 'project';

export interface Org {
  orgId: string;
  name: string;
  createdBy: string;
  createdAt: number;
}

export interface OrgProject {
  projectId: string;
  orgId: string;
  name: string;
  repo: string | null;
  registeredBy: string;
  registeredAt: number;
}

export interface Membership {
  ok: true;
  orgId: string;
  projectId: string | null;
  orgRole: OrgRole;
  access: AccessRole | null;
  accessSource: AccessScope | null;
}

export interface MemberAccess {
  scope: AccessScope;
  projectId: string | null;
  role: AccessRole;
}

export interface OrgMember {
  userId: string;
  githubLogin: string | null;
  orgRole: OrgRole;
  joinedAt: number;
  access: MemberAccess[];
}

export interface PendingInvitation {
  invitationId: string;
  projectId: string;
  invitee: { githubId: number; githubLogin: string | null };
  orgRole: OrgRole;
  access: { scope: AccessScope; role: AccessRole } | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

export interface OrgDetail {
  org: Org;
  projects: OrgProject[];
  members: OrgMember[];
  /** Present only for an owner or admin. */
  invitations?: PendingInvitation[];
}

export interface OrgEvent {
  eventId: number;
  at: number;
  action: string;
  actor: { userId: string; githubLogin: string | null };
  subject: { userId: string; githubLogin: string | null } | null;
  detail: Record<string, unknown>;
}

export interface Joined {
  org: Org;
  project: OrgProject;
  membership: Membership;
}

export interface CreatedInvitation {
  invitationId: string;
  /** Shown once; never logged and never stored by the dashboard. */
  code: string;
  expiresAt: number;
  invitee: { githubId: number; githubLogin: string };
}

export type TeamsFailure =
  | { ok: false; kind: 'unauthorized'; error: string }
  | { ok: false; kind: 'unsupported' }
  | { ok: false; kind: 'refused'; status: number; error: string; field?: string }
  | { ok: false; kind: 'unreachable'; detail: string };

export type TeamsResult<T> = { ok: true; value: T } | TeamsFailure;

export interface TeamsClientOptions {
  fetch?: typeof fetch;
  /** Milliseconds before a request counts as unreachable. Default 15 s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CODE_LIKE_RE = /odi_[0-9a-zA-Z]+/g;

function describeCause(cause: unknown): string | null {
  if (typeof cause !== 'object' || cause === null) return null;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  const parts = [typeof code === 'string' ? code : '', typeof message === 'string' ? message : ''].filter((part) => part !== '');
  return parts.length > 0 ? parts.join(': ') : null;
}

/** Error text with every secret and every code-shaped string replaced by `[redacted]`. */
function describeError(error: unknown, secrets: readonly string[]): string {
  let text = String(error);
  if (error instanceof Error) {
    const cause = describeCause(error.cause);
    text = cause === null ? error.message : `${error.message} (${cause})`;
  }
  for (const secret of secrets) {
    if (secret !== '') text = text.replaceAll(secret, '[redacted]');
  }
  return text.replace(CODE_LIKE_RE, '[redacted]');
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

async function request<T>(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body: unknown,
  opts: TeamsClientOptions,
  secrets: readonly string[] = [],
): Promise<TeamsResult<T>> {
  const doFetch = opts.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('request timed out')), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const hidden = [token, ...secrets];
  let res: Response;
  let text: string;
  try {
    res = await doFetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    text = await res.text();
  } catch (error) {
    return { ok: false, kind: 'unreachable', detail: describeError(error, hidden) };
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 500) return { ok: false, kind: 'unreachable', detail: `HTTP ${res.status}` };
  let parsed: unknown = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, kind: 'unreachable', detail: `HTTP ${res.status}: response is not JSON` };
    }
  }
  const failure = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as { error?: unknown; field?: unknown };
  const error = typeof failure.error === 'string' ? failure.error : '';
  if (res.status === 401) return { ok: false, kind: 'unauthorized', error: error || 'invalid_token' };
  if (res.status === 404 && error === 'not_found') return { ok: false, kind: 'unsupported' };
  if (res.status >= 400) {
    return {
      ok: false,
      kind: 'refused',
      status: res.status,
      error: error || `HTTP ${res.status}`,
      ...(typeof failure.field === 'string' ? { field: failure.field } : {}),
    };
  }
  if (res.status === 204) return { ok: true, value: undefined as T };
  if (parsed === null) return { ok: false, kind: 'unreachable', detail: `HTTP ${res.status}: empty response` };
  return { ok: true, value: parsed as T };
}

/** A1 POST /v1/orgs: creates an org and its first project; the caller becomes owner. */
export function createOrg(
  baseUrl: string,
  token: string,
  input: { name: string; project: { name: string; repo?: string | null } },
  opts: TeamsClientOptions = {},
): Promise<TeamsResult<Joined>> {
  return request(baseUrl, token, 'POST', '/v1/orgs', input, opts);
}

/** A2 GET /v1/orgs: the caller's orgs. */
export function listOrgs(baseUrl: string, token: string, opts: TeamsClientOptions = {}): Promise<TeamsResult<{ orgs: Array<{ orgId: string; name: string; orgRole: OrgRole }> }>> {
  return request(baseUrl, token, 'GET', '/v1/orgs', undefined, opts);
}

/** A3 GET /v1/orgs/:orgId: projects, members and (for owners and admins) pending invitations. */
export function getOrg(baseUrl: string, token: string, orgId: string, opts: TeamsClientOptions = {}): Promise<TeamsResult<OrgDetail>> {
  return request(baseUrl, token, 'GET', `/v1/orgs/${segment(orgId)}`, undefined, opts);
}

/** A4 POST /v1/orgs/:orgId/projects: registers another project (owner or admin). */
export function registerProject(
  baseUrl: string,
  token: string,
  orgId: string,
  input: { name: string; repo?: string | null },
  opts: TeamsClientOptions = {},
): Promise<TeamsResult<{ project: OrgProject }>> {
  return request(baseUrl, token, 'POST', `/v1/orgs/${segment(orgId)}/projects`, input, opts);
}

/** A5 GET /v1/orgs/:orgId/membership?project=: the caller's org role and effective access. */
export function getMembership(baseUrl: string, token: string, orgId: string, projectId: string | null, opts: TeamsClientOptions = {}): Promise<TeamsResult<Membership>> {
  const query = projectId === null ? '' : `?project=${encodeURIComponent(projectId)}`;
  return request(baseUrl, token, 'GET', `/v1/orgs/${segment(orgId)}/membership${query}`, undefined, opts);
}

/** A6 POST /v1/orgs/:orgId/invitations: the response carries the one-time code. */
export function createInvitation(
  baseUrl: string,
  token: string,
  orgId: string,
  input: { githubLogin: string; projectId: string; orgRole: 'admin' | 'member'; access: { scope: AccessScope; role: AccessRole } | null },
  opts: TeamsClientOptions = {},
): Promise<TeamsResult<CreatedInvitation>> {
  return request(baseUrl, token, 'POST', `/v1/orgs/${segment(orgId)}/invitations`, input, opts);
}

/** A7 DELETE /v1/orgs/:orgId/invitations/:invitationId. */
export function revokeInvitation(baseUrl: string, token: string, orgId: string, invitationId: string, opts: TeamsClientOptions = {}): Promise<TeamsResult<void>> {
  return request(baseUrl, token, 'DELETE', `/v1/orgs/${segment(orgId)}/invitations/${segment(invitationId)}`, undefined, opts);
}

/** A8 POST /v1/invitations/accept. The code is redacted from any error text. */
export function acceptInvitation(baseUrl: string, token: string, code: string, opts: TeamsClientOptions = {}): Promise<TeamsResult<Joined>> {
  return request(baseUrl, token, 'POST', '/v1/invitations/accept', { code }, opts, [code]);
}

/** A9 PATCH /v1/orgs/:orgId/members/:userId (owners only). */
export function changeOrgRole(baseUrl: string, token: string, orgId: string, userId: string, orgRole: OrgRole, opts: TeamsClientOptions = {}): Promise<TeamsResult<{ member: OrgMember }>> {
  return request(baseUrl, token, 'PATCH', `/v1/orgs/${segment(orgId)}/members/${segment(userId)}`, { orgRole }, opts);
}

/** A10 PUT /v1/orgs/:orgId/members/:userId/access; `role: null` removes the row. */
export function setAccess(
  baseUrl: string,
  token: string,
  orgId: string,
  userId: string,
  input: { scope: AccessScope; projectId?: string | null; role: AccessRole | null },
  opts: TeamsClientOptions = {},
): Promise<TeamsResult<{ member: OrgMember }>> {
  return request(baseUrl, token, 'PUT', `/v1/orgs/${segment(orgId)}/members/${segment(userId)}/access`, input, opts);
}

/** A11 DELETE /v1/orgs/:orgId/members/:userId; a member may remove itself. */
export function removeMember(baseUrl: string, token: string, orgId: string, userId: string, opts: TeamsClientOptions = {}): Promise<TeamsResult<void>> {
  return request(baseUrl, token, 'DELETE', `/v1/orgs/${segment(orgId)}/members/${segment(userId)}`, undefined, opts);
}

/** A12 GET /v1/orgs/:orgId/events?limit=: the membership history, newest first (owners and admins). */
export function listEvents(baseUrl: string, token: string, orgId: string, limit: number | null = null, opts: TeamsClientOptions = {}): Promise<TeamsResult<{ events: OrgEvent[] }>> {
  const query = limit === null ? '' : `?limit=${limit}`;
  return request(baseUrl, token, 'GET', `/v1/orgs/${segment(orgId)}/events${query}`, undefined, opts);
}
