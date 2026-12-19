/**
 * Eligibility for Edit from here (rewind) and Fork from here (PAN-5852 D-3 to D-6, D-14).
 *
 * `messageEligibility` is pure over the server's parsed rows; the server's options and
 * POST calls are the authority, while the client only shows buttons. `conversationBusy`
 * unions three signals (D-5), because each covers the others' gaps. `fileRestoreVerdict`
 * decides whether **Revert files too** is offered. Every git call is an async execFile.
 */
import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import {
  getHarnessBehavior,
  isConversationWorking,
  isSyntheticUserRow,
  lastServerRowId,
  userTurns,
  type ChatMessage,
  type CompactBoundary,
  type RuntimeName,
  type WorkLogEntry,
} from '@overdeck/contracts';

import { gitEnvForFolder } from '../git/folder-git.js';
import { listAgentStatesAsync } from '../agents/agent-state-read.js';
import { isSessionAtTurnBoundary } from '../agents/liveness.js';
import { getRuntimeSnapshot } from '../agent-runtime-mirror.js';
import { listCheckpoints } from '../checkpoint/checkpoint-manager.js';
import { listConversations, type LegacyConversation } from '../overdeck/conversations.js';
import { conversationSessionAlive } from '../overdeck/conversation-liveness.js';
import { findPrimaryCheckout } from '../projects/primary-checkout.js';
import { checkpointForUserRow, parseRewindSnapshotId } from './rewind-snapshots.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;

export type RewindAction = 'rewind' | 'fork';

export const REWIND_REASONS = {
  tierNone: 'This conversation’s agent cannot rewind or fork its history.',
  vault: 'This is a read-only copy of a conversation from another machine.',
  released: 'This conversation continues on another machine; this copy is read-only.',
  ended: 'This conversation has ended.',
  forking: 'A fork of this conversation is in progress.',
  notInParse: 'This message is before the conversation’s last compaction.',
  notUser: 'Only a message you sent can be edited.',
  synthetic: 'This message was not typed by you, so it cannot be edited.',
  notAnchor: 'Fork from here works on the last response of a turn.',
  inProgress: 'This response is still being written.',
  busy: 'Interrupt the current turn before rewinding.',
  staleRewind: 'The conversation has changed. Select a message to rewind again.',
  staleFork: 'The conversation has changed. Select a message to fork from again.',
  noSnapshot: 'No snapshot was taken before this message (it was not sent from the dashboard, or this directory is not a git repository).',
  notGit: 'This directory is not a git repository.',
  primary: 'This conversation runs in the project’s primary checkout, which other sessions share.',
} as const;

export type EligibilityVerdict =
  | { ok: true; cutIndex: number | null }
  | { ok: false; code: 'ineligible' | 'busy'; reason: string };

type EligibilityConversation = Pick<LegacyConversation, 'status' | 'forkStatus' | 'origin' | 'releasedTo'>;

/** Rows from the last compact boundary on; earlier rows are outside the addressable window (D-3). */
function firstAddressableTime(boundaries: readonly CompactBoundary[] | undefined): number | null {
  if (!boundaries || boundaries.length === 0) return null;
  const times = boundaries.map((boundary) => Date.parse(boundary.timestamp)).filter((ms) => Number.isFinite(ms));
  return times.length > 0 ? Math.max(...times) : null;
}

/** D-4: whether `messageId` may be rewound to or forked from. `cutIndex` is the first dropped row. */
export function messageEligibility(input: {
  action: RewindAction;
  rows: readonly ChatMessage[];
  messageId: string;
  harness: RuntimeName;
  conv: EligibilityConversation;
  busy: boolean;
  compactBoundaries?: readonly CompactBoundary[];
}): EligibilityVerdict {
  const { action, rows, messageId, conv } = input;
  const ineligible = (reason: string): EligibilityVerdict => ({ ok: false, code: 'ineligible', reason });
  if (getHarnessBehavior(input.harness).capabilities.conversationRewind === 'none') return ineligible(REWIND_REASONS.tierNone);
  if (conv.origin === 'vault') return ineligible(REWIND_REASONS.vault);
  if (conv.releasedTo) return ineligible(REWIND_REASONS.released);
  if (conv.status === 'ended') return ineligible(REWIND_REASONS.ended);
  if (conv.forkStatus) return ineligible(REWIND_REASONS.forking);

  const index = rows.findIndex((row) => row.id === messageId);
  if (index < 0) return ineligible(REWIND_REASONS.notInParse);
  const target = rows[index]!;
  const windowStart = firstAddressableTime(input.compactBoundaries);
  if (windowStart !== null && Date.parse(target.createdAt) < windowStart) return ineligible(REWIND_REASONS.notInParse);

  if (action === 'rewind') {
    if (target.role !== 'user') return ineligible(REWIND_REASONS.notUser);
    if (target.localCommand || isSyntheticUserRow(target)) return ineligible(REWIND_REASONS.synthetic);
    if (input.busy) return { ok: false, code: 'busy', reason: REWIND_REASONS.busy };
    return { ok: true, cutIndex: index };
  }

  const turns = userTurns(rows);
  const turnIndex = turns.findIndex((turn) => turn.anchorId === messageId);
  if (turnIndex < 0) return ineligible(REWIND_REASONS.notAnchor);
  if (target.streaming || (input.busy && turnIndex === turns.length - 1)) return ineligible(REWIND_REASONS.inProgress);
  const next = rows.findIndex((row, rowIndex) => rowIndex > index && row.role === 'user');
  return { ok: true, cutIndex: next < 0 ? null : next };
}

/** D-6: the client's `expectedLastRowId` must equal the last server row of this parse. */
export function isStale(rows: readonly ChatMessage[], expectedLastRowId: string | null | undefined): boolean {
  return (expectedLastRowId ?? null) !== lastServerRowId(rows);
}

export interface BusyDeps {
  sessionAlive?: (tmuxSession: string) => Promise<boolean>;
  hasRuntimeSnapshot?: (tmuxSession: string) => boolean;
  atTurnBoundary?: (tmuxSession: string) => boolean;
  nowMs?: number;
}

/**
 * D-5: busy when compacting, when the transcript shows a turn in progress, or when the
 * runtime mirror holds a snapshot for the session that is not at a turn boundary.
 */
export async function conversationBusy(
  conv: Pick<LegacyConversation, 'tmuxSession'>,
  rows: { messages: readonly ChatMessage[]; workLog: readonly WorkLogEntry[]; compacting: boolean },
  deps: BusyDeps = {},
): Promise<boolean> {
  if (rows.compacting) return true;
  const alive = await (deps.sessionAlive ?? conversationSessionAlive)(conv.tmuxSession).catch(() => false);
  if (isConversationWorking(alive, rows.messages, rows.workLog, deps.nowMs)) return true;
  const hasSnapshot = deps.hasRuntimeSnapshot ?? ((id: string) => Effect.runSync(getRuntimeSnapshot(id)) !== null);
  const atBoundary = deps.atTurnBoundary ?? isSessionAtTurnBoundary;
  return hasSnapshot(conv.tmuxSession) && !atBoundary(conv.tmuxSession);
}

export interface CwdSharer {
  kind: 'conversation' | 'agent';
  id: string;
  label: string;
}

export interface SharerDeps {
  listConversations?: () => Array<Pick<LegacyConversation, 'name' | 'tmuxSession' | 'cwd' | 'title' | 'archivedAt' | 'origin' | 'status'>>;
  sessionAlive?: (tmuxSession: string) => Promise<boolean>;
  listAgents?: () => Promise<Array<{ id: string; status: string; workspace?: string | null; issueId?: string | null }>>;
}

async function canonicalDir(path: string): Promise<string> {
  const real = await realpath(path).catch(() => resolve(path));
  return real.endsWith('/') ? real : `${real}/`;
}

function overlaps(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/** Live local conversations and running agents whose cwd equals, contains or lies inside `cwd`. */
export async function findCwdSharers(cwd: string, excludeConversation: string, deps: SharerDeps = {}): Promise<CwdSharer[]> {
  const target = await canonicalDir(cwd);
  const sessionAlive = deps.sessionAlive ?? conversationSessionAlive;
  const sharers: CwdSharer[] = [];
  for (const conv of (deps.listConversations ?? listConversations)()) {
    if (conv.name === excludeConversation || conv.archivedAt || conv.origin !== 'local' || conv.status === 'ended') continue;
    if (!overlaps(target, await canonicalDir(conv.cwd))) continue;
    if (!(await sessionAlive(conv.tmuxSession).catch(() => false))) continue;
    sharers.push({ kind: 'conversation', id: conv.name, label: `Conversation “${conv.title ?? conv.name}”` });
  }
  const agents = await (deps.listAgents ?? (() => listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') })))().catch(() => []);
  for (const agent of agents) {
    if (agent.status !== 'running' || !agent.workspace) continue;
    if (!overlaps(target, await canonicalDir(agent.workspace))) continue;
    sharers.push({ kind: 'agent', id: agent.id, label: agent.issueId ? `The ${agent.issueId} agent (${agent.id})` : `Agent ${agent.id}` });
  }
  return sharers;
}

export type FileRestoreVerdict =
  | { available: true; snapshotId: string; headMoved: boolean }
  | { available: false; reason: string };

export interface FileRestoreDeps extends SharerDeps {
  listSnapshotIds?: (cwd: string, tmuxSession: string) => Promise<string[]>;
  isPrimaryCheckout?: (cwd: string) => Promise<boolean>;
  findSharers?: (cwd: string, excludeConversation: string) => Promise<CwdSharer[]>;
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const env = await gitEnvForFolder(cwd);
    const { stdout } = await execFileAsync('git', args, { cwd, ...(env ? { env } : {}), encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    return stdout.trim();
  } catch {
    return null;
  }
}

const IN_PROGRESS_OPERATIONS: ReadonlyArray<{ marker: string; operation: string }> = [
  { marker: 'MERGE_HEAD', operation: 'merge' },
  { marker: 'rebase-merge', operation: 'rebase' },
  { marker: 'rebase-apply', operation: 'rebase' },
  { marker: 'CHERRY_PICK_HEAD', operation: 'cherry-pick' },
  { marker: 'REVERT_HEAD', operation: 'revert' },
];

async function operationInProgress(cwd: string): Promise<string | null> {
  const gitDir = await git(cwd, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return null;
  for (const { marker, operation } of IN_PROGRESS_OPERATIONS) {
    if (await access(join(gitDir, marker)).then(() => true, () => false)) return operation;
  }
  return null;
}

/**
 * D-14: whether **Revert files too** is available for a user row whose snapshot window
 * is `(startMs, endMs]`. The checks run in order and the first failure is the reason.
 */
export async function fileRestoreVerdict(
  conv: Pick<LegacyConversation, 'name' | 'cwd' | 'tmuxSession'>,
  rowWindow: { startMs: number | null; endMs: number },
  deps: FileRestoreDeps = {},
): Promise<FileRestoreVerdict> {
  const listIds = deps.listSnapshotIds ?? ((cwd: string, session: string) =>
    Effect.runPromise(listCheckpoints(cwd, session)).catch(() => [] as string[]));
  const snapshotId = checkpointForUserRow(await listIds(conv.cwd, conv.tmuxSession), rowWindow.startMs, rowWindow.endMs);
  if (!snapshotId) return { available: false, reason: REWIND_REASONS.noSnapshot };
  if ((await git(conv.cwd, ['rev-parse', '--show-toplevel'])) === null) return { available: false, reason: REWIND_REASONS.notGit };
  const isPrimary = deps.isPrimaryCheckout ?? (async (cwd: string) => (await findPrimaryCheckout(cwd).catch(() => null)) !== null);
  if (await isPrimary(conv.cwd)) return { available: false, reason: REWIND_REASONS.primary };
  const sharers = await (deps.findSharers ?? ((cwd: string, exclude: string) => findCwdSharers(cwd, exclude, deps)))(conv.cwd, conv.name);
  if (sharers.length > 0) return { available: false, reason: `${sharers[0]!.label} also works in this directory.` };
  const operation = await operationInProgress(conv.cwd);
  if (operation) return { available: false, reason: `A git ${operation} is in progress in this directory.` };
  const head12 = parseRewindSnapshotId(snapshotId)?.head12 ?? 'nohead';
  const head = (await git(conv.cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])) ?? '';
  const headMoved = head12 === 'nohead' ? head !== '' : !head.startsWith(head12);
  return { available: true, snapshotId, headMoved };
}

/** The snapshot window of the user row at `index` (D-13): from the previous user row's createdAt. */
export function userRowWindow(rows: readonly ChatMessage[], index: number): { startMs: number | null; endMs: number } {
  let startMs: number | null = null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (rows[i]!.role === 'user') {
      startMs = Date.parse(rows[i]!.createdAt);
      break;
    }
  }
  return { startMs: startMs !== null && Number.isFinite(startMs) ? startMs : null, endMs: Date.parse(rows[index]!.createdAt) };
}
