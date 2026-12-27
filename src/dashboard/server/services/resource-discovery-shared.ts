import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { linkedConversationName } from '@overdeck/contracts';

import { listConversations, type LegacyConversation as Conversation } from '../../../lib/overdeck/conversations.js';
import { noteHostToolSpawnFailed, resolveHostTool } from '../../../lib/host-tools.js';
import { listLinkedConversations } from '../../../lib/overdeck/linked-conversations.js';
import { getCachedDockerContainerLifecycleObservedAt, getCachedDockerContainerLifecycleSnapshot } from '../../../lib/docker-stats.js';
import { getRuntimeCensus } from '../../../lib/runtime-census.js';
import { DOCKER_PS_SNAPSHOT_MAX_AGE_MS } from './workspace-status-reader.js';

import { type EpicProgress, type EpicSourceRow, epicProgressByIssue } from './epic-progress.js';

const execFileAsync = promisify(execFile);

export interface TrackerIssueRecord {
  identifier?: string;
  title?: string;
  state?: string;
  status?: string;
  rawTrackerState?: string;
  source?: string;
  createdAt?: string;
  totalChildCount?: number;
  completedChildCount?: number;
  inProgressChildCount?: number;
}

interface ActiveRemoteAgentState {
  issueId: string;
  vmName: string;
  status: string;
  model: string;
  startedAt: string;
}

/** A cached conversation on a linked machine that names an issue (PAN-4734 FR-14). */
export interface LinkedIssueConversation {
  /** The negative `linked_conversations` rowid, as in the merged conversation list. */
  id: number;
  /** `@<environmentId>/<name>`, the conversation's route key. */
  name: string;
  issueId: string;
  title: string | null;
  status: string;
  tmuxSession: null;
  origin: 'linked';
}

export interface SharedResourceSignals {
  trackerIssues: Map<string, TrackerIssueRecord>;
  epics: Map<string, EpicProgress>;
  tmuxSessions: string[];
  dockerContainers: string[];
  conversations: Conversation[];
  linkedConversations: LinkedIssueConversation[];
  remoteAgentStates: ActiveRemoteAgentState[];
}

async function loadTrackerSignals(): Promise<Pick<SharedResourceSignals, 'trackerIssues' | 'epics'>> {
  const trackerIssues = new Map<string, TrackerIssueRecord>();
  let epics = new Map<string, EpicProgress>();
  try {
    const { getSharedIssueService } = await import('./issue-service-singleton.js');
    const service = await getSharedIssueService();
    for (const issue of service.getIssues() as TrackerIssueRecord[]) {
      if (issue.identifier) trackerIssues.set(issue.identifier.toUpperCase(), issue);
    }
    // Unfiltered: the default list drops backlog rows, and an open child missing here would count as closed.
    epics = epicProgressByIssue(service.getIssues({ cycle: 'all', includeCompleted: true }) as EpicSourceRow[]);
  } catch {
    // A cold issue service contributes no tracker signals to this snapshot.
  }
  return { trackerIssues, epics };
}

export async function loadDockerContainers(): Promise<string[]> {
  const docker = resolveHostTool('docker');
  if (docker === null) return [];
  // PAN-5972: the Docker collector already lists every container; `docker ps` names those that are up.
  const observedAt = getCachedDockerContainerLifecycleObservedAt();
  if (observedAt !== null && Date.now() - Date.parse(observedAt) <= DOCKER_PS_SNAPSHOT_MAX_AGE_MS) {
    return getCachedDockerContainerLifecycleSnapshot().filter(({ status }) => /^(?:up|restarting)\b/i.test(status)).map(({ name }) => name);
  }
  try {
    const { stdout } = await execFileAsync(docker, ['ps', '--format', '{{.Names}}'], {
      encoding: 'utf-8',
      timeout: 5000,
    });
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error) {
    noteHostToolSpawnFailed('docker', error);
    return [];
  }
}

/** Linked conversations with an issue that are still on their machine (not pulled here). */
function loadLinkedIssueConversations(): LinkedIssueConversation[] {
  try {
    return listLinkedConversations({ readOnly: true })
      .filter((record) => record.row.issueId && record.row.releasedTo === null)
      .map((record) => ({
        id: -record.id,
        name: linkedConversationName(record.environmentId, record.name),
        issueId: record.row.issueId!,
        title: record.row.title,
        status: record.row.status,
        tmuxSession: null,
        origin: 'linked' as const,
      }));
  } catch {
    // The linked cache is optional for resource discovery.
    return [];
  }
}

async function loadActiveRemoteAgentStates(): Promise<ActiveRemoteAgentState[]> {
  try {
    const { listActiveRemoteAgentStates } = await import('../../../lib/remote/remote-agents.js');
    return listActiveRemoteAgentStates();
  } catch {
    return [];
  }
}

export async function captureSharedResourceSignals(): Promise<SharedResourceSignals> {
  const [trackerSignals, runtimeCensus, dockerContainers, remoteAgentStates] = await Promise.all([
    loadTrackerSignals(),
    getRuntimeCensus(),
    loadDockerContainers(),
    loadActiveRemoteAgentStates(),
  ]);
  const tmuxSessions = [...runtimeCensus.sessionNames];
  let conversations: Conversation[] = [];
  try {
    conversations = listConversations();
  } catch {
    // Conversation state is optional for resource discovery.
  }
  return { ...trackerSignals, tmuxSessions, dockerContainers, conversations, linkedConversations: loadLinkedIssueConversations(), remoteAgentStates };
}
