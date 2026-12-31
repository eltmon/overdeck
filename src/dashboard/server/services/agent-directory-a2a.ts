/**
 * Tasks at external A2A agents in the Agents Directory (PAN-8205).
 *
 * One entry per receipt (`remote.json` with `a2a`), derived on read like every
 * other entry: working while the agent has the task, done when it finished,
 * stopped for every other end. `delegation` says which end it was and for how
 * long; nobody reports a cost, so the entry has none.
 */
import type { DirectoryEntry } from '@overdeck/contracts';

import { listRemoteStandIns } from '../../../lib/agents/worker/remote-standin.js';
import type { ExternalDirectoryCandidate } from './agent-directory-external.js';

export async function listA2aCandidates(): Promise<ExternalDirectoryCandidate[]> {
  return (await listRemoteStandIns()).flatMap(({ localId, standIn }) => {
    const { a2a, createdAt } = standIn;
    if (!a2a) return [];
    const entry: DirectoryEntry = {
      id: localId,
      kind: 'external',
      label: standIn.name ?? a2a.agentId,
      location: 'local',
      projectKey: 'unassigned',
      issueId: standIn.issueId,
      issueTitle: null,
      parentId: standIn.parentId,
      role: null,
      harness: 'unknown',
      model: 'unknown',
      state: standIn.state === 'running' ? 'working' : a2a.outcome === 'completed' ? 'done' : 'stopped',
      startedAt: createdAt,
      lastActivityAt: a2a.endedAt ?? standIn.lastSeenAt ?? createdAt,
      costUsd: null,
      source: 'a2a',
      delegation: { agent: a2a.agentId, outcome: a2a.outcome, endedAt: a2a.endedAt, unreachableSince: standIn.unreachableSince },
      transcript: null,
    };
    return [{ entry, cwd: null }];
  });
}
