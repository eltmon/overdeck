/**
 * PAN-7338: builds the delivery timeline of one merge and records it
 * (`src/lib/cloister/delivery-timelines.ts`). Runs in the background, from the
 * queue in `delivery-timeline-recorder.ts`; no request ever waits for it.
 *
 * Sources, each a dependency so tests inject fixtures:
 *
 * - GitHub (`delivery-timeline-github.ts`): the pull request, its CI jobs;
 * - the pipeline journal: `pipeline.journal` events of `overdeck.db` (7 days)
 *   joined with the workspace's own file, of which a copy outlives the workspace (`kept-records.ts`);
 * - transcripts of the issue's agents, and of conversations that had the
 *   branch checked out, read one at a time on the database worker;
 * - the gate log (`gate-admission-log.ts`).
 *
 * The timeline starts after the previous merge of the issue, so an issue with
 * several pull requests does not count its time several times. A source that
 * cannot be read is unknown, never zero; `splitSteps` turns that into NULLs.
 * When GitHub cannot be read or the row cannot be written the merge is tried
 * again later. Only the CI times are given up, 24 hours after the merge.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { listAgentStatesAsync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { listAgentTranscriptCandidates } from '../../../lib/agents/transcript-resolver.js';
import { journalIntervals, splitSteps, type Interval, type StepSources } from '../../../lib/cloister/delivery-timeline-steps.js';
import { hasDeliveryTimeline, recordDeliveryTimeline, type DeliveryTimelineRow, type TimelineWrite } from '../../../lib/cloister/delivery-timelines.js';
import { pruneGateLog, readGateLog, type GateLogEntry } from '../../../lib/cloister/gate-admission-log.js';
import { tryReadPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { hasTranscriptReader, type TranscriptActivity, type TranscriptActivityQuery } from '../../../lib/cloister/transcript-activity.js';
import { isAgentConversationName } from '../../../lib/overdeck/conversations.js';
import { listConversationsOnIssue, type IssueConversation } from '../../../lib/overdeck/issue-conversations.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import type { TranscriptCandidate } from '../../../lib/session-history.js';
import { workspacePathForIssue } from '../../../lib/workspace/stack-idle-config.js';
import { issueRecordsFolder } from '../../../lib/workspaces/kept-records.js';
import { getEventStore } from '../event-store.js';
import { runDashboardDbJob } from './dashboard-db-task.js';
import { findMergedPullRequest, forgetKeptRuns, keptRunsOf, readCiIntervals, whenRoom, type MergedPullRequest } from './delivery-timeline-github.js';
import { mergeRefOf, startDeliveryTimelineRecorder, type BuildOutcome, type MergeRef } from './delivery-timeline-recorder.js';

const DAY_MS = 24 * 60 * 60_000;
/** `events` keeps this long. */
const EVENTS_KEPT_MS = 7 * DAY_MS;
/** After this, a row is written without the CI times rather than not at all. */
const GIVE_UP_CI_MS = DAY_MS;

export interface JournalEntry { at: string; type: string }
type TimelineAgent = Pick<AgentState, 'id' | 'role' | 'workspace' | 'startedAt'>;
type TimelineConversation = Pick<IssueConversation, 'name' | 'tmuxSession' | 'cwd' | 'createdAt'> & {
  issueWork: Pick<IssueConversation['issueWork'], 'reasons'>;
};

export interface DeliveryTimelineDeps {
  now(): number;
  projectOfIssue(issueId: string): { key: string; config: ProjectConfig } | null;
  hasTimeline(issueId: string, journaledAt: number): boolean;
  /** `isNew`: the merge has just happened. The reads of a past one wait for room (PAN-7573). */
  findPullRequest(repo: string, branch: string, journaledAt: number, isNew: boolean): Promise<MergedPullRequest | null>;
  readCi(repo: string, branch: string, startMs: number, mergedMs: number, merge: string, isNew: boolean): Promise<{ running: Interval[]; queued: Interval[] }>;
  /** The merge needs its CI times no more. */
  forgetCi(merge: string): void;
  listJournalEvents(issueId: string, sinceMs: number): JournalEntry[];
  /** Null when the workspace journal is missing or unreadable. */
  readWorkspaceJournal(issueId: string): JournalEntry[] | null;
  listAgents(issueId: string): Promise<TimelineAgent[]>;
  listConversations(issueId: string): Promise<TimelineConversation[]>;
  listTranscripts(sessionId: string, cwd: string): Promise<TranscriptCandidate[]>;
  /** Epoch ms, or null when the file is missing. */
  transcriptModifiedAt(path: string): Promise<number | null>;
  readActivity(query: TranscriptActivityQuery): Promise<TranscriptActivity | null>;
  readGates(fromMs: number, toMs: number, nowMs: number): Promise<{ since: number | null; entries: GateLogEntry[] }>;
  record(row: DeliveryTimelineRow): TimelineWrite;
}

const gateLogRoot = (): string => join(getOverdeckHome(), 'verification-workers', 'admission');

async function listIssueAgents(issueId: string): Promise<TimelineAgent[]> {
  const id = issueId.toLowerCase();
  const states = await listAgentStatesAsync({ skip: (name) => !name.toLowerCase().includes(id) });
  return states.filter((state) => state.issueId?.toLowerCase() === id);
}

function listJournalEvents(issueId: string, sinceMs: number): JournalEntry[] {
  return getEventStore()
    .queryByTypeSince('pipeline.journal', sinceMs, { limit: 1_000, payloadEquals: { path: '$.issueId', value: issueId } })
    .flatMap((event) => {
      const entry = (event.payload as { entry?: Partial<JournalEntry> } | undefined)?.entry;
      return typeof entry?.at === 'string' && typeof entry.type === 'string' ? [{ at: entry.at, type: entry.type }] : [];
    });
}

const defaultDeps: DeliveryTimelineDeps = {
  now: () => Date.now(),
  projectOfIssue: (issueId) => {
    const key = resolveProjectFromIssueSync(issueId)?.projectKey;
    const config = key ? getProjectSync(key) : null;
    return key && config ? { key, config } : null;
  },
  hasTimeline: (issueId, journaledAt) => hasDeliveryTimeline(issueId, journaledAt),
  findPullRequest: (repo, branch, journaledAt, isNew) => findMergedPullRequest(repo, branch, journaledAt, isNew ? undefined : whenRoom()),
  readCi: (repo, branch, startMs, mergedMs, merge, isNew) => readCiIntervals(repo, branch, startMs, mergedMs, isNew ? undefined : whenRoom(), keptRunsOf(merge)),
  forgetCi: forgetKeptRuns,
  listJournalEvents,
  readWorkspaceJournal: (issueId) => {
    const workspace = workspacePathForIssue(issueId);
    const entries = workspace ? tryReadPipelineJournal(issueRecordsFolder(issueId, workspace)) : null;
    // A missing file reads as no entries, and a workspace with a merge always has some.
    return entries && entries.length > 0 ? entries : null;
  },
  listAgents: listIssueAgents,
  listConversations: (issueId) => listConversationsOnIssue(issueId, async () => false),
  listTranscripts: (sessionId, cwd) => listAgentTranscriptCandidates(sessionId, cwd),
  transcriptModifiedAt: async (path) => (await stat(path).catch(() => null))?.mtimeMs ?? null,
  readActivity: (query) => runDashboardDbJob<TranscriptActivity | null>('readTranscriptActivity', query),
  readGates: (fromMs, toMs, nowMs) => readGateLog(gateLogRoot(), fromMs, toMs, nowMs),
  record: (row) => recordDeliveryTimeline(row),
};

/** One agent or conversation, with what its transcripts say between the previous merge and this one. */
interface Session {
  /** The conversation that built the pull request has no role. */
  role: AgentState['role'] | null;
  startedAt: number;
  activities: TranscriptActivity[];
  /** Transcripts that cannot be read, by their modification time; null = the file is missing. */
  unreadable: Array<number | null>;
}

const PIPELINE_ROLES: ReadonlySet<AgentState['role'] | null> = new Set(['plan', 'work', 'strike'] as const);
const REVIEWER_ROLES: ReadonlySet<AgentState['role'] | null> = new Set(['review', 'test'] as const);

const firstActivityAt = (sessions: Session[]): number | null => {
  const starts = sessions.flatMap((session) => session.activities.flatMap(({ firstAt }) => (firstAt === null ? [] : [firstAt])));
  return starts.length > 0 ? Math.min(...starts) : null;
};
const collect = (sessions: Session[], kind: 'model' | 'tool' | 'gateCommand'): Interval[] =>
  sessions.flatMap((session) => session.activities.flatMap((activity) => activity[kind]));
const overlaps = (a: Interval, b: Interval): boolean => a[0] < b[1] && b[0] < a[1];

/** Events and the workspace file hold the same entries; each counts once, in time order. */
function joinJournal(...sources: JournalEntry[][]): JournalEntry[] {
  const unique = new Map(sources.flat().map((entry) => [`${entry.at} ${entry.type}`, entry]));
  return [...unique.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The folder itself or one below it, but not another issue's workspace below a primary checkout. */
function isInFolder(path: string, root: string): boolean {
  return path === root || (path.startsWith(`${root}/`) && !path.slice(root.length).includes('/workspaces/'));
}

const gateSpan = (gate: GateLogEntry): Interval => [gate.releasedAt - gate.ranMs - gate.waitedMs, gate.releasedAt];

export async function buildDeliveryTimeline(merge: MergeRef, overrides: Partial<DeliveryTimelineDeps> = {}, isNew = true): Promise<BuildOutcome> {
  const deps: DeliveryTimelineDeps = { ...defaultDeps, ...overrides };
  const project = deps.projectOfIssue(merge.issueId);
  const repository = project?.config.github_repo;
  if (!project || !repository || project.config.workspace?.type === 'polyrepo') return 'skipped';
  if (deps.hasTimeline(merge.issueId, merge.at)) return 'skipped';

  const branch = merge.branch ?? `feature/${merge.issueId.toLowerCase()}`;
  let pull: MergedPullRequest | null;
  try {
    pull = await deps.findPullRequest(repository, branch, merge.at, isNew);
  } catch {
    return 'retry';
  }
  if (!pull) return 'skipped';
  const { openedAt, mergedAt } = pull;

  const workspaceJournal = deps.readWorkspaceJournal(merge.issueId);
  const journal = joinJournal(deps.listJournalEvents(merge.issueId, merge.at - EVENTS_KEPT_MS), workspaceJournal ?? []);
  const previousMergeAt = Math.max(0, pull.previousMergedAt ?? 0, ...journal
    .filter((entry) => entry.type === 'merge.completed')
    .map((entry) => Date.parse(entry.at))
    .filter((at) => at < merge.at && at < mergedAt));

  const readSession = async (
    source: { id: string; cwd: string; role: Session['role']; startedAt: string },
    onBranch: string | null,
  ): Promise<Session> => {
    const session: Session = { role: source.role, startedAt: Date.parse(source.startedAt), activities: [], unreadable: [] };
    const transcripts = await deps.listTranscripts(source.id, source.cwd);
    if (transcripts.length === 0) session.unreadable.push(null);
    for (const { path, kind } of transcripts) {
      const modifiedAt = await deps.transcriptModifiedAt(path);
      if (modifiedAt !== null && modifiedAt < previousMergeAt) continue;
      const activity = modifiedAt !== null && hasTranscriptReader(kind)
        ? await deps.readActivity({ path, kind, branch: onBranch, sinceMs: previousMergeAt, untilMs: mergedAt })
        : null;
      if (activity) session.activities.push(activity);
      else session.unreadable.push(modifiedAt);
    }
    return session;
  };
  /**
   * Whether a transcript that cannot be read belongs to the time from `fromMs` to the merge. For an
   * author that is the previous merge, never the first record that could be read: the unreadable one
   * may have come before it, and then the timeline starts at a time nobody knows.
   */
  const hides = (session: Session, fromMs: number): boolean => session.unreadable.some((modifiedAt) =>
    (modifiedAt === null ? session.startedAt > previousMergeAt && session.startedAt <= mergedAt : modifiedAt >= fromMs));

  const agents = await deps.listAgents(merge.issueId);
  const agentSessions: Session[] = [];
  for (const agent of agents) {
    agentSessions.push(await readSession({ id: agent.id, cwd: agent.workspace, role: agent.role, startedAt: agent.startedAt }, null));
  }
  const conversations: Session[] = [];
  for (const conversation of await deps.listConversations(merge.issueId)) {
    if (isAgentConversationName(conversation.name)) continue;
    const session = await readSession(
      { id: conversation.tmuxSession, cwd: conversation.cwd, role: null, startedAt: conversation.createdAt }, branch,
    );
    // One conversation works on many issues: only a signed commit says that an unreadable one worked on this one.
    if (!conversation.issueWork.reasons.includes('commits')) session.unreadable = [];
    if (firstActivityAt([session]) !== null || session.unreadable.length > 0) conversations.push(session);
  }

  const reviewers = agentSessions.filter((session) => REVIEWER_ROLES.has(session.role));
  const authors = [...agentSessions.filter((session) => !REVIEWER_ROLES.has(session.role)), ...conversations];
  const firstAuthorAt = firstActivityAt(authors);
  const authorKnown = firstAuthorAt !== null && !authors.some((session) => hides(session, previousMergeAt));
  const startedAt = authorKnown ? firstAuthorAt : null;
  const windowStart = startedAt ?? openedAt;
  const inWindow = (entry: JournalEntry): boolean => Date.parse(entry.at) >= windowStart && Date.parse(entry.at) <= mergedAt;

  const reviewerKnown = !reviewers.some((session) => hides(session, windowStart))
    && (reviewers.some(({ activities }) => activities.some(({ lastAt }) => lastAt !== null && lastAt >= windowStart))
      || !journal.some((entry) => entry.type === 'review.verdict' && inWindow(entry)));

  const pipelineAgents = agentSessions.filter((session) => PIPELINE_ROLES.has(session.role));
  const builtByPipeline = pipelineAgents.some((session) => {
    const firstAt = firstActivityAt([session]);
    // Without a reader, the start of the agent is all that is known.
    return (firstAt !== null && firstAt < openedAt) || (hides(session, previousMergeAt) && session.startedAt < openedAt);
  });
  const workAgents = pipelineAgents.filter((session) => session.role !== 'plan');
  const workStartKnown = builtByPipeline && !workAgents.some((session) => hides(session, previousMergeAt));

  const gateLog = await deps.readGates(windowStart, mergedAt, deps.now());
  const agentRoots = agents.flatMap((agent) => (agent.workspace ? [agent.workspace] : []));
  const ownGates = gateLog.entries.filter((gate) => {
    if (gate.issueId?.toUpperCase() === merge.issueId || agentRoots.some((root) => isInFolder(gate.workspace, root))) return true;
    // A conversation's folder can change branches, so its other gates belong to other issues.
    return conversations.some(({ activities }) => {
      const folders = activities.flatMap((activity) => activity.folders);
      const roots = folders.filter((folder) => !folders.some((other) => folder.startsWith(`${other}/`)));
      return roots.some((root) => isInFolder(gate.workspace, root))
        && activities.some((activity) => activity.gateCommand.some((command) => overlaps(command, gateSpan(gate))));
    });
  });
  const ranQueuedGate = authors.some((session) => session.activities.some((activity) => activity.queuedGate));
  const gatesKnown = gateLog.since !== null && gateLog.since <= windowStart && !(ranQueuedGate && ownGates.length === 0);

  const ciKey = `${merge.issueId}:${merge.at}`;
  let ci: StepSources['ci'] = null;
  try {
    ci = await deps.readCi(repository, branch, windowStart, mergedAt, ciKey, isNew);
  } catch {
    if (deps.now() - mergedAt <= GIVE_UP_CI_MS) return 'retry';
  }

  const journalKnown = workspaceJournal !== null || windowStart >= deps.now() - EVENTS_KEPT_MS;
  const { steps, gateMs } = splitSteps(windowStart, mergedAt, {
    reviewer: reviewerKnown ? [...collect(reviewers, 'model'), ...collect(reviewers, 'tool'), ...collect(reviewers, 'gateCommand')] : null,
    author: authorKnown
      ? { model: collect(authors, 'model'), tool: collect(authors, 'tool'), gateCommand: collect(authors, 'gateCommand') }
      : null,
    journal: journalKnown ? journalIntervals(journal.filter((entry) => Date.parse(entry.at) > previousMergeAt), mergedAt) : null,
    gateLog: gatesKnown ? {
      ran: ownGates.map((gate): Interval => [gate.releasedAt - gate.ranMs, gate.releasedAt]),
      waited: ownGates.map((gate): Interval => [gate.releasedAt - gate.ranMs - gate.waitedMs, gate.releasedAt - gate.ranMs]),
    } : null,
    ci,
  });

  const written = deps.record({
    issueId: merge.issueId,
    projectKey: project.key,
    repository,
    journaledAt: merge.at,
    prNumber: pull.number,
    way: builtByPipeline ? 'pipeline' : 'conversation',
    startedAt,
    workStartedAt: workStartKnown ? firstActivityAt(workAgents) : null,
    openedAt,
    mergedAt,
    gateMs,
    steps,
  });
  // A failed write is tried again, with the CI runs that are kept for this merge.
  if (written === 'failed') return 'retry';
  deps.forgetCi(ciKey);
  return written === 'recorded' ? 'recorded' : 'skipped';
}

/** The merges of the last 7 days that have no timeline yet. */
function listPastMerges(): MergeRef[] {
  return getEventStore()
    .queryByTypeSince('pipeline.journal', Date.now() - EVENTS_KEPT_MS, {
      limit: 5_000, payloadEquals: { path: '$.entry.type', value: 'merge.completed' },
    })
    .flatMap((event) => {
      const entry = (event.payload as { entry?: Parameters<typeof mergeRefOf>[0] } | undefined)?.entry;
      const merge = entry ? mergeRefOf(entry) : null;
      return merge && !hasDeliveryTimeline(merge.issueId, merge.at) ? [merge] : [];
    });
}

/** Called once when the dashboard listens. A peer dashboard records nothing: the primary one does. */
export async function startDeliveryTimelines(isPeer: boolean = isPeerDashboardProcess()): Promise<void> {
  if (isPeer) return;
  await pruneGateLog(gateLogRoot(), Date.now());
  startDeliveryTimelineRecorder({ build: (merge, isNew) => buildDeliveryTimeline(merge, {}, isNew), pastMerges: listPastMerges });
}
