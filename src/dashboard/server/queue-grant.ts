/**
 * The credential behind a job that waits for its target (PAN-8212). The line keeps only its id and whose it is (`QueueGrant`), never a
 * key. When the turn comes, `credentialNow` looks the record up again, so a token that was revoked or lost a scope starts nothing.
 */
import { type AccessTokenScope, CONNECTOR_SCOPE_CHOICES, listActiveRecordsOfKind, type PublicAccessTokenRecord, scopeSatisfies } from '../../lib/access-tokens.js';
import type { QueueGrant } from '../../lib/fleet/queue-admit.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

/** Null for the operator's own sign-in and for the commands on this computer. */
export function grantOf(credential: DashboardCredential | null): QueueGrant | null {
  if (credential === null || credential.kind === 'internal-token' || credential.kind === 'root-session') return null;
  const { kind } = credential;
  if (kind === 'device') return { kind, tokenId: credential.deviceId };
  const { tokenId } = credential;
  if (kind === 'token') {
    const { agentId, agentKind, oauthClientId } = credential;
    return { kind, tokenId, ...(agentId && agentKind ? { agentId, agentKind } : {}), ...(oauthClientId ? { oauthClientId } : {}) };
  }
  return kind === 'machine' ? { kind, tokenId, actor: credential.actor } : { kind, tokenId };
}

/** The same caller as it is now; null when its access was taken away, has ended or does not reach `scope` any more, by default that of starting work. */
export function credentialNow(
  grant: QueueGrant | null,
  scope: AccessTokenScope = 'operate',
  active: typeof listActiveRecordsOfKind = listActiveRecordsOfKind,
): DashboardCredential | null {
  if (grant === null) return { kind: 'internal-token' };
  const { kind, tokenId, agentId, oauthClientId, actor } = grant;
  const records = active(kind);
  // An agent that was started again and a bot that renewed its sign-in have a new token.
  const record = records.find(({ id }) => id === tokenId)
    ?? (agentId === undefined && oauthClientId === undefined ? undefined : records.find((other) => other.agentId === agentId && other.oauthClientId === oauthClientId));
  const credential = record && credentialOf(record, actor);
  return credential && scopeSatisfies(credential.scopes, scope) ? credential : null;
}

function credentialOf(record: PublicAccessTokenRecord, actor: QueueGrant['actor']): Exclude<DashboardCredential, { kind: 'internal-token' | 'root-session' }> | null {
  const { id: tokenId, scopes, kind = 'device' } = record;
  switch (kind) {
    case 'device': return { kind, deviceId: tokenId, scopes };
    case 'token': return {
      kind, tokenId, scopes,
      ...(record.agentId ? { agentId: record.agentId, agentKind: record.agentKind, role: record.role } : {}),
      ...(record.oauthClientId ? { oauthClientId: record.oauthClientId } : {}),
      ...(record.publicIngress === 'gateway' ? { publicIngress: 'gateway' as const } : {}),
    };
    case 'phone': return record.clientId && record.phoneKey ? { kind, tokenId, clientId: record.clientId, phoneKey: record.phoneKey, scopes } : null;
    case 'connector': return record.clientId && record.connectorKey
      ? { kind, tokenId, clientId: record.clientId, connectorKey: record.connectorKey, scopes: scopes.filter((scope) => CONNECTOR_SCOPE_CHOICES.includes(scope)) } : null;
    case 'machine': return record.environmentId && record.access && actor ? { kind, tokenId, environmentId: record.environmentId, scopes, actor, access: record.access } : null;
    // A teammate has no scope to start work with.
    default: return null;
  }
}
