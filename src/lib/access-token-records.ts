/**
 * Access-token record shape and validator (PAN-4927 W-TOK1 extraction).
 * Leaf module: imports nothing from access-tokens.ts.
 *
 * A `member` record (PAN-630 D-1, D-14) is a teammate's dashboard access: it
 * names the teammate's overdeck.ai account (`memberUserId`, a UUID v4), their
 * GitHub login (`memberLogin`) and the org (`orgId`, a UUID v4) whose team
 * links decide what it reaches. All three are required on `member` and
 * forbidden on every other kind; a member record carries no scopes and none of
 * the machine, phone, connector, agent or OAuth fields. Any violation makes
 * the file corrupt, so an older version reading a member record refuses every
 * token (D-20), exactly like a machine record.
 */

export const ACCESS_TOKEN_SCOPES = [
  'read:events',
  'read:state',
  'read:conversations',
  'read:costs',
  'read:settings',
  'tell',
  'operate',
  'approve',
  'forward',
  'admin',
] as const;
export type AccessTokenScope = (typeof ACCESS_TOKEN_SCOPES)[number];
export type AccessTokenKind = 'device' | 'token' | 'machine' | 'phone' | 'connector' | 'member';
/** Access level of a machine link (PAN-4645 FR-4). */
export type MachineAccess = 'operator' | 'agent-fenced';
export const MACHINE_ACCESS_LEVELS: readonly MachineAccess[] = ['operator', 'agent-fenced'];

export const MACHINE_KEY_HEX = /^[0-9a-f]{64}$/;
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** An agent token's `agentId`: an agent id or a conversation name (PAN-4927 D-6). */
export const AGENT_ID = /^[A-Za-z0-9._:/-]{1,200}$/;
/** An agent token's `role`: a role name, or 'conversation'. */
export const AGENT_ROLE = /^[a-z][a-z0-9-]{0,63}$/;
/** An OAuth client id (PAN-4945): `odc_` + 32 lowercase hex. */
export const OAUTH_CLIENT_ID = /^odc_[0-9a-f]{32}$/;
/** An OAuth sign-in (family) id: 32 lowercase hex. */
export const OAUTH_FAMILY_ID = /^[0-9a-f]{32}$/;
/** The longest `memberLogin` a member record may carry (PAN-630). */
export const MEMBER_LOGIN_MAX_LENGTH = 100;
/** How long an OAuth refresh token works after its sign-in begins (PAN-4945 D-7): 90 days. */
export const OAUTH_REFRESH_WINDOW_MS = 90 * 24 * 60 * 60_000;

export interface AccessTokenRecord {
  id: string;
  name: string;
  scopes: AccessTokenScope[];
  /** SHA-256 hex digest of the plaintext token. */
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt?: string;
  kind?: AccessTokenKind;
  /** `machine` only: the peer's machine public key, 64 lowercase hex. */
  machineKey?: string;
  /** `machine` only: the peer's environment id. */
  environmentId?: string;
  /** `machine` only: the link's access level. */
  access?: MachineAccess;
  /** `phone` only: the phone's link public key, 64 lowercase hex (PAN-4835). */
  phoneKey?: string;
  /** `phone` and `connector` only: the directory client id, a UUID v4. */
  clientId?: string;
  /** `phone` only: the phone's push public key, 64 lowercase hex; absent until the app sends one. */
  pushKey?: string;
  /** `connector` only (PAN-4927 D-17): the connector's link public key, 64 lowercase hex. */
  connectorKey?: string;
  /** `token` only (PAN-4927 D-6): the managed agent this token belongs to — an agent id or a conversation name. */
  agentId?: string;
  /** `token` only: what `agentId` names. */
  agentKind?: 'agent' | 'conversation';
  /** `token` only: the agent's role, or 'conversation'. */
  role?: string;
  /** `token` only (PAN-4945): the OAuth client this access token was issued to. */
  oauthClientId?: string;
  /** `token` only: the OAuth sign-in (family) this access token belongs to. */
  oauthFamilyId?: string;
  /** `token` only, with the OAuth fields: when this token stops working (ISO 8601). */
  expiresAt?: string;
  /** `token` only, with the OAuth fields (PAN-6240 D-8): the sign-in came through the shared address's gateway. */
  publicIngress?: 'gateway';
  /** `member` only (PAN-630): the teammate's overdeck.ai account id, a UUID v4. */
  memberUserId?: string;
  /** `member` only: the teammate's GitHub login, 1 to 100 characters. */
  memberLogin?: string;
  /** `member` only: the org whose team links decide what this member reaches, a UUID v4. */
  orgId?: string;
}

export function isMachineAccess(value: unknown): value is MachineAccess {
  return (MACHINE_ACCESS_LEVELS as readonly unknown[]).includes(value);
}

/** True when `agentId`, `agentKind` and `role` are all present and well-formed. */
export function agentFieldsValid(r: { agentId?: unknown; agentKind?: unknown; role?: unknown }): boolean {
  return (
    typeof r.agentId === 'string' &&
    AGENT_ID.test(r.agentId) &&
    (r.agentKind === 'agent' || r.agentKind === 'conversation') &&
    typeof r.role === 'string' &&
    AGENT_ROLE.test(r.role)
  );
}

/** True when `memberUserId`, `memberLogin` and `orgId` are all present and well-formed (PAN-630). */
export function memberFieldsValid(r: { memberUserId?: unknown; memberLogin?: unknown; orgId?: unknown }): boolean {
  return (
    typeof r.memberUserId === 'string' &&
    UUID_V4.test(r.memberUserId) &&
    typeof r.memberLogin === 'string' &&
    r.memberLogin.length > 0 &&
    r.memberLogin.length <= MEMBER_LOGIN_MAX_LENGTH &&
    typeof r.orgId === 'string' &&
    UUID_V4.test(r.orgId)
  );
}

/** True when `oauthClientId`, `oauthFamilyId` and `expiresAt` are all present and well-formed. */
export function oauthFieldsValid(r: { oauthClientId?: unknown; oauthFamilyId?: unknown; expiresAt?: unknown }): boolean {
  return (
    typeof r.oauthClientId === 'string' &&
    OAUTH_CLIENT_ID.test(r.oauthClientId) &&
    typeof r.oauthFamilyId === 'string' &&
    OAUTH_FAMILY_ID.test(r.oauthFamilyId) &&
    typeof r.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(r.expiresAt))
  );
}

export function isRecord(value: unknown): value is AccessTokenRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const base =
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    Array.isArray(r.scopes) &&
    r.scopes.every((scope) => typeof scope === 'string') &&
    typeof r.tokenHash === 'string' &&
    /^[0-9a-f]{64}$/.test(r.tokenHash) &&
    typeof r.createdAt === 'string' &&
    (r.lastUsedAt === null || typeof r.lastUsedAt === 'string') &&
    (r.revokedAt === undefined || typeof r.revokedAt === 'string') &&
    (r.kind === undefined || r.kind === 'device' || r.kind === 'token' || r.kind === 'machine' || r.kind === 'phone' || r.kind === 'connector' || r.kind === 'member');
  if (!base) return false;
  const machineKeyOk = typeof r.machineKey === 'string' && MACHINE_KEY_HEX.test(r.machineKey);
  const environmentOk = typeof r.environmentId === 'string' && r.environmentId !== '';
  const accessOk = isMachineAccess(r.access);
  const phoneKeyOk = typeof r.phoneKey === 'string' && MACHINE_KEY_HEX.test(r.phoneKey);
  const clientIdOk = typeof r.clientId === 'string' && UUID_V4.test(r.clientId);
  const pushKeyOk = r.pushKey === undefined || (typeof r.pushKey === 'string' && MACHINE_KEY_HEX.test(r.pushKey));
  const connectorKeyOk = typeof r.connectorKey === 'string' && MACHINE_KEY_HEX.test(r.connectorKey);
  const agentFieldsAbsent = r.agentId === undefined && r.agentKind === undefined && r.role === undefined;
  const oauthFieldsAbsent = r.oauthClientId === undefined && r.oauthFamilyId === undefined && r.expiresAt === undefined;
  const memberFieldsAbsent = r.memberUserId === undefined && r.memberLogin === undefined && r.orgId === undefined;
  // A machine record needs all three binding fields; a phone record needs its
  // own two plus an optional push key; a connector record needs its link key
  // and client id (PAN-4927 D-17); other kinds may carry none of those sets,
  // and any field present must still be well-formed. Only a `token` record
  // may carry the agent fields, and then all three (PAN-4927); the same holds
  // for the OAuth fields, never together with the agent fields (PAN-4945).
  // Only a `member` record may carry the member fields, and it must carry all
  // three, no scopes and nothing else (PAN-630).
  if (r.kind === 'member') {
    return memberFieldsValid(r) && (r.scopes as unknown[]).length === 0 && r.machineKey === undefined && r.environmentId === undefined && r.access === undefined
      && r.phoneKey === undefined && r.clientId === undefined && r.pushKey === undefined && r.connectorKey === undefined && agentFieldsAbsent && oauthFieldsAbsent && r.publicIngress === undefined;
  }
  if (!memberFieldsAbsent) return false;
  if (r.kind === 'machine') return machineKeyOk && environmentOk && accessOk && r.phoneKey === undefined && r.clientId === undefined && r.pushKey === undefined && r.connectorKey === undefined && agentFieldsAbsent && oauthFieldsAbsent;
  if (r.kind === 'phone') return phoneKeyOk && clientIdOk && pushKeyOk && r.machineKey === undefined && r.environmentId === undefined && r.access === undefined && r.connectorKey === undefined && agentFieldsAbsent && oauthFieldsAbsent;
  if (r.kind === 'connector') return connectorKeyOk && clientIdOk && r.machineKey === undefined && r.environmentId === undefined && r.access === undefined && r.phoneKey === undefined && r.pushKey === undefined && agentFieldsAbsent && oauthFieldsAbsent;
  return (
    (r.machineKey === undefined || machineKeyOk) &&
    (r.environmentId === undefined || environmentOk) &&
    (r.access === undefined || accessOk) &&
    r.phoneKey === undefined &&
    r.clientId === undefined &&
    r.pushKey === undefined &&
    r.connectorKey === undefined &&
    (agentFieldsAbsent || (r.kind === 'token' && agentFieldsValid(r))) &&
    (oauthFieldsAbsent || (r.kind === 'token' && agentFieldsAbsent && oauthFieldsValid(r))) &&
    (r.publicIngress === undefined || (r.publicIngress === 'gateway' && !oauthFieldsAbsent))
  );
}
