/**
 * The team membership snapshot (PAN-630 D-3, D-4, D-27, NFR-3).
 *
 * The team gates are synchronous, so they never call the account service.
 * They read this snapshot: for each org that a live member credential names,
 * the org's member list from A3 (`GET /v1/orgs/:orgId`, read with this host's
 * own device token) plus the local projects `team-links.json` links to it.
 *
 * - `effectiveRole` answers `{ fresh: false }` when the org was never loaded,
 *   was invalidated, or its last successful read is older than 90 s
 *   (`TEAM_MEMBERSHIP_MAX_AGE_MS`). Every member request then answers 503.
 * - The service refreshes every 30 s (`TEAM_MEMBERSHIP_REFRESH_MS`) and once at
 *   start, so a restart does not answer 503 for the first 30 s. Only orgs named
 *   by a live member record are read: with no member records it calls nothing.
 * - A3 `ok` replaces the snapshot. A member record whose account left the org
 *   is revoked (`access.revoked`, actor `system`); revoking closes its sockets
 *   through the dashboard's revocation listener. A record whose effective role
 *   on any linked project changed, or whose org's linked projects changed, has
 *   its connections closed once so they reconnect and are judged again
 *   (`access.changed`).
 * - A3 `refused` with `org_not_found` or `not_a_member` (the host itself left)
 *   revokes every member record of the org. `unauthorized`, `unsupported`,
 *   `unreachable`, any other refusal, or a signed-out host keeps the old
 *   snapshot, which ages out (fail closed); nothing is revoked.
 * - `invalidate(orgId)` (D-27), called by a local Team mutation, marks the org
 *   stale and closes every member connection of that org at once. Only a later
 *   successful A3 read makes it fresh again: each org has an epoch that
 *   `invalidate` bumps, and a refresh that started before the bump discards its
 *   answer for that org, so a read taken before the mutation never revives the
 *   old grant.
 *
 * Refreshes run one at a time on a serialized chain. Before
 * `startTeamMembershipService`, `teamMembership()` answers stale for every org.
 */
import { listActiveRecordsOfKind, revokeAccessToken } from '../../../lib/access-tokens.js';
import { getOrg, type AccessRole, type MemberAccess, type OrgDetail, type TeamsResult } from '../../../lib/account/teams-client.js';
import { readAccount } from '../../../lib/account/store.js';
import { appendTeamAudit, type TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { readTeamLinks, type TeamLink } from '../../../lib/teams/team-links.js';
import { closeDeviceConnections } from '../device-connections.js';
import { networkFetch } from '../../../lib/network/outbound.js';

export const TEAM_MEMBERSHIP_REFRESH_MS = 30_000;
export const TEAM_MEMBERSHIP_MAX_AGE_MS = 90_000;

/** A live member credential, as the service needs it. */
export interface MemberRecordRef {
  id: string;
  memberUserId: string;
  memberLogin: string;
  orgId: string;
}

export interface TeamMembershipDeps {
  listMemberRecords(): MemberRecordRef[];
  readTeamLinks(): Promise<Record<string, TeamLink>>;
  readAccount(): Promise<{ baseUrl: string; accessToken: string } | null>;
  getOrg(baseUrl: string, token: string, orgId: string): Promise<TeamsResult<OrgDetail>>;
  revokeAccessToken(id: string): Promise<unknown>;
  closeDeviceConnections(id: string): number;
  appendTeamAudit(entry: TeamAuditEntry): Promise<void>;
  now(): number;
}

export type EffectiveRoleAnswer = { fresh: false } | { fresh: true; linked: boolean; role: AccessRole | null };

export interface TeamMembership {
  /** Synchronous snapshot read; the shape of `TeamAccessDeps.effectiveRole`. */
  effectiveRole(orgId: string, userId: string, projectKey: string): EffectiveRoleAnswer;
  isFresh(orgId: string): boolean;
  /** The member's GitHub login from the last A3 read; null when unknown. */
  loginOf(orgId: string, userId: string): string | null;
  /** Refresh one org, or every org a live member record names. Resolves when that refresh finished. */
  refreshNow(orgId?: string): Promise<void>;
  /** Mark the org stale and close every member connection of it, synchronously (D-27). */
  invalidate(orgId: string): void;
  stop(): void;
}

interface OrgSnapshot {
  fetchedAt: number;
  invalidated: boolean;
  members: Map<string, { login: string | null; access: MemberAccess[] }>;
  /** Local project key -> the org project it is linked to. */
  links: Map<string, string>;
}

const ROLE_RANK: Record<AccessRole, number> = { viewer: 1, editor: 2, owner: 3 };
const ORG_GONE_ERRORS = new Set(['org_not_found', 'not_a_member']);

/** The higher of the member's instance row and its project row for `projectId` (PAN-2608 "effective access"). */
export function effectiveAccessRole(access: readonly MemberAccess[], projectId: string): AccessRole | null {
  let best: AccessRole | null = null;
  for (const row of access) {
    const applies = row.scope === 'instance' || (row.scope === 'project' && row.projectId === projectId);
    if (applies && (best === null || ROLE_RANK[row.role] > ROLE_RANK[best])) best = row.role;
  }
  return best;
}

function linksOf(links: Record<string, TeamLink>, orgId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [projectKey, link] of Object.entries(links)) if (link.orgId === orgId) out.set(projectKey, link.projectId);
  return out;
}

function sameLinks(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, projectId] of a) if (b.get(key) !== projectId) return false;
  return true;
}

function memberRole(snapshot: OrgSnapshot, userId: string, projectKey: string): AccessRole | null {
  const projectId = snapshot.links.get(projectKey);
  const member = snapshot.members.get(userId);
  return projectId === undefined || member === undefined ? null : effectiveAccessRole(member.access, projectId);
}

/** True when the member's role differs on any project linked in either snapshot. */
function roleChanged(before: OrgSnapshot, after: OrgSnapshot, userId: string): boolean {
  const keys = new Set([...before.links.keys(), ...after.links.keys()]);
  for (const key of keys) if (memberRole(before, userId, key) !== memberRole(after, userId, key)) return true;
  return false;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createTeamMembership(deps: TeamMembershipDeps): TeamMembership & { start(): void } {
  const snapshots = new Map<string, OrgSnapshot>();
  /** Bumped by `invalidate`; a refresh keeps its answer only when the org's epoch did not move meanwhile. */
  const epochs = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let chain: Promise<void> = Promise.resolve();

  function freshSnapshot(orgId: string): OrgSnapshot | null {
    const snapshot = snapshots.get(orgId);
    if (!snapshot || snapshot.invalidated || deps.now() - snapshot.fetchedAt > TEAM_MEMBERSHIP_MAX_AGE_MS) return null;
    return snapshot;
  }

  function audit(entry: TeamAuditEntry): void {
    void deps.appendTeamAudit(entry).catch((error: unknown) => console.error(`[team-membership] audit write failed: ${errorText(error)}`));
  }

  function auditFor(record: MemberRecordRef, action: string, reason: string): TeamAuditEntry {
    return {
      actor: { kind: 'system' },
      action,
      projectKey: null,
      tokenId: record.id,
      outcome: 'allowed',
      reason: `${reason} (member ${record.memberLogin})`,
    };
  }

  async function revoke(record: MemberRecordRef, reason: string): Promise<void> {
    try {
      await deps.revokeAccessToken(record.id);
      audit(auditFor(record, 'access.revoked', reason));
    } catch (error) {
      console.error(`[team-membership] could not revoke member credential ${record.id}: ${errorText(error)}`);
    }
  }

  async function refreshOrgs(only?: string): Promise<void> {
    const records = deps.listMemberRecords();
    const orgIds = [...new Set(records.map((record) => record.orgId))].filter((orgId) => only === undefined || orgId === only);
    if (orgIds.length === 0) return;
    const startEpochs = new Map(orgIds.map((orgId) => [orgId, epochs.get(orgId) ?? 0] as const));
    let account: { baseUrl: string; accessToken: string } | null;
    let links: Record<string, TeamLink>;
    try {
      account = await deps.readAccount();
      links = await deps.readTeamLinks();
    } catch (error) {
      console.error(`[team-membership] cannot read the account or team links: ${errorText(error)}`);
      return;
    }
    if (account === null) return; // Signed out: keep the old snapshots and let them age out.
    for (const orgId of orgIds) {
      const result = await deps.getOrg(account.baseUrl, account.accessToken, orgId);
      // D-27: the org was invalidated while this read was in flight; its answer predates the change.
      if ((epochs.get(orgId) ?? 0) !== startEpochs.get(orgId)) continue;
      const orgRecords = records.filter((record) => record.orgId === orgId);
      if (!result.ok) {
        if (result.kind === 'refused' && ORG_GONE_ERRORS.has(result.error)) {
          snapshots.delete(orgId);
          for (const record of orgRecords) await revoke(record, `this host can no longer read the org (${result.error})`);
        }
        continue;
      }
      const next: OrgSnapshot = {
        fetchedAt: deps.now(),
        invalidated: false,
        members: new Map(result.value.members.map((member) => [member.userId, { login: member.githubLogin, access: member.access }])),
        links: linksOf(links, orgId),
      };
      const previous = snapshots.get(orgId);
      snapshots.set(orgId, next);
      const linksChanged = previous !== undefined && !sameLinks(previous.links, next.links);
      for (const record of orgRecords) {
        if (!next.members.has(record.memberUserId)) {
          await revoke(record, 'the account is no longer a member of the org');
          continue;
        }
        // An invalidated snapshot already closed every connection of the org (D-27).
        if (previous === undefined || previous.invalidated) continue;
        if (linksChanged || roleChanged(previous, next, record.memberUserId)) {
          deps.closeDeviceConnections(record.id);
          audit(auditFor(record, 'access.changed', linksChanged ? 'the org\'s linked projects changed' : 'the member\'s access role changed'));
        }
      }
    }
  }

  function refreshNow(orgId?: string): Promise<void> {
    const run = chain.then(() => refreshOrgs(orgId));
    chain = run.catch((error: unknown) => console.error(`[team-membership] refresh failed: ${errorText(error)}`));
    return chain;
  }

  return {
    effectiveRole(orgId, userId, projectKey) {
      const snapshot = freshSnapshot(orgId);
      if (!snapshot) return { fresh: false };
      const linked = snapshot.links.has(projectKey);
      return { fresh: true, linked, role: linked ? memberRole(snapshot, userId, projectKey) : null };
    },
    isFresh: (orgId) => freshSnapshot(orgId) !== null,
    loginOf(orgId, userId) {
      return snapshots.get(orgId)?.members.get(userId)?.login ?? null;
    },
    refreshNow,
    invalidate(orgId) {
      epochs.set(orgId, (epochs.get(orgId) ?? 0) + 1);
      const snapshot = snapshots.get(orgId);
      if (snapshot) snapshot.invalidated = true;
      for (const record of deps.listMemberRecords()) if (record.orgId === orgId) deps.closeDeviceConnections(record.id);
    },
    start() {
      if (timer) return;
      void refreshNow();
      timer = setInterval(() => void refreshNow(), TEAM_MEMBERSHIP_REFRESH_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export function defaultTeamMembershipDeps(): TeamMembershipDeps {
  return {
    listMemberRecords: () =>
      listActiveRecordsOfKind('member').flatMap((record) =>
        record.memberUserId && record.memberLogin && record.orgId
          ? [{ id: record.id, memberUserId: record.memberUserId, memberLogin: record.memberLogin, orgId: record.orgId }]
          : [],
      ),
    readTeamLinks,
    readAccount,
    // PAN-7396: `pulse`, because a member whose membership is not current is refused. Held back while the host is unreachable.
    getOrg: (baseUrl, token, orgId) => getOrg(baseUrl, token, orgId, {
      fetch: Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => networkFetch(String(input), init, { lane: 'pulse' }), fetch),
    }),
    revokeAccessToken,
    closeDeviceConnections,
    appendTeamAudit,
    now: () => Date.now(),
  };
}

/** Answers stale for every org: what the gates read before the service starts (fail closed). */
const INERT: TeamMembership = {
  effectiveRole: () => ({ fresh: false }),
  isFresh: () => false,
  loginOf: () => null,
  refreshNow: () => Promise.resolve(),
  invalidate: () => undefined,
  stop: () => undefined,
};

let service: (TeamMembership & { start(): void }) | null = null;

export function startTeamMembershipService(deps: TeamMembershipDeps = defaultTeamMembershipDeps()): TeamMembership {
  if (service) return service;
  service = createTeamMembership(deps);
  service.start();
  return service;
}

export function stopTeamMembershipService(): void {
  service?.stop();
  service = null;
}

/** The running service, or one that answers stale for every org when it has not started. */
export function teamMembership(): TeamMembership {
  return service ?? INERT;
}
