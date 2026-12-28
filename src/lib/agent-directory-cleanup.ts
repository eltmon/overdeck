/**
 * Agent directory cleanup — identifies and removes orphaned legacy agent directories.
 *
 * Valid directories (preserved):
 *   - agent-<issueId>    — work agents (always preserved)
 *   - planning-<issueId> — planning agents (always preserved)
 *   - agent-*-worker-<n> — workers, also without an issue id (always preserved)
 *   - conv-*             — conversation directories (ALWAYS preserved: ohmypi
 *                          conversations write their only transcript to
 *                          conv-<name>/sessions/*.jsonl via --session-dir, and
 *                          codex conversations keep rollout JSONLs under
 *                          conv-<name>/codex-home/sessions/. Deleting these
 *                          destroys conversation history permanently — 2026-07-05
 *                          incident: a boot-time `pan sync` wiped every ended
 *                          pi/codex conversation transcript.)
 *   - ext-*              — external agent registrations (PAN-3920 W18): a
 *                          write-once registration.json plus the append-only
 *                          sessions.json that points at a transcript another
 *                          tool wrote. They are facts, never status; cleanup
 *                          keeps them (the Codex plugin deletes its own job
 *                          records, so this is the only copy of the link).
 *
 * Legacy directories (eligible for cleanup when no tmux session is running):
 *   - work-<issueId>, review-<issueId>, test-<issueId>, merge-<issueId>
 *   - agent-<number>, agent-agent-*, agent-* with uppercase prefix
 *   - specialist-*
 *   - Any other non-standard name
 */

import { existsSync, readdirSync } from 'fs';
import { access, readdir } from 'node:fs/promises';
import { join } from 'path';
import { Effect } from 'effect';
import { AGENTS_DIR } from './paths.js';
import { listSessionNames } from './tmux.js';
import { parseIssueId } from './issue-id.js';
import { getAgentState } from './agents.js';
import { isWorkerId } from './agents/worker/ids.js';
import { hasPrunableFiles, pruneAgentStateDir } from './agents/state-dir-removal.js';

export const CLOSED_ISSUE_AGENT_DIR_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Valid agent directory naming patterns.
 *
 * Standard issue IDs:  PREFIX-NUMBER  → normalized to lowercase with dash
 * Rally issue IDs:    PREFIX_NUMBER  → normalized to lowercase, no dash
 *
 * Examples of valid names:
 *   agent-pan-801, agent-min-215, agent-f29698
 *   planning-pan-801, planning-min-215
 *
 * Examples of legacy names (no longer created):
 *   agent-108, agent-MIN-791, agent-agent-pan-699, agent-pan-test-1
 *   work-pan-208, review-pan-646, test-pan-646, merge-pan-646
 *   conv-20260411-1125, specialist-overdeck-test-agent
 */

/**
 * Check whether a directory name matches a valid work-agent directory pattern.
 *
 * Work-agent directories (agent-<issueId>) are always preserved, and so are
 * strike directories (strike-<issueId>) — strike sessions are registered in
 * the agents table and their state dir holds session history/mail like any other
 * agent. Reaping them orphans the DB row and drops the strike node from the
 * issue tree.
 * Planning-agent directories are durable session history and are preserved
 * after their terminal exits just like work and strike directories.
 * Worker directories are kept under any id: a council without an issue runs its
 * members as agent-council_<project>-worker-<n> (PAN-7669), and for Codex and Pi
 * the directory holds the only transcript.
 */
export function isValidAgentDirectoryName(name: string): boolean {
  if (isWorkerId(name)) return true;

  const match = name.match(/^(?:agent|planning|strike)-(.+)$/);
  if (!match) return false;

  const suffix = match[1]!;
  // Current code always lowercases issue IDs before creating directories
  if (suffix !== suffix.toLowerCase()) return false;

  // Direct agent-<issueId> directories (work agents, role orchestrators without suffix)
  if (parseIssueId(suffix) !== null) return true;

  // Specialist directories: agent-<issueId>-<role> or agent-<issueId>-<role>-<subRole>
  // e.g. agent-pan-457-review-correctness, agent-pan-457-test, agent-pan-457-ship
  // Also work agents with slots: agent-pan-457-1. A Rally id is one part: agent-us100-review
  const parts = suffix.split('-');
  for (let i = 1; i <= parts.length; i++) {
    const candidate = parts.slice(0, i).join('-');
    if (parseIssueId(candidate) !== null) {
      const remainder = parts.slice(i).join('-');
      if (remainder && /^[a-z0-9-]+$/.test(remainder)) return true;
    }
  }

  return false;
}

/**
 * Check whether a directory name is a conversation (conv-*) directory.
 *
 * Conversation launcher/state files live in ~/.overdeck/conversations/, but the
 * conv-* directory under ~/.overdeck/agents/ is the canonical transcript home
 * for non-claude harnesses: ohmypi writes sessions/*.jsonl there (--session-dir)
 * and codex keeps rollout JSONLs under codex-home/sessions/. These directories
 * must NEVER be auto-removed — doing so permanently destroys conversation
 * history.
 */
export function isConversationDirectory(name: string): boolean {
  return name.startsWith('conv-');
}

/**
 * Check whether a directory name is an external agent registration (ext-*).
 * Registrations are write-once facts about agents another tool launched; they
 * must never be auto-removed (PAN-3920 D20).
 */
export function isExternalAgentDirectory(name: string): boolean {
  return name.startsWith('ext-');
}

export function getAgentDirectoryIssueId(name: string): string | null {
  const match = name.match(/^(?:agent|planning)-(.+)$/);
  if (!match) return null;

  const suffix = match[1]!;
  if (suffix !== suffix.toLowerCase()) return null;

  const direct = parseIssueId(suffix);
  if (direct) return direct.raw.toUpperCase();

  const parts = suffix.split('-');
  for (let i = 1; i <= parts.length; i++) {
    const candidate = parts.slice(0, i).join('-');
    const parsed = parseIssueId(candidate);
    if (parsed) return parsed.raw.toUpperCase();
  }

  return null;
}

export interface OrphanedAgentDir {
  name: string;
  path: string;
  hasRunningSession: boolean;
}

/**
 * Find agent directories with no running session and no issue to keep them.
 * Rejects when the agents directory or the tmux session listing fails.
 */
export async function findOrphanedAgentDirs(
  agentsDir: string = AGENTS_DIR,
): Promise<OrphanedAgentDir[]> {
  if (!existsSync(agentsDir)) {
    return [];
  }

  const entries = readdirSync(agentsDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);

  const sessionNames = await Effect.runPromise(listSessionNames());
  const sessionSet = new Set(sessionNames);

  const orphaned: OrphanedAgentDir[] = [];
  for (const name of dirs) {
    // Work-agent directories are always valid
    if (isValidAgentDirectoryName(name)) continue;

    // Conversation directories hold the only transcript for ohmypi/codex
    // conversations (sessions/*.jsonl, codex-home/sessions/). Never touch them.
    if (isConversationDirectory(name)) continue;

    // External agent registrations are write-once facts (PAN-3920 D20).
    if (isExternalAgentDirectory(name)) continue;

    const dirPath = join(agentsDir, name);
    orphaned.push({
      name,
      path: dirPath,
      hasRunningSession: sessionSet.has(name),
    });
  }

  return orphaned;
}

export interface CleanupResult {
  /** Directories that were removed */
  removed: string[];
  /** Directories skipped because a tmux session is still running */
  protected: string[];
  /** Directories that would be removed (dry run) */
  wouldRemove: string[];
  /** Total orphaned directories found */
  totalOrphaned: number;
}

/**
 * Remove orphaned agent directories. Rejects when the orphan scan fails;
 * individual removal failures are swallowed, so a partial cleanup is the worst case.
 */
export async function cleanupAgentDirectories(options: {
  dryRun?: boolean;
  force?: boolean;
  agentsDir?: string;
} = {}): Promise<CleanupResult> {
  const { dryRun = false, force = false, agentsDir = AGENTS_DIR } = options;

  const orphaned = await findOrphanedAgentDirs(agentsDir);
  const protectedDirs = orphaned.filter((d) => d.hasRunningSession);
  const removable = orphaned.filter((d) => !d.hasRunningSession);

  const result: CleanupResult = {
    removed: [],
    protected: protectedDirs.map((d) => d.name),
    wouldRemove: [],
    totalOrphaned: orphaned.length,
  };

  if (removable.length === 0) {
    return result;
  }

  if (dryRun) {
    result.wouldRemove = removable.map((d) => d.name);
    return result;
  }

  if (!force) {
    // Prompt for confirmation is handled by the CLI caller; this function
    // focuses on the actual cleanup logic.
  }

  for (const dir of removable) {
    try {
      await pruneAgentStateDir(dir.path, agentsDir);
      result.removed.push(dir.name);
    } catch {
      // Non-fatal — directory may have already been removed or permissions changed.
    }
  }

  return result;
}

type IssueReadSourceState = {
  identifier?: unknown;
  id?: unknown;
  status?: unknown;
  state?: unknown;
  canonicalStatus?: unknown;
  rawTrackerState?: unknown;
  completedAt?: unknown;
  closedAt?: unknown;
};

export interface ClosedIssueAgentDir {
  name: string;
  path: string;
  issueId: string;
  closedAt: string;
  ageMs: number;
  hasRunningSession: boolean;
  hasStateFile: boolean;
  containsJsonl: boolean;
}

export interface ClosedIssueAgentCleanupResult {
  removed: string[];
  protected: string[];
  wouldRemove: string[];
  totalCandidates: number;
}

function normalizeIssueId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = parseIssueId(trimmed);
  return (parsed?.raw ?? trimmed).toUpperCase();
}

function isClosedIssueState(issue: IssueReadSourceState): boolean {
  const state = String(issue.state ?? '').toLowerCase();
  const status = String(issue.status ?? '').toLowerCase();
  const canonicalStatus = String(issue.canonicalStatus ?? '').toLowerCase();
  const rawTrackerState = String(issue.rawTrackerState ?? '').toLowerCase();
  return Boolean(
    issue.completedAt ||
    issue.closedAt ||
    state === 'closed' ||
    status === 'done' ||
    status === 'closed' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'completed' ||
    canonicalStatus === 'done' ||
    canonicalStatus === 'closed' ||
    canonicalStatus === 'cancelled' ||
    canonicalStatus === 'canceled' ||
    canonicalStatus === 'completed' ||
    rawTrackerState === 'closed' ||
    rawTrackerState === 'done' ||
    rawTrackerState === 'completed',
  );
}

function getClosedIssueTimes(issues: unknown[]): Map<string, number> {
  const closed = new Map<string, number>();
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue;
    const item = issue as IssueReadSourceState;
    const issueId = normalizeIssueId(item.identifier) ?? normalizeIssueId(item.id);
    if (!issueId || !isClosedIssueState(item)) continue;

    const closedTimestamp = item.completedAt ?? item.closedAt;
    if (typeof closedTimestamp !== 'string') continue;

    const closedAtMs = Date.parse(closedTimestamp);
    if (!Number.isFinite(closedAtMs)) continue;
    closed.set(issueId, closedAtMs);
  }
  return closed;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readAgentStateIssueId(dirPath: string): Promise<string | null> {
  try {
    const agentId = dirPath.split('/').pop() ?? '';
    const issueId = getAgentState(agentId)?.issueId;
    return issueId ? normalizeIssueId(issueId) : null;
  } catch {
    return null;
  }
}

async function directoryContainsJsonl(dirPath: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    const entryPath = join(dirPath, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) return true;
    if (entry.isDirectory() && await directoryContainsJsonl(entryPath)) return true;
  }

  return false;
}

/** Find agent directories whose issue is closed and whose grace period has passed. */
export async function findClosedIssueAgentDirs(options: {
  issues: unknown[];
  agentsDir?: string;
  nowMs?: number;
  graceMs?: number;
}): Promise<ClosedIssueAgentDir[]> {
  const agentsDir = options.agentsDir ?? AGENTS_DIR;
  const nowMs = options.nowMs ?? Date.now();
  const graceMs = options.graceMs ?? CLOSED_ISSUE_AGENT_DIR_GRACE_MS;
  const closedIssueTimes = getClosedIssueTimes(options.issues);
  if (closedIssueTimes.size === 0 || !await pathExists(agentsDir)) return [];

  const sessionNames = await Effect.runPromise(listSessionNames());
  const sessionSet = new Set(sessionNames);
  const entries = await readdir(agentsDir, { withFileTypes: true });
  const candidates: ClosedIssueAgentDir[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const dirPath = join(agentsDir, entry.name);
    const stateIssueId = await readAgentStateIssueId(dirPath);
    const issueId = stateIssueId ?? getAgentDirectoryIssueId(entry.name);
    if (!issueId) continue;

    const closedAtMs = closedIssueTimes.get(issueId);
    if (closedAtMs === undefined) continue;

    const ageMs = nowMs - closedAtMs;
    if (ageMs <= graceMs) continue;

    candidates.push({
      name: entry.name,
      path: dirPath,
      issueId,
      closedAt: new Date(closedAtMs).toISOString(),
      ageMs,
      hasRunningSession: sessionSet.has(entry.name),
      hasStateFile: getAgentState(entry.name) !== null,
      containsJsonl: await directoryContainsJsonl(dirPath),
    });
  }

  return candidates;
}

/** The live state of the one issue, never a cached answer. */
async function isClosedInTracker(issueId: string): Promise<boolean> {
  const { readLiveTrackerIssueState } = await import('./cloister/issue-closed.js');
  // The dashboard asks this at its start, before it is known what changed (PAN-7441).
  const { decisionRead } = await import('./github-state/decision-read.js');
  return await decisionRead({ kind: 'clean-up', subject: issueId.toUpperCase() }, () => readLiveTrackerIssueState(issueId)) === 'closed';
}

/**
 * Remove the agent directories of closed issues (see {@link findClosedIssueAgentDirs}).
 * `issues` is a list and may be old, so `isClosedNow` asks the tracker for the one issue
 * before anything is removed; not closed, or no answer, keeps the directory (PAN-7251).
 */
export async function cleanupClosedIssueAgentDirectories(options: {
  issues: unknown[];
  dryRun?: boolean;
  force?: boolean;
  agentsDir?: string;
  nowMs?: number;
  graceMs?: number;
  isClosedNow?: (issueId: string) => Promise<boolean>;
}): Promise<ClosedIssueAgentCleanupResult> {
  const agentsDir = options.agentsDir ?? AGENTS_DIR;
  const candidates = await findClosedIssueAgentDirs(options);
  const protectedDirs = candidates.filter((dir) => dir.hasRunningSession || dir.containsJsonl);
  // PAN-7517: the folder stays after a prune, with its state. Without anything left to remove there is nothing to ask or to say.
  const removable: ClosedIssueAgentDir[] = [];
  for (const dir of candidates) if (!dir.hasRunningSession && !dir.containsJsonl && await hasPrunableFiles(dir.path)) removable.push(dir);
  const result: ClosedIssueAgentCleanupResult = {
    removed: [],
    protected: protectedDirs.map((dir) => dir.name),
    wouldRemove: [],
    totalCandidates: protectedDirs.length + removable.length,
  };

  if (options.dryRun) {
    result.wouldRemove = removable.map((dir) => dir.name);
    return result;
  }

  if (!options.force) {
    // Startup owns the non-interactive cleanup path; CLI callers should use dry-run.
  }

  const closedNow = new Map<string, Promise<boolean>>();
  const isClosedNow = (issueId: string): Promise<boolean> => {
    const asked = closedNow.get(issueId) ?? (options.isClosedNow ?? isClosedInTracker)(issueId).catch(() => false);
    closedNow.set(issueId, asked);
    return asked;
  };

  for (const dir of removable) {
    if (!await isClosedNow(dir.issueId)) {
      result.protected.push(dir.name);
      continue;
    }
    try {
      await pruneAgentStateDir(dir.path, agentsDir);
      result.removed.push(dir.name);
    } catch {
      // Non-fatal — directory may have already been removed or permissions changed.
    }
  }

  return result;
}
