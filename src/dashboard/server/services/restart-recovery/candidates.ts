/**
 * Restart candidates by transcript activity time (PAN-5803, WI-3; D-4, D-6, D-12).
 *
 * After an unclean restart `conversations.status` cannot say what was live
 * (PAN-5804), so the offer is built from when each session last wrote its
 * transcript. The activity time of a session is the newer of the mtime of
 * `<OVERDECK_HOME>/agents/<session>/sessions.json` and the mtime of the
 * transcript that index names last. A session is a candidate when its activity
 * falls in `[endedAtMs − window, windowEndMs]` (10 min; 30 min for
 * `conv-flywheel`, whose loop sleeps between ticks) and no skip rule drops it.
 * In-window sessions a skip rule drops go to `notListed` with the reason.
 *
 * Agents are `agent-*` sessions with `role: 'work'` only. Each index is read
 * through its last 64 KiB (indexes reach 8 MB), at most 8 reads at once, and
 * the scan never calls `resolveSessionFile` (its fallback searches every
 * project directory).
 */
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  BackendRestartAgent,
  BackendRestartConversation,
  BackendRestartItemDetails,
  BackendRestartNotListed,
} from '@overdeck/contracts';

import { getAgentState, listAgentStatesAsync, type AgentState } from '../../../../lib/agents/agent-state-read.js';
import { createPromiseConcurrencyLimiter } from '../../../../lib/concurrency.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../../../../lib/flywheel/constants.js';
import { readHeldKickoff } from '../../../../lib/overdeck/conversation-kickoff-store.js';
import { conversationStoppedSince } from '../../../../lib/overdeck/conversation-stop-marks.js';
import { getConversationByName, listConversations } from '../../../../lib/overdeck/conversations.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { getProjectSync, resolveProjectFromIssueSync, resolveProjectKeyForCwdAsync } from '../../../../lib/projects.js';
import { parseSessionIndex } from '../../../../lib/session-history.js';

export const REBOOT_ACTIVITY_WINDOW_MS = 10 * 60_000;
export const FLYWHEEL_ACTIVITY_WINDOW_MS = 30 * 60_000;
/** A row that ended or was stopped this long before the end still counts as live at the end. */
export const ENDED_BEFORE_GRACE_MS = 60_000;
/** The most of a session index the scan reads. */
export const INDEX_TAIL_BYTES = 65_536;
const SCAN_CONCURRENCY = 8;

/** The conversation fields the scan reads. */
export interface CandidateConversationRow {
  readonly name: string;
  readonly tmuxSession: string;
  readonly title: string | null;
  readonly status: 'active' | 'ended';
  readonly endedAt: string | null;
  readonly archivedAt: string | null;
  readonly origin?: 'local' | 'vault';
  readonly releasedTo?: string | null;
  readonly cwd?: string | null;
  readonly projectKey?: string | null;
  readonly harness?: string | null;
  readonly model?: string | null;
}

/** The agent-state fields the scan reads. */
export type CandidateAgentState = Pick<AgentState, 'id' | 'issueId' | 'role' | 'model' | 'harness' | 'status' | 'stoppedAt' | 'stoppedByUser' | 'paused'>;

export interface ActivityFsDeps {
  stat: (path: string) => Promise<{ mtimeMs: number; size: number }>;
  /** Read `length` bytes at `position` as UTF-8. */
  readRange: (path: string, position: number, length: number) => Promise<string>;
}

export interface CandidateDeps extends ActivityFsDeps {
  agentsDir: () => string;
  listConversations: () => readonly CandidateConversationRow[];
  getConversation: (name: string) => CandidateConversationRow | null;
  listAgentStates: () => Promise<readonly CandidateAgentState[]>;
  getAgentState: (agentId: string) => CandidateAgentState | null;
  stoppedSince: (name: string, sinceMs: number) => boolean;
  isHeld: (name: string) => boolean;
  isPaused: (tmuxSession: string) => boolean;
  projectKeyForCwd: (cwd: string) => Promise<string | null>;
  projectName: (key: string) => string | null;
  projectForIssue: (issueId: string) => { projectKey: string; projectName: string } | null;
}

async function readRange(path: string, position: number, length: number): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

const defaultFs: ActivityFsDeps = {
  stat: async (path) => {
    const s = await stat(path);
    return { mtimeMs: s.mtimeMs, size: s.size };
  },
  readRange,
};

const defaultDeps: CandidateDeps = {
  ...defaultFs,
  agentsDir: () => join(getOverdeckHome(), 'agents'),
  listConversations: () => listConversations(),
  getConversation: (name) => getConversationByName(name),
  listAgentStates: () => listAgentStatesAsync({ skip: (name) => !name.startsWith('agent-') }),
  getAgentState: (agentId) => getAgentState(agentId),
  stoppedSince: conversationStoppedSince,
  isHeld: (name) => readHeldKickoff(name) !== null,
  isPaused: (tmuxSession) => getAgentState(tmuxSession)?.paused === true,
  projectKeyForCwd: resolveProjectKeyForCwdAsync,
  projectName: (key) => getProjectSync(key)?.name ?? null,
  projectForIssue: (issueId) => {
    const resolved = resolveProjectFromIssueSync(issueId);
    return resolved ? { projectKey: resolved.projectKey, projectName: resolved.projectName } : null;
  },
};

function withDefaults(overrides: Partial<CandidateDeps> | undefined): CandidateDeps {
  return { ...defaultDeps, ...overrides };
}

/**
 * The activity time of the session whose directory is `sessionDir`, in ms, or
 * null when it has no index or only a legacy JSON-array index. With
 * `notAfterMs`, an index written after that time answers its own mtime without
 * being read: the activity time is later still, so the caller drops it anyway.
 */
export async function readActivityTime(
  sessionDir: string,
  overrides?: Partial<ActivityFsDeps>,
  opts: { notAfterMs?: number } = {},
): Promise<number | null> {
  const fs: ActivityFsDeps = { ...defaultFs, ...overrides };
  const indexPath = join(sessionDir, 'sessions.json');
  let index: { mtimeMs: number; size: number };
  try {
    index = await fs.stat(indexPath);
  } catch {
    return null;
  }
  if (opts.notAfterMs !== undefined && index.mtimeMs > opts.notAfterMs) return index.mtimeMs;
  const start = Math.max(0, index.size - INDEX_TAIL_BYTES);
  let text: string;
  try {
    text = await fs.readRange(indexPath, start, index.size - start);
  } catch {
    return null;
  }
  if (start > 0) {
    // Drop the first, partial line.
    const newline = text.indexOf('\n');
    text = newline < 0 ? '' : text.slice(newline + 1);
  } else if (text.trimStart().startsWith('[')) {
    // A legacy JSON array of ids carries no times; only lines after it count.
    const arrayEnd = text.lastIndexOf(']');
    text = arrayEnd < 0 ? '' : text.slice(arrayEnd + 1);
  }
  const entries = parseSessionIndex(text);
  if (entries.length === 0) return null;
  const transcriptPath = entries[entries.length - 1]?.path;
  if (!transcriptPath) return index.mtimeMs;
  try {
    return Math.max(index.mtimeMs, (await fs.stat(transcriptPath)).mtimeMs);
  } catch {
    return index.mtimeMs;
  }
}

function windowFor(session: string): number {
  return session === FLYWHEEL_CONVERSATION_SESSION ? FLYWHEEL_ACTIVITY_WINDOW_MS : REBOOT_ACTIVITY_WINDOW_MS;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

async function conversationDetails(
  row: CandidateConversationRow,
  activityMs: number | null,
  deps: CandidateDeps,
): Promise<BackendRestartItemDetails> {
  let projectKey = row.projectKey ?? null;
  if (!projectKey && row.cwd) {
    try {
      projectKey = await deps.projectKeyForCwd(row.cwd);
    } catch {
      projectKey = null;
    }
  }
  return {
    session: row.tmuxSession,
    projectKey,
    projectName: projectKey ? (deps.projectName(projectKey) ?? projectKey) : null,
    harness: row.harness ?? null,
    model: row.model ?? null,
    lastActivityAt: isoOrNull(activityMs),
  };
}

function agentDetails(state: CandidateAgentState, activityMs: number | null, deps: CandidateDeps): BackendRestartItemDetails & { role: string | null } {
  let project: { projectKey: string; projectName: string } | null = null;
  try {
    project = state.issueId ? deps.projectForIssue(state.issueId) : null;
  } catch {
    project = null;
  }
  return {
    session: state.id,
    projectKey: project?.projectKey ?? null,
    projectName: project?.projectName ?? null,
    harness: state.harness ?? null,
    model: state.model ?? null,
    role: state.role ?? null,
    lastActivityAt: isoOrNull(activityMs),
  };
}

/** Display facts for one conversation; empty when the row is gone. */
export async function describeConversation(name: string, overrides?: Partial<CandidateDeps>): Promise<BackendRestartItemDetails> {
  const deps = withDefaults(overrides);
  const row = deps.getConversation(name);
  if (!row) return {};
  const activityMs = await readActivityTime(join(deps.agentsDir(), row.tmuxSession), deps);
  return conversationDetails(row, activityMs, deps);
}

/** Display facts for one agent; only the session when its state is gone. */
export async function describeAgent(agentId: string, overrides?: Partial<CandidateDeps>): Promise<BackendRestartItemDetails & { role: string | null }> {
  const deps = withDefaults(overrides);
  const state = deps.getAgentState(agentId);
  if (!state) return { session: agentId, role: null };
  const activityMs = await readActivityTime(join(deps.agentsDir(), state.id), deps);
  return agentDetails(state, activityMs, deps);
}

/** An operator conversation this machine owns (archived, vault and released rows never reach the scan). */
function isLocalConversation(row: CandidateConversationRow): boolean {
  return row.tmuxSession.startsWith('conv-') && !row.archivedAt && row.origin !== 'vault' && !row.releasedTo;
}

function conversationSkipReason(row: CandidateConversationRow, endedAtMs: number, deps: CandidateDeps): string | null {
  const graceStart = endedAtMs - ENDED_BEFORE_GRACE_MS;
  if (deps.stoppedSince(row.name, graceStart)) return 'stopped on purpose';
  if (deps.isPaused(row.tmuxSession)) return 'paused';
  if (deps.isHeld(row.name)) return 'held';
  if (row.status === 'ended' && row.endedAt && Date.parse(row.endedAt) < graceStart) return 'ended before the restart';
  return null;
}

function agentSkipReason(state: CandidateAgentState, endedAtMs: number): string | null {
  if (state.paused) return 'paused';
  if (state.stoppedByUser) return 'stopped on purpose';
  if (state.status === 'stopped' && state.stoppedAt && Date.parse(state.stoppedAt) < endedAtMs - ENDED_BEFORE_GRACE_MS) {
    return 'ended before the restart';
  }
  return null;
}

export interface RestartCandidates {
  conversations: BackendRestartConversation[];
  agents: BackendRestartAgent[];
  notListed: BackendRestartNotListed[];
}

/**
 * The conversations and work agents whose activity time falls in the window
 * before `endedAtMs` (and not after `windowEndMs`), with the in-window sessions
 * a skip rule drops in `notListed`. Liveness is the caller's to check.
 */
export async function selectRestartCandidates(
  input: { endedAtMs: number; windowEndMs: number; kinds: ReadonlyArray<'conversation' | 'agent'> },
  overrides?: Partial<CandidateDeps>,
): Promise<RestartCandidates> {
  const deps = withDefaults(overrides);
  const { endedAtMs, windowEndMs } = input;
  const limit = createPromiseConcurrencyLimiter(SCAN_CONCURRENCY);
  const agentsDir = deps.agentsDir();
  const inWindow = (session: string, activityMs: number | null): activityMs is number =>
    activityMs !== null && activityMs >= endedAtMs - windowFor(session) && activityMs <= windowEndMs;
  const result: RestartCandidates = { conversations: [], agents: [], notListed: [] };

  const conversationScan = input.kinds.includes('conversation')
    ? Promise.all(deps.listConversations()
      .filter((row) => isLocalConversation(row)
        && (row.status === 'active' || (row.endedAt !== null && Date.parse(row.endedAt) >= endedAtMs - windowFor(row.tmuxSession))))
      .map((row) => limit(async () => {
        const activityMs = await readActivityTime(join(agentsDir, row.tmuxSession), deps, { notAfterMs: windowEndMs });
        if (!inWindow(row.tmuxSession, activityMs)) return null;
        const reason = conversationSkipReason(row, endedAtMs, deps);
        if (reason) return { row, reason, details: null };
        return { row, reason: null, details: await conversationDetails(row, activityMs, deps) };
      })))
    : Promise.resolve([]);

  const agentScan = input.kinds.includes('agent')
    ? deps.listAgentStates().then((states) => Promise.all(states
      .filter((state) => state.role === 'work' && state.id.startsWith('agent-'))
      .map((state) => limit(async () => {
        const activityMs = await readActivityTime(join(agentsDir, state.id), deps, { notAfterMs: windowEndMs });
        if (!inWindow(state.id, activityMs)) return null;
        const reason = agentSkipReason(state, endedAtMs);
        if (reason) return { state, reason, details: null };
        return { state, reason: null, details: agentDetails(state, activityMs, deps) };
      }))))
    : Promise.resolve([]);

  const [conversations, agents] = await Promise.all([conversationScan, agentScan]);
  for (const found of conversations) {
    if (!found) continue;
    if (found.reason !== null) {
      result.notListed.push({ id: found.row.name, kind: 'conversation', label: found.row.title ?? found.row.name, reason: found.reason });
    } else if (found.details) {
      result.conversations.push({ name: found.row.name, title: found.row.title, ...found.details });
    }
  }
  for (const found of agents) {
    if (!found) continue;
    const issueId = found.state.issueId || null;
    const label = `${issueId ?? found.state.id} work agent`;
    if (found.reason !== null) {
      result.notListed.push({ id: found.state.id, kind: 'agent', label, reason: found.reason });
    } else if (found.details) {
      result.agents.push({ id: found.state.id, issueId, label, ...found.details });
    }
  }
  return result;
}
