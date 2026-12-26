/**
 * PAN-5853: close-out archives the issue's Flywheel handoff successors.
 *
 * A successor is a conversation `pan handoff` created (parent set, handoff
 * document set, not a lane, not a Session Vault copy). `pan handoff --fresh`
 * writes neither, so a row with no parent that an agent started also qualifies,
 * and its recorded starter continues the ancestry (PAN-6840). Close-out archives
 * one only when its ancestry reaches a Flywheel conversation and its transcript
 * affirmatively shows the last turn ended; the runtime mirror can only keep a
 * row. Session liveness is never read: a failed probe looks like "not running".
 * Only Claude Code transcripts prove a turn ended (an end_turn tail with no
 * pending tool): the Codex and Kimi parsers mark completion on any trailing
 * agent message, so successors on other harnesses are kept.
 * An ended turn is not a finished conversation: one that waits for a background
 * command, has unsaved work or an open pull request, or works on another open
 * issue is kept (PAN-7259, conversation-open-work.ts). The conversation that
 * started an archived one gets one line saying so.
 * Operator-rooted successors, the Flywheel itself and the conversation running
 * close-out are kept. Every outcome is a `stepOk` or `stepSkipped`, so this
 * never fails close-out.
 */
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';

import { Effect } from 'effect';

import { getAgentRuntimeState, type AgentRuntimeState } from '../agents/runtime-state.js';
import { scanPendingInputs } from '../agent-enrichment.js';
import { currentTmuxSession } from '../conversations/current.js';
import { FLYWHEEL_CONVERSATION_SESSION, isFlywheelConversationName } from '../flywheel/constants.js';
import { archiveConversationByName, type ConversationArchiveResult } from '../overdeck/conversation-archive.js';
import { invalidateConversationFavoritesCache, invalidateConversationListEnrichmentCache } from '../overdeck/conversation-list.js';
import { resolveSessionFile } from '../overdeck/conversation-reads.js';
import { stopConversationRuntime } from '../overdeck/conversation-runtime.js';
import { getConversationById, getConversationByName, type LegacyConversation } from '../overdeck/conversations.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { cleanupConversationAttachments } from '../../dashboard/server/services/conversation-attachments.js';
import { summarizeConversationActivity } from '../../dashboard/server/services/conversation/activity-summary.js';
import { conversationOpenWork } from './conversation-open-work.js';
import { stepOk, stepSkipped, type StepResult } from './types.js';

const LIST_STEP = 'close-out:handoff-successors';
const ARCHIVE_STEP = 'close-out:archive-handoff-successor';
const MAX_ANCESTRY_HOPS = 32;
const ISSUE_ID_IN_TITLE = /\b([A-Za-z]+-\d+)\b/;
/** Harnesses whose transcript turnEnded is affirmative evidence; a null harness reads as claude-code. */
const TURN_END_PROVABLE_HARNESSES: ReadonlySet<string> = new Set(['claude-code']);

export interface HandoffSuccessorDeps {
  /** Names of successor rows for the issue (D2 + D3 SQL prefilter), archived or not. */
  listCandidateNames?: (issueId: string) => string[];
  getByName?: (name: string) => LegacyConversation | null;
  getById?: (id: number) => LegacyConversation | null;
  /** The conversation that started an agent-started row; null when none is recorded or its row is gone. */
  getStarter?: (conv: LegacyConversation) => LegacyConversation | null;
  /** The runtime mirror's state; null when it does not answer. */
  runtimeState?: (tmuxSession: string) => Promise<AgentRuntimeState | null>;
  sessionFile?: (conv: LegacyConversation) => Promise<string | null>;
  /** The activity summary's `turnEnded`: affirmative turn-completion evidence. */
  transcriptTurnEnded?: (file: string, harness: string | null) => Promise<boolean>;
  /** A pending AskUserQuestion or plan approval in the transcript. */
  transcriptWaiting?: (file: string) => Promise<boolean>;
  /** What an ended turn leaves open (PAN-7259), or null. */
  openWork?: (conv: LegacyConversation, file: string, issueId: string) => Promise<string | null>;
  /** One line to the conversation that started an archived one; false when it was not delivered. */
  notifyStarter?: (starter: LegacyConversation, text: string, dedupKey: string) => Promise<boolean>;
  currentSession?: () => Promise<string | null>;
  archive?: (name: string) => Promise<ConversationArchiveResult>;
  invalidateList?: () => void;
}

export interface HandoffSuccessorResult {
  steps: StepResult[];
  /** Successors archived now or earlier: the input to worktree removal. */
  archived: LegacyConversation[];
}

/** The first issue-ID token in a title, uppercased (D3), or null. */
export function firstIssueIdInTitle(title: string | null | undefined): string | null {
  const match = title ? ISSUE_ID_IN_TITLE.exec(title) : null;
  return match?.[1] ? match[1].toUpperCase() : null;
}

/** Successor names for the issue: `issue_id` wins; the title decides only when `issue_id` is null. */
export function listHandoffSuccessorNames(issueId: string): string[] {
  const issue = issueId.toUpperCase();
  const rows = getOverdeckDatabase().prepare(`
    SELECT c.name AS name, c.issue_id AS issueId, c.title AS title FROM conversations c
    WHERE (
        ((c.parent_conversation_id IS NOT NULL OR c.original_parent_conversation_id IS NOT NULL)
          AND c.handoff_doc_path IS NOT NULL)
        OR (c.parent_conversation_id IS NULL AND c.original_parent_conversation_id IS NULL
          AND c.started_by = 'agent' AND c.started_by_conversation_id IS NOT NULL)
      )
      AND c.lane_role IS NULL
      AND c.origin <> 'vault'
      AND (UPPER(c.issue_id) = ? OR (c.issue_id IS NULL AND UPPER(c.title) LIKE ?))
    ORDER BY c.created_at ASC
  `).all(issue, `%${issue}%`) as Array<{ name: string; issueId: string | null; title: string | null }>;
  return rows
    .filter((row) => row.issueId !== null || firstIssueIdInTitle(row.title) === issue)
    .map((row) => row.name);
}

function defaultGetStarter(conv: LegacyConversation): LegacyConversation | null {
  const starter = getOverdeckDatabase().prepare(`
    SELECT s.rowid AS id FROM conversations c
    JOIN conversations s ON s.id = c.started_by_conversation_id
    WHERE c.rowid = ?
  `).get(conv.id) as { id: number } | undefined;
  return starter ? getConversationById(starter.id) : null;
}

async function defaultRuntimeState(tmuxSession: string): Promise<AgentRuntimeState | null> {
  // A CLI close-out with the dashboard down must not hang on the HTTP fallback.
  return Effect.runPromise(getAgentRuntimeState(tmuxSession).pipe(Effect.timeout('5 seconds'))).catch(() => null);
}

async function defaultTranscriptWaiting(file: string): Promise<boolean> {
  // scanPendingInputs answers "nothing pending" when it cannot read the file;
  // throw first so an unreadable transcript keeps the row as "activity unknown".
  await access(file, constants.R_OK);
  const scan = await scanPendingInputs(file);
  return scan.askUserQuestions.length > 0 || scan.exitPlanModePending;
}

async function defaultTranscriptTurnEnded(file: string, harness: string | null): Promise<boolean> {
  return (await summarizeConversationActivity(file, { harness })).turnEnded;
}

const defaultDeps: Required<HandoffSuccessorDeps> = {
  listCandidateNames: listHandoffSuccessorNames,
  getByName: getConversationByName,
  getById: getConversationById,
  getStarter: defaultGetStarter,
  runtimeState: defaultRuntimeState,
  sessionFile: (conv) => resolveSessionFile(conv),
  transcriptTurnEnded: defaultTranscriptTurnEnded,
  transcriptWaiting: defaultTranscriptWaiting,
  openWork: conversationOpenWork,
  notifyStarter: async (starter, text, dedupKey) => {
    const { messageAgent } = await import('../agents.js');
    const outcome = await messageAgent(starter.tmuxSession, text, 'close-out', { dedupKey });
    return outcome.delivered || outcome.queuedToMail;
  },
  currentSession: currentTmuxSession,
  archive: (name) => archiveConversationByName(name, {
    stopConversationRuntime,
    invalidateFavoritesCache: invalidateConversationFavoritesCache,
    cleanupConversationAttachments,
  }),
  invalidateList: invalidateConversationListEnrichmentCache,
};

/**
 * The name of the root of `conv`'s handoff chain, or null when the walk breaks.
 * A parent link wins over the starter, and the walk ends at a Flywheel row
 * without a parent, whoever started it.
 */
function rootName(conv: LegacyConversation, { getById, getStarter }: Pick<Required<HandoffSuccessorDeps>, 'getById' | 'getStarter'>): string | null {
  const visited = new Set<number>([conv.id]);
  let current = conv;
  for (let hop = 0; hop < MAX_ANCESTRY_HOPS; hop++) {
    const parentId = current.parentConversationId ?? current.originalParentConversationId ?? null;
    let next: LegacyConversation | null;
    if (parentId !== null) {
      next = getById(parentId);
      if (!next) return null;
    } else {
      if (current.originalParentConversationUuid) return null;
      next = current.startedBy === 'agent' && !isFlywheelConversationName(current.name) ? getStarter(current) : null;
      if (!next) return current.name;
    }
    if (visited.has(next.id)) return null;
    visited.add(next.id);
    current = next;
  }
  return null;
}

/** Why close-out never archives this conversation, whatever it does, or null. */
function exemptReason(conv: LegacyConversation, self: string | null, deps: Required<HandoffSuccessorDeps>): string | null {
  const root = rootName(conv, deps);
  if (root === null || !isFlywheelConversationName(root)) return `not a Flywheel handoff (root ${root ?? 'unknown'})`;
  if (isFlywheelConversationName(conv.name)) return 'the Flywheel itself';
  if (self !== null && conv.tmuxSession === self) return 'this is the conversation running close-out';
  return null;
}

/** The conversation that started `conv` or handed off to it, or null. */
function starterOf(conv: LegacyConversation, deps: Required<HandoffSuccessorDeps>): LegacyConversation | null {
  const parentId = conv.parentConversationId ?? conv.originalParentConversationId ?? null;
  const starter = parentId !== null ? deps.getById(parentId) : deps.getStarter(conv);
  // A retired Flywheel run reads no messages; the current one carries its work on.
  return starter && isFlywheelConversationName(starter.name) ? deps.getByName(FLYWHEEL_CONVERSATION_SESSION) ?? starter : starter;
}

/** Tell the conversation that started an archived one. Returns what to add to the step, never throws. */
async function tellStarter(conv: LegacyConversation, issue: string, self: string | null, deps: Required<HandoffSuccessorDeps>): Promise<string[]> {
  const starter = starterOf(conv, deps);
  // The conversation running close-out reads this step itself.
  if (!starter || starter.archivedAt || starter.status === 'ended' || starter.tmuxSession === self) return [];
  const text = `[Overdeck] The close-out of ${issue} archived the conversation ${conv.name} "${conv.title ?? ''}" that you started: its last turn had ended and nothing of it was open. \`pan conversations unarchive ${conv.name}\` brings it back.`;
  const told = await deps.notifyStarter(starter, text, `close-out-archived:${issue}:${conv.name}`).catch(() => false);
  return [told ? `Told ${starter.name}` : `Could not tell ${starter.name}`];
}

/** Why an unarchived Flywheel successor must be kept, or null when it is finished. */
async function keepReason(conv: LegacyConversation, issueId: string, deps: Required<HandoffSuccessorDeps>): Promise<string | null> {
  const harness = conv.harness ?? 'claude-code';
  if (!TURN_END_PROVABLE_HARNESSES.has(harness)) return `turn end not provable from ${harness} transcripts; archive it by hand`;
  const mirror = await deps.runtimeState(conv.tmuxSession).catch(() => null);
  if (mirror?.state === 'active') return 'mid-turn';
  if (mirror?.state === 'waiting-on-human') return 'waiting for an operator answer';
  try {
    const file = await deps.sessionFile(conv);
    if (!file) return 'activity unknown';
    if (await deps.transcriptWaiting(file)) return 'waiting for an operator answer';
    if (!(await deps.transcriptTurnEnded(file, conv.harness))) return 'turn not finished';
    return await deps.openWork(conv, file, issueId);
  } catch {
    return 'activity unknown';
  }
}

function archiveError(result: ConversationArchiveResult): string | null {
  const status = result.status ?? 200;
  const error = (result.body as { error?: unknown } | null)?.error;
  if (status === 200) return null;
  if (status === 400 && typeof error === 'string' && error.includes('already archived')) return null;
  return typeof error === 'string' ? error : `status ${status}`;
}

/** Archive the issue's finished Flywheel handoff successors (PAN-5853 FR-5..FR-7, PAN-7259). */
export async function archiveIssueHandoffSuccessors(issueId: string, overrides: HandoffSuccessorDeps = {}): Promise<HandoffSuccessorResult> {
  const deps: Required<HandoffSuccessorDeps> = { ...defaultDeps, ...overrides };
  const issue = issueId.toUpperCase();
  const names = deps.listCandidateNames(issue);
  if (names.length === 0) {
    return { steps: [stepSkipped(LIST_STEP, [`No Flywheel handoff successor conversations name ${issue}`])], archived: [] };
  }

  const steps: StepResult[] = [];
  const archived: LegacyConversation[] = [];
  const kept = (name: string, reason: string) => steps.push(stepSkipped(ARCHIVE_STEP, [`Kept ${name}: ${reason}`]));
  const self = await deps.currentSession().catch(() => null);
  let archivedNow = 0;

  for (const name of names) {
    const conv = deps.getByName(name);
    if (!conv) continue;
    const exempt = exemptReason(conv, self, deps);
    if (exempt !== null) {
      kept(conv.name, exempt);
      continue;
    }
    if (conv.archivedAt) {
      steps.push(stepSkipped(ARCHIVE_STEP, [`${conv.name} was already archived`]));
      archived.push(conv);
      continue;
    }
    const reason = await keepReason(conv, issue, deps);
    if (reason !== null) {
      kept(conv.name, reason);
      continue;
    }
    let failure: string | null;
    let byThisRun = false;
    try {
      const outcome = await deps.archive(conv.name);
      failure = archiveError(outcome);
      byThisRun = (outcome.status ?? 200) === 200;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== null) {
      kept(conv.name, `archive failed: ${failure}`);
      continue;
    }
    steps.push(stepOk(ARCHIVE_STEP, [`Archived ${conv.name} "${conv.title ?? ''}"`, ...(byThisRun ? await tellStarter(conv, issue, self, deps) : [])]));
    archived.push(conv);
    archivedNow += 1;
  }

  if (archivedNow > 0) deps.invalidateList();
  return { steps, archived };
}

/** The issue's handoff successors that are not finished, each with the reason: what `pan close` warns about. */
export async function unfinishedHandoffSuccessors(issueId: string, overrides: HandoffSuccessorDeps = {}): Promise<Array<{ name: string; reason: string }>> {
  const deps: Required<HandoffSuccessorDeps> = { ...defaultDeps, ...overrides };
  const issue = issueId.toUpperCase();
  const self = await deps.currentSession().catch(() => null);
  const unfinished: Array<{ name: string; reason: string }> = [];
  for (const name of deps.listCandidateNames(issue)) {
    const conv = deps.getByName(name);
    if (!conv || conv.archivedAt || exemptReason(conv, self, deps) !== null) continue;
    const reason = await keepReason(conv, issue, deps);
    if (reason !== null) unfinished.push({ name: conv.name, reason });
  }
  return unfinished;
}
