/**
 * PAN-6033 (FR-12, D-7) — the per-issue workspace rollup (memory status plus
 * observations) that Advanced Working now rows show in their expanded body.
 * Moved from HomePage.tsx's buildHomeWorkspaceCards; keyed by upper-case
 * issue id.
 */
import { compareIssueIds, type AgentSnapshot, type MemoryObservation, type MemoryStatus } from '@overdeck/contracts';
import type { DerivedIssueState, Issue } from '../../../types';
import type { AgentsWorking, WorkingRole } from '../../../lib/selectors/agentsWorking';

export interface WorkspaceRollupSources {
  issuesRaw: unknown[];
  statusByIssueId?: Record<string, MemoryStatus>;
  observationsByIssueId?: Record<string, MemoryObservation[]>;
  agentsById?: Record<string, AgentSnapshot>;
  derivedIssueStateByIssueId?: Record<string, DerivedIssueState>;
}

export interface WorkspaceRollupStats {
  commits: number;
  prs: number;
}

export interface WorkspaceRollup {
  issue: Pick<Issue, 'identifier' | 'title' | 'description'>;
  status?: MemoryStatus;
  observations: MemoryObservation[];
  stats: WorkspaceRollupStats;
}

export function buildWorkspaceRollups({
  issuesRaw,
  statusByIssueId = {},
  observationsByIssueId = {},
  agentsById = {},
  derivedIssueStateByIssueId = {},
}: WorkspaceRollupSources): Map<string, WorkspaceRollup> {
  // Every source is folded onto the upper-case id, so 'pan-1' and 'PAN-1' are one rollup.
  const issueById = new Map<string, Pick<Issue, 'identifier' | 'title' | 'description'>>();
  for (const rawIssue of issuesRaw) {
    const issue = readIssue(rawIssue);
    if (issue) issueById.set(issue.identifier.toUpperCase(), issue);
  }
  const statusById = new Map<string, MemoryStatus>();
  for (const [issueId, status] of Object.entries(statusByIssueId)) statusById.set(issueId.toUpperCase(), status);
  const observationsById = new Map<string, MemoryObservation[]>();
  for (const [issueId, observations] of Object.entries(observationsByIssueId)) {
    if (observations.length === 0) continue;
    const key = issueId.toUpperCase();
    observationsById.set(key, [...(observationsById.get(key) ?? []), ...observations]);
  }
  const derivedById = new Map<string, DerivedIssueState>();
  for (const [issueId, derived] of Object.entries(derivedIssueStateByIssueId)) derivedById.set(issueId.toUpperCase(), derived);

  const issueIds = new Set<string>([...statusById.keys(), ...observationsById.keys()]);
  for (const agent of Object.values(agentsById)) {
    if (agent.issueId && isActiveWorkspaceAgent(agent)) issueIds.add(agent.issueId.toUpperCase());
  }

  const rollups = new Map<string, WorkspaceRollup>();
  for (const issueId of [...issueIds].sort(compareIssueIds)) {
    const status = statusById.get(issueId);
    const observations = observationsById.get(issueId) ?? [];
    rollups.set(issueId, {
      issue: issueById.get(issueId) ?? {
        identifier: issueId,
        title: status?.headline || issueId,
        description: status?.summary,
      },
      status,
      observations,
      stats: {
        commits: observations.filter(hasCommitTag).length,
        prs: derivedById.get(issueId)?.pr ? 1 : 0,
      },
    });
  }
  return rollups;
}

/** A rollup worth showing: it has a memory status or observations. */
export function hasRollupContent(rollup: WorkspaceRollup | undefined): rollup is WorkspaceRollup {
  return !!rollup && (!!rollup.status || rollup.observations.length > 0);
}

const WORKING_ROLE_WORDS: ReadonlyArray<readonly [WorkingRole, string]> = [
  ['planning', 'planning'],
  ['building', 'building'],
  ['review', 'review'],
  ['test', 'test'],
  ['conversation', 'conversation'],
  ['other', 'agent'],
];

/** The lowercase word for a working role ("building", "review", …). */
export function workingRoleWord(role: WorkingRole): string {
  return WORKING_ROLE_WORDS.find(([r]) => r === role)?.[1] ?? 'agent';
}

/** "1 planning · 2 building", or "Live sessions" when nothing is working. */
export function agentsWorkingDetail(working: AgentsWorking): string {
  if (working.count === 0) return 'Live sessions';
  return WORKING_ROLE_WORDS
    .filter(([role]) => (working.byRole[role] ?? 0) > 0)
    .map(([role, word]) => `${working.byRole[role]} ${word}`)
    .join(' · ');
}

function isActiveWorkspaceAgent(agent: AgentSnapshot): boolean {
  return agent.hasLivePane === true || ['healthy', 'running', 'starting', 'stuck', 'warning'].includes(agent.status);
}

function hasCommitTag(observation: MemoryObservation): boolean {
  return observation.tags.some((tag) => ['commit', 'commits', 'git.commit'].includes(tag.toLowerCase()));
}

function readIssue(value: unknown): Pick<Issue, 'identifier' | 'title' | 'description'> | null {
  if (!isRecord(value) || typeof value.identifier !== 'string' || typeof value.title !== 'string') return null;
  return {
    identifier: value.identifier,
    title: value.title,
    description: typeof value.description === 'string' ? value.description : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
