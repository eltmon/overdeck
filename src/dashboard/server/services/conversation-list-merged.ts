/**
 * `GET /api/conversations` with linked machines' conversations (PAN-4650 WI-4,
 * FR-2, D-4650-22).
 *
 * Wraps the local list (with Session Vault browse copies) and, on page 1 only,
 * merges in the `linked_conversations` cache through the pure
 * `mergeConversationRows`. `?linked=0` lists this machine's rows only, for the
 * views that count this machine's runtime.
 */
import { linksSnapshot, type MachineLink } from '../../../lib/anywhere/link-store.js';
import { readEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { stampChangeTotals, type ConversationChangesDependencies } from '../../../lib/overdeck/conversation-changes.js';
import { stampApprovalWaits } from '../../../lib/overdeck/conversation-approval-waits.js';
import { getConversationListWithVaultCopies } from '../../../lib/overdeck/conversation-list.js';
import { getCachedMessages, peekCachedMessages, resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { listConversations } from '../../../lib/overdeck/conversations.js';
import { listLinkedConversations } from '../../../lib/overdeck/linked-conversations.js';
import { laneFieldsByRun, type LaneListFields } from '../../../lib/lanes/lane-list-fields.js';
import { listRemoteLanes, type RemoteLane } from '../../../lib/lanes/remote-lanes.js';
import { type LinkPresence, mergeConversationRows, remoteLaneKey, type RemoteLaneEntry } from '../../../lib/overdeck/linked-conversations-merge.js';
import { stampNewAnswerCounts } from './new-answer-counts.js';
import { linkedApprovalWaits } from './linked-needs-you-sync.js';
import { projectNameMap } from '../../../lib/projects/display-name.js';

const conversationChangesDependencies: ConversationChangesDependencies = {
  resolveSessionFile,
  getCachedMessages,
  peekCachedMessages,
  listConversations: () => listConversations(),
  now: Date.now,
};

type ListRow = Record<string, unknown> & { name: string; origin?: string; claudeSessionId?: string | null };

/** A link's live status; the link supervisor, set by anywhere-boot (a setter, so this module never imports the boot module). */
export interface LinkPresenceSource {
  status(linkId: string): { state: LinkPresence['state']; lastHeartbeatAt: string | null } | null;
}

let presenceSource: LinkPresenceSource | null = null;

export function setLinkPresenceSource(source: LinkPresenceSource | null): void {
  presenceSource = source;
}

function presenceOf(link: MachineLink): LinkPresence {
  const status = presenceSource?.status(link.id);
  return status ? { state: status.state, lastSeenAt: status.lastHeartbeatAt } : { state: 'offline', lastSeenAt: null };
}

/** The conversation list for `limit`/`offset`; `params.linked === '0'` leaves linked rows out. */
export async function getMergedConversationList(limit: number, offset: number, params?: URLSearchParams): Promise<readonly unknown[]> {
  // PAN-5288 A-D16: changeTotals come from the totals map only; never awaited here.
  const [listed, names] = await Promise.all([
    getConversationListWithVaultCopies(limit, offset),
    // PAN-6230 FR-3: a registry that cannot be read leaves projectName null, never fails the list.
    projectNameMap().catch((): ReadonlyMap<string, string> => new Map()),
  ]);
  const rows = stampProjectNames(
    stampNewAnswerCounts(stampChangeTotals(listed as readonly ListRow[], conversationChangesDependencies)),
    names,
  );
  if (offset !== 0 || params?.get('linked') === '0') return rows;
  const linked = listLinkedConversations();
  if (linked.length === 0) return rows;
  const { selfEnvironmentId, remoteLanes } = await currentMergeContext();
  const merged = mergeConversationRows({
    local: rows.filter((row) => row.origin !== 'vault'),
    vaultCopies: rows.filter((row) => row.origin === 'vault'),
    linked,
    links: linksSnapshot(),
    selfEnvironmentId,
    presence: presenceOf,
    remoteLanes,
  });
  return stampApprovalWaits(merged, linkedApprovalWaits(new Set(linked.map((record) => record.environmentId))));
}

/**
 * PAN-6230 FR-3: local and vault rows carry their project's display name beside
 * the registration key (`projectKey`), so a reader never mistakes the key for
 * the name. Linked rows carry the owner's name instead (`linked-conversations-merge.ts`).
 */
function stampProjectNames(rows: readonly ListRow[], names: ReadonlyMap<string, string>): ListRow[] {
  return rows.map((row) => {
    const key = typeof row['projectKey'] === 'string' ? row['projectKey'] : null;
    return { ...row, projectName: (key && names.get(key)) || null };
  });
}

/** What the linked merge reads besides the rows: this machine's id and the remote lane stand-ins. */
interface MergeContext {
  selfEnvironmentId: string | null;
  remoteLanes: ReadonlyMap<string, RemoteLaneEntry>;
}

/**
 * PAN-5805: the merge context is served stale-while-revalidate, like the list
 * snapshot. Building it reads three files per remote lane and every lane's
 * worker reports; in Node each `readFile` costs about four event-loop turns, so
 * on a busy dashboard it added 2-6 s to every page-1 GET /api/conversations.
 * A request answers from the last context (up to 60 s old) and refreshes it in
 * the background once it is 2 s old, so a change it did not cause shows on the
 * first request after that refresh finishes. A remote lane launch or reap through
 * this dashboard drops the context (`invalidateConversationMergeContext`), so
 * the next request rebuilds it.
 */
const MERGE_CONTEXT_REFRESH_MS = 2_000;
const MERGE_CONTEXT_MAX_AGE_MS = 60_000;
let mergeContext: { value: MergeContext; at: number } | null = null;
let mergeContextInFlight: Promise<MergeContext> | null = null;
let mergeContextGeneration = 0;

/**
 * PAN-5805: a stand-in the merge shows. A lane archived here, or archived by the
 * machine that owns it (`mirror.ownerArchived`), is finished: it needs no lane
 * fields. Its rows leave the linked list at the next link sync, so until then a
 * just-archived lane's row can show un-nested.
 */
export function isListedRemoteLane(lane: RemoteLane): boolean {
  return lane.archivedAt === null && lane.mirror?.ownerArchived !== true;
}

async function loadMergeContext(): Promise<MergeContext> {
  const identity = await readEnvironmentIdentity();
  // PAN-4638 FR-8: remote lanes nest under the orchestrator that launched them.
  const listed = (await listRemoteLanes({}).catch(() => [])).filter(isListedRemoteLane);
  // PAN-5005 NFR-1: only compute lane list fields when there is a stand-in to stamp them onto.
  const runs = [...new Set(listed.map(({ facts }) => facts.run))];
  const fields: ReadonlyMap<string, LaneListFields> = runs.length > 0
    ? await laneFieldsByRun(runs).catch(() => new Map<string, LaneListFields>())
    : new Map();
  const remoteLanes = new Map<string, RemoteLaneEntry>();
  for (const { facts } of listed) {
    remoteLanes.set(remoteLaneKey(facts.environmentId, facts.name), {
      parentName: facts.parentName, run: facts.run, key: facts.key, role: facts.role, criticOfName: facts.criticOfName, projectKey: facts.projectKey,
      fields: fields.get(facts.name),
    });
  }
  return { selfEnvironmentId: identity?.environmentId ?? null, remoteLanes };
}

function refreshMergeContext(): Promise<MergeContext> {
  if (mergeContextInFlight) return mergeContextInFlight;
  const generation = mergeContextGeneration;
  const inFlight = loadMergeContext().then((value) => {
    // A refresh that started before an invalidation must not become the context.
    if (generation === mergeContextGeneration) mergeContext = { value, at: Date.now() };
    return value;
  });
  mergeContextInFlight = inFlight;
  const clear = () => { if (mergeContextInFlight === inFlight) mergeContextInFlight = null; };
  inFlight.then(clear, clear);
  return inFlight;
}

async function currentMergeContext(): Promise<MergeContext> {
  const age = mergeContext ? Date.now() - mergeContext.at : Infinity;
  if (mergeContext && age < MERGE_CONTEXT_MAX_AGE_MS) {
    if (age >= MERGE_CONTEXT_REFRESH_MS) void refreshMergeContext().catch(() => {});
    return mergeContext.value;
  }
  return refreshMergeContext();
}

/** Drop the cached merge context; the next request waits for a fresh one. */
export function invalidateConversationMergeContext(): void {
  mergeContextGeneration += 1;
  mergeContext = null;
  mergeContextInFlight = null;
}
