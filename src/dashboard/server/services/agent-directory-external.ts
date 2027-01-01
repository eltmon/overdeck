/**
 * External agents in the Agents Directory (PAN-3920 W21, FR-18, D3, D21).
 *
 * One entry per registration under `~/.overdeck/agents/ext-*`. Everything
 * but the registration's own facts is derived on read (D1):
 *
 *   state — the recorded pid is alive (same start time)      → working
 *           else the transcript's last turn is complete       → done
 *           else, with no pid to ask, the transcript was
 *           written in the last 120 s                          → working
 *           else                                              → stopped
 *   lastActivityAt — transcript mtime, else registeredAt
 *   transcript     — the agent route, when a transcript candidate exists
 *
 * The pid-less rule is the subagent rule (D3) applied to registrations that
 * carry no pid, so a registered agent that is still writing is not shown as
 * stopped. Transcript tails are read through a size+mtime cache, so an
 * unchanged transcript costs one `stat` per directory build.
 *
 * `listRegisteredSpecialists` (PAN-8207) lists the external A2A agents that can be given work, whether or not one
 * works now. No request is made for it: an agent answered when it was registered, and it counts as unreachable while
 * its newest task cannot reach it, for ten minutes after a task that got lost, and while its key is missing.
 */
import { stat } from 'node:fs/promises';

import type { DirectoryEntry, DirectoryEntryState } from '@overdeck/contracts';

import {
  cachedTranscriptTurnComplete,
  externalLiveness,
  listExternalRegistrations,
  type ExternalLiveness,
  type ExternalRegistration,
} from '../../../lib/agents/external-registry.js';
import { listRemoteStandIns, type RemoteStandIn } from '../../../lib/agents/worker/remote-standin.js';
import { checkTranscriptPath } from '../../../lib/agents/external-paths.js';
import { resolveAgentTranscriptCandidate } from '../../../lib/agents/transcript-resolver.js';
import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { listClientAgents } from '../../../lib/fleet/client-register.js';
import { type A2aAgent, credentialHeaders } from '../../../lib/fleet/client-transport.js';
import { a2aQueueTarget, type QueueTarget } from '../../../lib/fleet/queue-admit.js';
import type { TargetCandidate } from '../../../lib/fleet/tags-catalog.js';
import type { TranscriptCandidate, TranscriptCandidateKind } from '../../../lib/session-history.js';

/** A registration still writing its transcript this recently counts as working when it has no pid. */
export const EXTERNAL_WORKING_MTIME_MS = 120_000;
const EXTERNAL_CONCURRENCY = 8;
const LABEL_MAX = 80;

export interface ExternalDirectoryCandidate {
  readonly entry: DirectoryEntry;
  /** Used for the D5 project fallback; never leaves the server. */
  readonly cwd: string | null;
}

export interface ExternalDirectorySources {
  readonly listRegistrations: () => Promise<readonly ExternalRegistration[]>;
  readonly liveness: (registration: ExternalRegistration) => Promise<ExternalLiveness>;
  readonly resolveTranscript: (registration: ExternalRegistration) => Promise<TranscriptCandidate | null>;
  readonly mtimeMs: (path: string) => Promise<number | null>;
  readonly turnComplete: (kind: TranscriptCandidateKind, path: string) => Promise<boolean>;
}

export const defaultExternalDirectorySources: ExternalDirectorySources = {
  listRegistrations: listExternalRegistrations,
  liveness: (registration) => externalLiveness(registration),
  resolveTranscript: async (registration) => {
    // Directory reads never write lifecycle log lines (D1).
    const candidate = await resolveAgentTranscriptCandidate(registration.id, registration.cwd ?? '', { logDiagnostic: () => {} });
    if (!candidate) return null;
    // Another tool wrote this path; it may have been replaced since it was
    // recorded. Only a regular file under the transcript roots is read.
    const safe = await checkTranscriptPath(candidate.path);
    return safe.ok ? { ...candidate, path: safe.path } : null;
  },
  mtimeMs: (path) => stat(path).then((info) => info.mtimeMs, () => null),
  turnComplete: cachedTranscriptTurnComplete,
};

function truncate(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

export function externalState(
  liveness: ExternalLiveness,
  turnComplete: boolean,
  transcriptAgeMs: number | null,
): DirectoryEntryState {
  if (liveness === 'alive') return 'working';
  if (turnComplete) return 'done';
  if (liveness === 'unknown' && transcriptAgeMs !== null && transcriptAgeMs <= EXTERNAL_WORKING_MTIME_MS) return 'working';
  return 'stopped';
}

async function externalCandidate(
  registration: ExternalRegistration,
  now: number,
  sources: ExternalDirectorySources,
): Promise<ExternalDirectoryCandidate> {
  const [liveness, transcript] = await Promise.all([
    sources.liveness(registration).catch((): ExternalLiveness => 'unknown'),
    sources.resolveTranscript(registration).catch(() => null),
  ]);
  const mtime = transcript ? await sources.mtimeMs(transcript.path) : null;
  const complete = liveness !== 'alive' && transcript
    ? await sources.turnComplete(transcript.kind, transcript.path).catch(() => false)
    : false;
  const lastActivityMs = mtime ?? Date.parse(registration.registeredAt);
  return {
    cwd: registration.cwd,
    entry: {
      id: registration.id,
      kind: 'external',
      label: truncate(registration.label ?? registration.externalId, LABEL_MAX),
      location: 'local',
      projectKey: 'unassigned',
      issueId: registration.issueId ? registration.issueId.toUpperCase() : null,
      issueTitle: null,
      parentId: registration.parentId,
      role: null,
      harness: registration.harness,
      model: registration.model ?? transcript?.model ?? 'unknown',
      state: externalState(liveness, complete, mtime === null ? null : now - mtime),
      startedAt: registration.registeredAt,
      lastActivityAt: Number.isFinite(lastActivityMs) ? new Date(lastActivityMs).toISOString() : registration.registeredAt,
      costUsd: null,
      source: registration.source,
      transcript: transcript ? { route: 'agent', agentId: registration.id } : null,
    },
  };
}

/** Every registration as a directory candidate; the directory applies D4–D6. */
export async function listExternalCandidates(
  now: number,
  sources: ExternalDirectorySources = defaultExternalDirectorySources,
): Promise<ExternalDirectoryCandidate[]> {
  const registrations = await sources.listRegistrations();
  return withConcurrencyLimit(
    registrations.map((registration) => () => externalCandidate(registration, now, sources)),
    EXTERNAL_CONCURRENCY,
  );
}

/** A target with the line that its work stands in, when this computer keeps its limit (PAN-8212). */
export interface WorkTarget extends TargetCandidate {
  queue?: QueueTarget;
}

export const SPECIALIST_LOST_MS = 10 * 60_000;
const DID_NOT_REACH: ReadonlySet<unknown> = new Set(['not-delivered', 'unknown-delivery', 'lost']);

function gotLost(run: RemoteStandIn | undefined, now: number): boolean {
  if (!run?.a2a) return false;
  if (run.a2a.outcome === null) return run.unreachableSince !== null;
  return DID_NOT_REACH.has(run.a2a.outcome) && now - Date.parse(run.a2a.endedAt ?? run.createdAt) < SPECIALIST_LOST_MS;
}

export interface SpecialistSources {
  listAgents: () => Promise<readonly A2aAgent[]>;
  listRuns: () => Promise<ReadonlyArray<{ standIn: RemoteStandIn }>>;
  /** Rejects when its gateway or key is gone. */
  checkKey: (agent: A2aAgent) => Promise<unknown>;
}

const defaultSpecialistSources: SpecialistSources = {
  listAgents: listClientAgents,
  listRuns: listRemoteStandIns,
  checkKey: (agent) => credentialHeaders(agent.endpoint, agent),
};

export async function listRegisteredSpecialists(ownerId: string, now: number, sources: SpecialistSources = defaultSpecialistSources): Promise<WorkTarget[]> {
  const agents = await sources.listAgents();
  if (agents.length === 0) return [];
  const runs = (await sources.listRuns()).map(({ standIn }) => standIn);
  return Promise.all(agents.map(async (agent): Promise<WorkTarget> => {
    const newest = runs.filter(({ a2a }) => a2a?.agentId === agent.id && a2a.registeredAt === agent.registeredAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const host = agent.id.split('/')[0]!;
    const hasKey = await sources.checkKey(agent).then(() => true, () => false);
    return {
      id: `a2a/${agent.id}`, kind: 'a2a', hostId: host, hostLabel: host, name: agent.id, aliases: [], ownerId, description: null,
      reachability: !hasKey || gotLost(newest, now) ? 'unreachable' : 'reachable',
      closed: hasKey ? null : 'The key of its gateway is missing or was changed. The operator must store it again.', queue: a2aQueueTarget(agent),
    };
  }));
}
