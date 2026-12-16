/**
 * PAN-6523: ownership slice. Calls the real transferOwnership
 * (src/dashboard/server/services/factory-queue.ts) as a member actor, with
 * readOwnership, readProjectOwnership, peekOwnership and updateOwnership
 * being the real functions from src/lib/teams/work-ownership.ts, OVERDECK_HOME
 * stubbed to a temp directory (D-13). appendTeamAudit, membership and team
 * links are faked (team membership, a process boundary). See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vi } from 'vitest';

import { transferOwnership, type FactoryQueueDeps } from '../../../src/dashboard/server/services/factory-queue.js';
import type { TeamAuditEntry } from '../../../src/lib/teams/team-audit.js';
import {
  _resetWorkOwnershipForTests,
  peekWorkOwnership,
  readProjectWorkOwnership,
  readWorkOwnership,
  updateWorkOwnership,
} from '../../../src/lib/teams/work-ownership.js';
import type { AccessRole, Principal } from '../../../src/dashboard/server/team-access.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const ORG = 'org-pilot';
const ACTOR_ID = 'user-actor';
const OWNER_X_ID = 'user-owner-x';
const OWNER_Y_ID = 'user-owner-y';
const PROJECT = 'pilot';
const GHOST_PROJECT = 'ghost';
const ISSUE_ID = 'PILOT-1';
const GHOST_ISSUE_ID = 'GHOST-1';

function issueProjectOf(issueId: string): string | null {
  if (issueId === ISSUE_ID) return PROJECT;
  if (issueId === GHOST_ISSUE_ID) return GHOST_PROJECT;
  return null;
}

function member(userId: string, login: string): Principal {
  return { kind: 'member', tokenId: `tok-${login}`, userId, orgId: ORG, login: `${login}-${SENTINEL}` };
}

const ACTOR = member(ACTOR_ID, 'actor');

interface AuditEntry extends TeamAuditEntry {
  seq: number;
}

function buildDeps(links: Record<string, { orgId: string; projectId: string; linkedAt: string }>, audit: AuditEntry[]): FactoryQueueDeps {
  const roles = new Map<string, AccessRole>([
    [ACTOR_ID, 'owner'],
    [OWNER_X_ID, 'editor'],
    [OWNER_Y_ID, 'editor'],
  ]);
  const records = [ACTOR_ID, OWNER_X_ID, OWNER_Y_ID].map((userId) => ({ id: `rec-${userId}`, memberUserId: userId, orgId: ORG }));
  // Every known user is linked for authorizeWorkspace itself; readTeamLinks (below) decides the
  // disabled-control case independently, so the gap between the two is the one under test.
  const effectiveRole = (_orgId: string, userId: string, _projectKey: string) => ({ fresh: true as const, linked: true, role: roles.get(userId) ?? null });
  return {
    accessDeps: () => ({
      effectiveRole,
      projectExists: (projectKey) => projectKey === PROJECT || projectKey === GHOST_PROJECT,
      issueProject: issueProjectOf,
      agentIssue: () => null,
    }),
    membership: () => ({
      effectiveRole,
      isFresh: () => true,
      loginOf: () => null,
      refreshNow: async () => undefined,
      invalidate: () => undefined,
      stop: () => undefined,
    }),
    liveMemberRecords: () => records,
    readTeamLinks: async () => links,
    hostLogin: async () => null,
    openIssues: () => [],
    issueProject: issueProjectOf,
    listAgents: () => [],
    agentState: () => null,
    pendingQuestions: async () => [],
    readOwnership: readWorkOwnership,
    readProjectOwnership: readProjectWorkOwnership,
    peekOwnership: peekWorkOwnership,
    updateOwnership: updateWorkOwnership,
    appendTeamAudit: async (entry) => {
      audit.push({ ...entry, seq: audit.length + 1 });
    },
    now: () => Date.UTC(2026, 11, 15, 12, 0, 0),
    isPeer: () => false,
  };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function enabledChecks(audit: AuditEntry[]): Promise<SliceCheck[]> {
  const links = { [PROJECT]: { orgId: ORG, projectId: 'p-pilot', linkedAt: '2026-12-01T00:00:00.000Z' } };
  const deps = buildDeps(links, audit);

  // Seed: unowned -> owned by X (revision 0 -> 1).
  await transferOwnership(ACTOR, { projectKey: PROJECT, issueId: ISSUE_ID }, { expectedRevision: 0, owner: { kind: 'member', userId: OWNER_X_ID }, requestPath: '/pilot' }, deps);

  const transfer = await transferOwnership(ACTOR, { projectKey: PROJECT, issueId: ISSUE_ID }, { expectedRevision: 1, owner: { kind: 'member', userId: OWNER_Y_ID }, requestPath: '/pilot' }, deps);
  const recordAfterTransfer = await readWorkOwnership(PROJECT, ISSUE_ID);
  const transferBumpsRevision: SliceCheck =
    transfer.status === 200 && recordAfterTransfer?.revision === 2 && recordAfterTransfer.owner?.kind === 'member' && recordAfterTransfer.owner.userId === OWNER_Y_ID
      ? { name: 'transfer-bumps-revision', status: 'pass' }
      : { name: 'transfer-bumps-revision', status: 'fail', detail: String(transfer.status) };

  // A real snapshot of the prefix, taken before the stale call, by value — not a second live
  // reference to the same array, which would always equal itself.
  const auditPrefixBeforeStale = audit.map((entry) => JSON.stringify(entry));
  const stale = await transferOwnership(ACTOR, { projectKey: PROJECT, issueId: ISSUE_ID }, { expectedRevision: 1, owner: { kind: 'member', userId: OWNER_X_ID }, requestPath: '/pilot' }, deps);
  const recordAfterStale = await readWorkOwnership(PROJECT, ISSUE_ID);
  const staleRevisionConflict: SliceCheck =
    stale.status === 409 && recordAfterStale?.revision === 2 && recordAfterStale.owner?.kind === 'member' && recordAfterStale.owner.userId === OWNER_Y_ID
      ? { name: 'stale-revision-conflict', status: 'pass' }
      : { name: 'stale-revision-conflict', status: 'fail', detail: String(stale.status) };

  const newEntries = audit.slice(auditPrefixBeforeStale.length);
  const prefixUnchanged = auditPrefixBeforeStale.every((snapshot, index) => snapshot === JSON.stringify(audit[index]));
  const refusalIsAudited: SliceCheck =
    newEntries.length === 1 && newEntries[0]!.outcome === 'denied' && prefixUnchanged
      ? { name: 'refusal-is-audited', status: 'pass' }
      : { name: 'refusal-is-audited', status: 'fail', detail: `${newEntries.length}` };

  return [transferBumpsRevision, staleRevisionConflict, refusalIsAudited];
}

async function disabledChecks(audit: AuditEntry[]): Promise<SliceCheck[]> {
  // GHOST_PROJECT is "linked" per effectiveRole (so authorizeWorkspace admits the actor) but has no
  // entry in readTeamLinks, exercising transferOwnership's own ctx.linked check (D-13 target).
  const deps = buildDeps({}, audit);

  const result = await transferOwnership(ACTOR, { projectKey: GHOST_PROJECT, issueId: GHOST_ISSUE_ID }, { expectedRevision: 0, owner: { kind: 'member', userId: ACTOR_ID }, requestPath: '/ghost' }, deps);
  const record = await readWorkOwnership(GHOST_PROJECT, GHOST_ISSUE_ID);

  const notSharedRefused: SliceCheck =
    result.status === 403 && JSON.stringify(result.body).includes('not-shared') && record === null
      ? { name: 'not-shared-refused', status: 'pass' }
      : { name: 'not-shared-refused', status: 'fail', detail: String(result.status) };

  return [notSharedRefused];
}

export const ownershipSlice: PilotSlice = {
  name: 'ownership',
  async run(): Promise<SliceOutcome> {
    const home = await mkdtemp(join(tmpdir(), 'factory-pilot-ownership-'));
    vi.stubEnv('OVERDECK_HOME', home);
    try {
      const audit: AuditEntry[] = [];
      const enabled = await enabledChecks(audit);
      const disabled = await disabledChecks(audit);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return { slice: 'ownership', enabled, disabled, sideEffects: {} };
    } finally {
      _resetWorkOwnershipForTests();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
};
