/**
 * Read operations for conversations. Registered rows resolve through
 * `resolveSessionFile`; the session id of an indexed transcript with no row (a
 * palette hit) falls back to `resolveUnregisteredSessionFile` and is served
 * read-only. Agent-backed issue sessions use
 * `/api/agents/:id/conversation`; `agent-*` names never trigger a transcript scan
 * here.
 */
import { resolveMuseSessionPath } from '../runtimes/storage/muse.js';
import { parseMuseConversationMessages } from '../../dashboard/server/services/muse-conversation-parser.js';
import { readPrimeAgentSessionFile } from '../runtimes/storage/prime-agent.js';
import { parsePrimeAgentConversationMessages } from '../../dashboard/server/services/prime-agent-conversation-parser.js';
import { existsSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';

import { Effect } from 'effect';

import { withConcurrencyLimit } from '../concurrency.js';
import { scanPendingInputs, type PendingAskUserQuestionSnapshot, type PendingInputKind } from '../agent-enrichment.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { loadConfigSync } from '../config-yaml.js';
import { isBackgroundFeatureEnabled } from '../background-ai/features.js';
import { resolveAgentPaneIo } from '../terminal-backends/agent-pane-io.js';
import { listSessionNames } from '../tmux.js';
import { paneShowsClaudeBootBlockingScreen } from '../cloister/modal-detector.js';
import { sessionFilePath } from '../runtimes/storage/claude-code.js';
import { resolveDiscoveredSessionFile } from '../conversations/discovered-session-file.js';
import {
  CONVERSATION_TITLE_MODEL,
  fallbackTranscriptTitle,
  serializeConversationTranscript,
  summarizeFirstMessageTitle,
  summarizeTranscriptAbout,
  summarizeTranscriptTitle,
} from '../conversations/transcript-summary.js';
import {
  getConversationByClaudeSessionId,
  getConversationById,
  getConversationByName,
  getConversationByTmuxSession,
  listConversations,
  updateConversationCost,
  updateConversationTitle,
  setConversationProjectKey,
  canReplaceTitle,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { isSupersededConversation } from './conversation-clear-chain.js';
import { heldKickoffFocus, listHeldKickoffNames } from './conversation-kickoff-store.js';
import { resolveEffectiveProjectKey } from '../conversations/effective-project.js';
import { listProjectsAsync } from '../projects.js';
import { getEventStore } from '../../dashboard/server/event-store.js';
import {
  computeContextUsage,
  contextUsageFromParseResult,
  parseFromLastCompactBoundary,
  type ParseResult,
} from '../../dashboard/server/services/conversation-service.js';
import { resolveConversationGitInfo } from '../../dashboard/server/services/git-info.js';
import { resolveConversationMessageLocator } from '../../dashboard/server/services/conversation-message-resolver.js';
import { resolveHarnessMessageLocator } from '../../dashboard/server/services/harness-message-locator.js';
import { parseOhmypiConversationMessages } from '../../dashboard/server/services/ohmypi-conversation-parser.js';
import { parseCodexConversationMessages } from '../../dashboard/server/services/codex-conversation-parser.js';
import { parseAcpConversationMessages } from '../../dashboard/server/services/acp-conversation-parser.js';
import { readClaudeTranscript, withOpenToolCalls, type ClaudeTranscriptRead } from '../../dashboard/server/services/conversation/claude-transcript-reader.js';
import { sharedTranscriptParser } from '../../dashboard/server/services/shared-transcript-parser.js';
import { isCompacting } from '../../dashboard/server/services/conversation-compaction.js';
import { listCodexSubagents, resolveCodexSubagentTranscript } from '../../dashboard/server/services/conversation/codex-subagents.js';
import { listSubagentMetas, subagentTranscriptPath } from '../../dashboard/server/services/conversation/subagents.js';
import { selectInitialWindow, selectNewest, transcriptIdOf, type ConversationMessagesReadOptions } from '../../dashboard/server/services/conversation/window.js';
import {
  resolveAcpTranscriptPath,
  resolveCodexRolloutPath,
  resolveKimiWirePath,
  resolvePiSessionPath,
} from '../agents/transcript-resolver.js';
import { parseKimiConversationMessages } from '../../dashboard/server/services/kimi-conversation-parser.js';
import { createProviderErrorReader } from './provider-error-readers.js';
import { resolveEffectivePullRequest, type ChatMessage, type HarnessTranscriptKind } from '@overdeck/contracts';
import { listConversationPullRequests } from './conversation-pull-requests.js';
import { conversationFirstMessageUnsent } from './conversation-first-message-delivery.js';
import { withMessageKinds } from './message-kinds.js';
import { conversationNewsAt, listReadMarks, unreadFields } from './conversation-read-state.js';
import { codexConversationPendingInput } from './conversation-delivery.js';
import { readConversationInputTarget } from './conversation-input-target.js';
import { resolveConversationClaudeSessionId } from './conversation-claude-session.js';
import { claudeConversationPaneChoice, type PendingPaneChoice } from './conversation-pane-choice.js';
import { readConversationPermission, type PendingPermission } from './conversation-permission.js';
import { findClaudeSessionFileById } from './claude-session-file-search.js';
import { indexedTranscript, resolveUnregisteredSessionFile } from './conversation-transcript-lookup.js';
import { isClaudeSessionId, transcriptKindOfPath } from '../conversation-search/transcript-paths.js';
import { isBrowsableVaultId, vaultBrowseFilePath } from '../vault/browse.js';
import { vaultIdFromBrowseName } from './conversation-vault-rows.js';
import { resolveToolBodyEntry, selectHistoryPageBefore } from '../../dashboard/server/services/conversation/codex-transcript-ranges.js';
import { removedHandoffError } from './removed-handoffs.js';
import { conversationWork, nameConversationWork } from '../conversation-work.js';
export { toolBodyQuery } from '../../dashboard/server/services/conversation/codex-transcript-ranges.js';

export interface ConversationReadResult {
  body: unknown;
  status?: number;
}

export interface ConversationReadDependencies {
  resolveSessionFile(conv: Conversation): Promise<string | null>;
  tmuxSessionExists(sessionName: string): Promise<boolean>;
  /** Live conversation session names; null when liveness is unknown (the terminal backend did not answer). */
  listSessionNames(): Promise<readonly string[] | null>;
  shouldReportUnresolvedLiveSession(conv: Pick<Conversation, 'status' | 'harness'> | null | undefined): boolean;
}

export type ConversationMessagesParseResult = ParseResult;

function result(body: unknown, status?: number): ConversationReadResult {
  return status === undefined ? { body } : { body, status };
}

interface HarnessSessionFileLookup {
  readonly resolve: (conv: Conversation) => Promise<string | null>;
  /** return = the harness owns the answer (even null); fallback = a miss falls through to the Claude path (stale harness recovery). */
  readonly onMiss: 'return' | 'fallback';
}
/** Where each transcript kind's session file lives; null = the Claude path below (PAN-4562). */
const HARNESS_SESSION_FILE: Record<HarnessTranscriptKind, HarnessSessionFileLookup | null> = {
  'claude-jsonl': null,
  'muse-jsonl': { resolve: (c) => resolveMuseSessionPath(c.tmuxSession), onMiss: 'return' },
  'prime-agent-jsonl': { resolve: (c) => readPrimeAgentSessionFile(c.tmuxSession), onMiss: 'return' },
  // Pi work/review agents write per-run JSONL in the agent-dir root (PAN-1908); the resolver checks both and skips sidecars.
  'ohmypi-jsonl': { resolve: (c) => resolvePiSessionPath(c.tmuxSession), onMiss: 'fallback' },
  // Codex conversations write rollout JSONL under per-agent CODEX_HOME/sessions/.
  'codex-rollout-jsonl': { resolve: (c) => resolveCodexRolloutPath(c.tmuxSession), onMiss: 'fallback' },
  // OpenCode/ACP conversations persist the normalized ACP transcript in the agent directory.
  'acp-jsonl': { resolve: (c) => resolveAcpTranscriptPath(c.tmuxSession), onMiss: 'fallback' },
  // Native Kimi writes wire.jsonl under ~/.kimi-code/sessions/; conversations have no AgentState row, so pass conv.cwd (PAN-1837).
  'kimi-wire-jsonl': { resolve: (c) => resolveKimiWirePath(c.tmuxSession, { workspaceOverride: c.cwd }), onMiss: 'fallback' },
};

export async function resolveSessionFile(conv: Conversation): Promise<string | null> {
  if (conv.origin === 'vault') {
    const vaultId = vaultIdFromBrowseName(conv.name);
    return vaultId && isBrowsableVaultId(vaultId) ? vaultBrowseFilePath(vaultId, conv.harness ?? 'claude-code') : null;
  }
  const lookup = HARNESS_SESSION_FILE[getHarnessBehavior(conv.harness).transcriptKind];
  if (lookup) {
    const path = await lookup.resolve(conv);
    if (path || lookup.onMiss === 'return') return path;
  }
  // claude-code: prefer the conversation's current locator, then the launcher's
  // pinned session id (PAN-2652; superseded /clear rows never read the shared pin).
  // Do not guess from JSONL mtime; compaction can make old files newer than the
  // terminal's current transcript.
  const sessionId = await resolveConversationClaudeSessionId(conv);
  if (sessionId) {
    const deterministic = sessionFilePath(conv.cwd, sessionId);
    if (existsSync(deterministic)) return deterministic;
    // conv.cwd may be stale (e.g. the repo dir was renamed after this conversation
    // ran), so the deterministic path points at a dir that no longer exists. Recover
    // the JSONL by its globally-unique session id across all project dirs. If still
    // not found (e.g. a live conversation before its first turn writes the file),
    // return the deterministic path so the live-session banner logic is preserved.
    const found = await findClaudeSessionFileById(sessionId);
    if (found) return found;
    const discovered = await resolveDiscoveredSessionFile(conv.claudeSessionId);
    return discovered ?? deterministic;
  }
  const discovered = await resolveDiscoveredSessionFile(conv.claudeSessionId);
  if (discovered) return discovered;
  // Neither the launcher nor the conversation record yields a session id. For a
  // live conversation this must never happen — scream so it gets attention
  // instead of silently rendering a wrong/empty transcript. The /messages route
  // turns this (for an active conversation) into a visible panel error.
  console.error(
    `[conversations] UNRESOLVED claude-code session for conversation '${conv.name}' ` +
      `(tmux=${conv.tmuxSession}, status=${conv.status}, cwd=${conv.cwd}): no --session-id ` +
      `pinned in launcher.sh and no recorded claudeSessionId. The transcript panel cannot be trusted.`,
  );
  return null;
}

/**
 * True when a conversation that demonstrably had activity (tokens recorded, or
 * a title derived from its messages) no longer has a transcript file on disk.
 * This is the operator-facing "history was lost" signal — e.g. the 2026-07-05
 * incident where a boot-time cleanup deleted conv-* dirs holding ohmypi/codex
 * transcripts. Live sessions are excluded: a claude-code session writes its
 * JSONL only on the first message, so a missing file is normal while alive. A
 * conversation that waits for its first start never had one (PAN-8169).
 */
export function conversationTranscriptMissing(
  conv: Conversation,
  sessionAlive: boolean,
  sessionFile: string | null,
): boolean {
  if (sessionAlive || conv.awaitingStart) return false;
  const hadActivity =
    (conv.totalTokens ?? 0) > 0 || conv.titleSource === 'ai' || conv.titleSource === 'auto';
  if (!hadActivity) return false;
  return !sessionFile || !existsSync(sessionFile);
}

/** Herdr `pane.read` lines for the visible screen; tmux keeps `-S -0` (visible only, no scrollback). */
const HERDR_VISIBLE_SCREEN_LINES = 60;

/** PAN-5169: the visible screen on the host's backend; on Herdr never tmux (throws when Herdr holds no pane). */
const captureVisiblePane = async (sessionName: string): Promise<string> => {
  const io = await resolveAgentPaneIo(sessionName, undefined, { legacyTmuxFallback: false });
  return io.read(io.backend === 'tmux' ? 0 : HERDR_VISIBLE_SCREEN_LINES);
};

/**
 * An alive claude-code session with no transcript file yet may be parked on a
 * boot-blocking TUI screen (first-run onboarding, trust dialog) that only the
 * terminal can answer — the chat view has nothing to render and its composer
 * cannot drive the screen. When this returns true the conversation view
 * auto-switches to terminal mode. Captures only the visible screen, and only
 * in the no-transcript state, so steady-state conversations never pay the
 * capture.
 */
export async function conversationNeedsTerminal(
  conv: Conversation,
  sessionAlive: boolean,
  sessionFile: string | null,
  capture: (sessionName: string) => Promise<string> = captureVisiblePane,
): Promise<boolean> {
  if (!sessionAlive) return false;
  if ((conv.harness ?? 'claude-code') !== 'claude-code') return false;
  if (sessionFile && existsSync(sessionFile)) return false;
  const pane = await capture(conv.tmuxSession).catch(() => '');
  return paneShowsClaudeBootBlockingScreen(pane);
}

// ─── Messages cache ───────────────────────────────────────────────────────────

const MESSAGES_CACHE_MAX = 100;
const messagesCache = new Map<
  string,
  {
    mtimeMs: number;
    size: number;
    result: ConversationMessagesParseResult;
    byteOffset: number;
    claudeRead?: ClaudeTranscriptRead;
  }
>();

function isCodexSessionFile(sessionFile: string): boolean {
  return sessionFile.includes('/codex-home/sessions/') || /\/rollout-[^/]+\.jsonl$/.test(sessionFile);
}

function transcriptKindOf(sessionFile: string): HarnessTranscriptKind {
  return isCodexSessionFile(sessionFile) ? 'codex-rollout-jsonl' : transcriptKindOfPath(sessionFile);
}

/** True for a transcript in Claude Code's format: every other harness has its own path. */
export function isClaudeSessionFile(sessionFile: string): boolean {
  return transcriptKindOf(sessionFile) === 'claude-jsonl';
}

/** The whole-file parsers. Claude transcripts are read in parts, below. */
const TRANSCRIPT_PARSER: Record<Exclude<HarnessTranscriptKind, 'claude-jsonl'>, (sessionFile: string) => Promise<ConversationMessagesParseResult>> = {
  'codex-rollout-jsonl': parseCodexConversationMessages,
  'acp-jsonl': parseAcpConversationMessages,
  'prime-agent-jsonl': parsePrimeAgentConversationMessages,
  'ohmypi-jsonl': parseOhmypiConversationMessages,
  'muse-jsonl': parseMuseConversationMessages,
  'kimi-wire-jsonl': parseKimiConversationMessages,
};

const claudeReads = new Map<string, Promise<ClaudeTranscriptRead>>();

/** Requests that reach the same state of a transcript together share one read of it. */
function shareClaudeRead(
  sessionFile: string,
  { ino, size, mtimeMs }: { ino: number; size: number; mtimeMs: number },
  previous: ClaudeTranscriptRead | undefined,
): Promise<ClaudeTranscriptRead> {
  const key = `${sessionFile}:${ino}:${size}:${mtimeMs}`;
  const running = claudeReads.get(key);
  if (running) return running;
  const read = readClaudeTranscript(sessionFile, previous).finally(() => claudeReads.delete(key));
  claudeReads.set(key, read);
  return read;
}

export async function getCachedMessages(
  sessionFile: string,
  isSpecialist: boolean,
): Promise<ConversationMessagesParseResult> {
  const fileStats = await stat(sessionFile);
  const cacheKey = `${sessionFile}:${isSpecialist}`;
  const cached = messagesCache.get(cacheKey);
  if (cached && cached.mtimeMs === fileStats.mtimeMs && cached.size === fileStats.size && cached.byteOffset >= fileStats.size) {
    return cached.result;
  }

  let parsed: ConversationMessagesParseResult;
  let claudeRead: ClaudeTranscriptRead | undefined;

  const kind = transcriptKindOf(sessionFile);
  if (kind !== 'claude-jsonl') {
    parsed = await TRANSCRIPT_PARSER[kind](sessionFile);
  } else if (isSpecialist) {
    parsed = await parseFromLastCompactBoundary(sessionFile);
  } else {
    // PAN-7155: the end of a large transcript first, then only the bytes appended since.
    claudeRead = await shareClaudeRead(sessionFile, fileStats, cached?.claudeRead);
    parsed = withOpenToolCalls(claudeRead.result);
  }

  nameConversationWork(parsed, sessionFile);
  nameConversationWork(parsed.messages, sessionFile);
  messagesCache.set(cacheKey, { mtimeMs: fileStats.mtimeMs, size: fileStats.size, result: parsed, byteOffset: parsed.byteOffset, claudeRead });
  if (messagesCache.size > MESSAGES_CACHE_MAX) {
    const firstKey = messagesCache.keys().next().value;
    if (firstKey !== undefined) messagesCache.delete(firstKey);
  }
  return parsed;
}

/** The cached parse of `sessionFile`, or null; never parses (PAN-5288 D-5: name others only from warm parses). */
export function peekCachedMessages(sessionFile: string): ConversationMessagesParseResult | null {
  return messagesCache.get(`${sessionFile}:false`)?.result ?? null;
}

// ─── Pending input helpers ───────────────────────────────────────────────────

export function askUserQuestionSnapshotFromScan(
  scan: Awaited<ReturnType<typeof scanPendingInputs>>,
): PendingAskUserQuestionSnapshot | undefined {
  if (scan.askUserQuestions.length === 0) return undefined;
  const first = scan.askUserQuestions[0];
  return {
    toolUseId: first.toolId,
    askedAt: first.timestamp,
    questions: first.questions.map(q => ({
      question: q.question,
      header: q.header,
      multiSelect: q.multiSelect,
      options: q.options.map(o => ({ label: o.label, description: o.description })),
    })),
  };
}

export async function getConversationsPendingInputFeed(
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile' | 'listSessionNames'>,
): Promise<ConversationReadResult> {
  try {
    const liveNames = await deps.listSessionNames();
    // PAN-5048: unknown liveness is not "nothing is live"; an empty list would drop every pending question.
    if (liveNames === null) return result({ error: 'Conversation liveness is unknown', code: 'liveness-unknown' }, 503);
    const conversations = listConversations({ limit: 1000 });
    const liveSessionNames = new Set(liveNames);
    const alive = conversations.filter(
      (conv) => !conv.forkStatus && !isSupersededConversation(conv) && liveSessionNames.has(conv.tmuxSession),
    );
    const rows = await withConcurrencyLimit(
      alive.map((conv) => async () => {
        const convSf = await deps.resolveSessionFile(conv);
        let pending: PendingAskUserQuestionSnapshot | undefined;
        // PAN-1520 (FR-2) — pending ExitPlanMode plan payload, so the plan
        // approval modal covers conversation sessions too.
        let pendingPlan: { toolUseId: string; askedAt: string; plan: string } | undefined;
        let lastActivityAt: string | null = null;
        if (convSf) {
          try {
            lastActivityAt = new Date((await stat(convSf)).mtimeMs).toISOString();
          } catch {
            // non-fatal — askedAt falls back to now for the codex path
          }
          try {
            const scan = await scanPendingInputs(convSf);
            pending = askUserQuestionSnapshotFromScan(scan);
            pendingPlan = scan.pendingProposedPlan;
          } catch {
            // JSONL scan failure — non-fatal
          }
        }
        if (!pending) {
          const codex = await codexConversationPendingInput(
            conv,
            true,
            lastActivityAt ?? new Date().toISOString(),
          );
          if (codex.approval) pending = codex.approval;
        }
        // PAN-3113 — blocking numbered-choice menus (the Claude Code
        // session-resume gate et al.) never reach the JSONL transcript, so
        // the scan above cannot see them; they exist only in the pane.
        // PAN-4278 — a terminal permission prompt (main thread or subagent)
        // is pane-only too. One pane read serves both checks on tmux; when a
        // permission is pending the pane-choice check is skipped so one
        // decision surface shows at a time.
        const permission = await readConversationPermission(conv, { legacyTmuxFallback: false }); // PAN-5169
        const pendingPermission = permission.pendingPermission;
        // PAN-5681: the same screen serves Herdr and tmux, so a menu is seen on either.
        const paneChoice: PendingPaneChoice | null = !pending && !pendingPlan && !pendingPermission
          ? claudeConversationPaneChoice(conv, permission.paneText)
          : null;
        if (!pending && !pendingPlan && !paneChoice && !pendingPermission) return null;
        return {
          name: conv.name,
          title: conv.title ?? null,
          issueId: conv.issueId ?? null,
          // PAN-3766 — the answer path depends on the harness: pi ask modals
          // must be driven by keystrokes, not sent a message.
          harness: conv.harness ?? 'claude-code',
          ...(pending ? { pendingAskUserQuestion: pending } : {}),
          ...(pendingPlan ? { pendingProposedPlan: pendingPlan } : {}),
          ...(paneChoice ? { pendingPaneChoice: paneChoice } : {}),
          ...(pendingPermission ? { pendingPermission } : {}),
        };
      }),
      8,
    );
    // PAN-4596 — a held handoff's unsent kickoff waits on the operator whether
    // or not its session is alive. Merged in; pendingInputKinds stays unset so
    // the frontend derives every kind from the payload fields.
    type FeedRow = NonNullable<(typeof rows)[number]> & { heldKickoff?: { since: string; focus?: string } };
    const out: FeedRow[] = rows.filter((row) => row !== null);
    const held = listHeldKickoffNames();
    if (held.size > 0) {
      const byName = new Map(out.map((row) => [row.name, row]));
      for (const conv of conversations) {
        if (!held.has(conv.name) || isSupersededConversation(conv)) continue;
        const focus = heldKickoffFocus(conv.forkRequest);
        const heldKickoff = { since: conv.createdAt, ...(focus ? { focus } : {}) };
        const existing = byName.get(conv.name);
        if (existing) existing.heldKickoff = heldKickoff;
        else out.push({ name: conv.name, title: conv.title ?? null, issueId: conv.issueId ?? null, harness: conv.harness ?? 'claude-code', heldKickoff });
      }
    }
    return result(out);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] pending-input feed failed:', msg);
    return result({ error: 'Internal server error' }, 500);
  }
}

// ─── Single conversation reads ────────────────────────────────────────────────

export async function getConversationRead(
  rawId: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile' | 'tmuxSessionExists'>,
): Promise<ConversationReadResult> {
  try {
    const conv = resolveConversationKey(rawId);
    if (!conv) {
      const failed = removedHandoffError(rawId); // PAN-7121
      return failed ? result({ error: failed, code: 'handoff-failed' }, 410) : result({ error: 'Conversation not found' }, 404);
    }

    // PAN-5805: each awaited read costs at least one event-loop turn, and on a
    // busy dashboard a turn took 40-80 ms. The reads below do not depend on
    // each other, so run them together: the route costs the slowest read, not
    // the sum (the Flywheel page waited 3-6 s on this route).
    const [sessionAlive, convSf] = await Promise.all([
      conv.status === 'active' && !conv.forkStatus ? deps.tmuxSessionExists(conv.tmuxSession) : Promise.resolve(false),
      deps.resolveSessionFile(conv),
    ]);
    const transcript = convSf && existsSync(convSf) ? convSf : null;
    const readMark = listReadMarks([conv.name]).get(conv.name); // PAN-7135
    const [contextUsage, gitInfo, scan, permission, inputTarget, needsTerminal, firstMessageUnsent, newsAtMs] = await Promise.all([
      transcript ? computeContextUsage(transcript, conv.model).catch(() => null) : Promise.resolve(null),
      resolveConversationGitInfo(conv.cwd),
      sessionAlive && transcript ? scanPendingInputs(transcript).catch(() => null) : Promise.resolve(null),
      // PAN-4278 — a terminal permission prompt on the pane (or a hook entry
      // for one) blocks the conversation whatever else is pending.
      sessionAlive ? readConversationPermission(conv, { legacyTmuxFallback: false }) : Promise.resolve(null), // PAN-5169
      readConversationInputTarget(conv, sessionAlive, convSf), // PAN-4268
      conversationNeedsTerminal(conv, sessionAlive, convSf),
      conversationFirstMessageUnsent(conv, sessionAlive, convSf), // PAN-7006
      readMark ? conversationNewsAt(conv, readMark, deps.resolveSessionFile) : Promise.resolve(null),
    ]);
    let pendingInputCount = 0;
    let pendingInputKinds: PendingInputKind[] = [];
    let pendingAskUserQuestion: PendingAskUserQuestionSnapshot | undefined;
    if (scan) {
      const kinds: PendingInputKind[] = [];
      if (scan.askUserQuestions.length > 0) {
        kinds.push('askUserQuestion');
        pendingAskUserQuestion = askUserQuestionSnapshotFromScan(scan);
      }
      if (scan.exitPlanModePending) kinds.push('exitPlanMode');
      pendingInputKinds = kinds;
      pendingInputCount = kinds.length;
    }
    if (pendingInputCount === 0) {
      const codex = await codexConversationPendingInput(conv, sessionAlive, new Date().toISOString());
      if (codex.kinds.length > 0) {
        pendingInputKinds = codex.kinds;
        pendingInputCount = codex.kinds.length;
        if (codex.approval) pendingAskUserQuestion = codex.approval;
      }
    }
    const pendingPermission: PendingPermission | null = permission?.pendingPermission ?? null;
    const paneText: string | null = permission?.paneText ?? null;
    if (pendingPermission) {
      pendingInputKinds = [...pendingInputKinds, 'permissionRequest'];
      pendingInputCount = pendingInputKinds.length;
    }
    // PAN-3113 — pane choice menus are pane-only; check them when nothing
    // else is pending so one decision surface shows at a time.
    // PAN-5681: one screen read serves the permission and pane-choice checks.
    let pendingPaneChoice: PendingPaneChoice | null = null;
    if (sessionAlive && pendingInputCount === 0) {
      pendingPaneChoice = claudeConversationPaneChoice(conv, paneText);
      if (pendingPaneChoice) {
        pendingInputKinds = [...pendingInputKinds, pendingPaneChoice.usageLimit ? 'usageLimit' : 'paneChoice'];
        pendingInputCount = pendingInputKinds.length;
      }
    }
    // PAN-8319: also for a session that has ended, because its page shows what the last turn came to.
    const providerError = transcript && pendingInputCount === 0 ? await createProviderErrorReader()(conv.harness, transcript) : null;
    const pullRequests = listConversationPullRequests(conv.name); // PAN-3822
    return result({
      ...conv,
      sessionAlive,
      ...(inputTarget ? { inputTarget } : {}),
      contextUsage,
      branch: gitInfo.branch,
      isWorktree: gitInfo.isWorktree,
      pullRequest: resolveEffectivePullRequest(pullRequests),
      pullRequests,
      pendingInputCount,
      pendingInputKinds,
      pendingAskUserQuestion,
      ...(pendingPaneChoice ? { pendingPaneChoice } : {}),
      ...(pendingPermission ? { pendingPermission, approvalWaitingSince: pendingPermission.since } : {}),
      transcriptMissing: conversationTranscriptMissing(conv, sessionAlive, convSf),
      needsTerminal,
      firstMessageUnsent,
      providerError,
      ...unreadFields(conv, readMark, newsAtMs),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] get conversation failed:', msg);
    return result({ error: 'Internal server error' }, 500);
  }
}

export type { ConversationMessagesReadOptions } from '../../dashboard/server/services/conversation/window.js';

type ConversationTranscriptTarget =
  | { kind: 'found'; conv: Conversation | null; parentSessionFile: string; sessionFile: string }
  | { kind: 'unresolved'; conv: Conversation }
  | { kind: 'failed'; result: ConversationReadResult };

/** Resolves a conversation's transcript, or one subagent's, the same way for every transcript read. */
export async function resolveConversationTranscript(
  name: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
  agentId: string | undefined,
): Promise<ConversationTranscriptTarget> {
  const conv = getConversationByName(name) ?? (/^\d+$/.test(name) ? getConversationById(Number(name)) : null);
  const parentSessionFile = conv
    ? await deps.resolveSessionFile(conv)
    : await resolveUnregisteredSessionFile(name);
  if (!parentSessionFile) {
    return conv
      ? { kind: 'unresolved', conv }
      : { kind: 'failed', result: result({ error: 'Conversation not found', lookedUp: name }, 404) };
  }
  if (agentId === undefined) return { kind: 'found', conv, parentSessionFile, sessionFile: parentSessionFile };
  const sessionFile = isCodexSessionFile(parentSessionFile)
    ? await resolveCodexSubagentTranscript(parentSessionFile, agentId)
    : subagentTranscriptPath(parentSessionFile, agentId);
  if (!sessionFile) return { kind: 'failed', result: result({ error: 'Invalid subagent id' }, 400) };
  return { kind: 'found', conv, parentSessionFile, sessionFile };
}

async function firstWindow(sessionFile: string, parsed: ConversationMessagesParseResult) {
  const transcript = transcriptIdOf(await stat(sessionFile));
  return conversationWork('selectInitialWindow', sessionFile, () => selectInitialWindow(parsed, transcript));
}

const wholeClaudeTranscript = sharedTranscriptParser('claude-initial');

/** `?window=all` exports every row. A bounded Claude conversation is read whole for it, in the parse worker. */
async function allRows(sessionFile: string, parsed: ConversationMessagesParseResult) {
  const { messages, workLog } = parsed.historyFormat === 'claude'
    ? withOpenToolCalls(await wholeClaudeTranscript(sessionFile))
    : parsed;
  return { messages, workLog };
}

export async function getConversationMessagesRead(
  name: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile' | 'shouldReportUnresolvedLiveSession'>,
  agentId?: string,
  options: ConversationMessagesReadOptions = { mode: 'window' },
): Promise<ConversationReadResult> {
  try {
    const target = await resolveConversationTranscript(name, deps, agentId);
    if (target.kind === 'failed') return target.result;
    if (target.kind === 'unresolved') {
      if (deps.shouldReportUnresolvedLiveSession(target.conv)) {
        return result({
          messages: [],
          workLog: [],
          streaming: false,
          error:
            `Could not resolve the live session for this conversation — its launcher pins ` +
            `no --session-id and no session is recorded. The transcript cannot be shown ` +
            `reliably; this needs attention.`,
        });
      }
      return result({ messages: [], workLog: [], streaming: false });
    }
    const { conv, parentSessionFile, sessionFile } = target;
    const browseCopy = conv?.origin === 'vault';
    // PAN-7204: a subagent's rows are not the operator's conversation, so they get no kind.
    const withKinds = <T extends { messages: readonly ChatMessage[] }>(rows: T): T =>
      agentId === undefined ? { ...rows, messages: withMessageKinds(conv?.tmuxSession ?? name, rows.messages) } : rows;

    try {
      // PAN-6128: list Claude subagents while the transcript is read. A page read lists none, and Codex needs the parsed work log.
      const [parsed, claudeSubagents] = await Promise.all([
        getCachedMessages(sessionFile, false),
        agentId === undefined && options.mode !== 'page' && !isCodexSessionFile(parentSessionFile)
          ? listSubagentMetas(parentSessionFile)
          : undefined,
      ]);
      if (options.mode === 'page') {
        const transcript = transcriptIdOf(await stat(sessionFile));
        return result(withKinds(await selectHistoryPageBefore(parsed, sessionFile, options.before, options.limit, transcript, { pageMaxBytes: options.maxBytes })));
      }
      // PAN-7155: a read that began inside the file has partial totals, so they never replace the stored ones.
      const partialTotals = (parsed.parsedFromOffset ?? 0) > 0;
      if (agentId === undefined && conv && !browseCopy && !partialTotals && (parsed.totalCost > 0 || parsed.totalTokens > 0)) {
        updateConversationCost(conv.name, parsed.totalCost, parsed.totalTokens);
      }

      const contextUsage = conv ? contextUsageFromParseResult(parsed, conv.model) : null;
      const subagents = agentId === undefined
        ? claudeSubagents?.map((meta) => ({ ...meta, status: 'done' as const }))
          ?? await listCodexSubagents(parentSessionFile, parsed.workLog)
        : undefined;

      const rows = options.mode === 'all'
        ? await allRows(sessionFile, parsed)
        : options.mode === 'latest'
          ? selectNewest(parsed, options.limit, transcriptIdOf(await stat(sessionFile)))
          : await firstWindow(sessionFile, parsed);

      return result({
        ...withKinds(rows),
        streaming: parsed.streaming,
        totalCost: browseCopy ? 0 : partialTotals ? (agentId === undefined && conv?.totalCost) || 0 : parsed.totalCost,
        totalTokens: browseCopy ? 0 : partialTotals ? (agentId === undefined && conv?.totalTokens) || 0 : parsed.totalTokens,
        proposedPlan: parsed.proposedPlan,
        compactBoundaries: (parsed.compactBoundaries?.length ?? 0) > 0 ? parsed.compactBoundaries : undefined,
        compacting: isCompacting(sessionFile) || undefined,
        contextUsage,
        subagents,
      });
    } catch (parseErr: unknown) {
      const code = (parseErr as { code?: string })?.code;
      if (code === 'ENOENT') return result({ messages: [], workLog: [], streaming: false });
      throw parseErr;
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] load messages failed:', msg);
    return result({ error: 'Internal server error' }, 500);
  }
}

/**
 * PAN-4558: the full, unprojected work entry behind a tool row whose body the
 * wire projection omitted. Reads the same parse cache as the messages route.
 */
export async function getConversationToolBodyRead(
  name: string,
  toolUseId: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
  agentId?: string, seq?: number,
): Promise<ConversationReadResult> {
  const notFound = result({ error: 'Tool entry not found' }, 404);
  try {
    const target = await resolveConversationTranscript(name, deps, agentId);
    if (target.kind === 'failed') return target.result;
    if (target.kind === 'unresolved') return notFound;
    let parsed: ConversationMessagesParseResult;
    try {
      parsed = await getCachedMessages(target.sessionFile, false);
    } catch (parseErr: unknown) {
      if ((parseErr as { code?: string })?.code === 'ENOENT') return notFound;
      throw parseErr;
    }
    const entry = await resolveToolBodyEntry(target.sessionFile, parsed, toolUseId, seq);
    return entry ? result({ entry }) : notFound;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] load tool body failed:', msg);
    return result({ error: 'Internal server error' }, 500);
  }
}

/**
 * The message of a search hit. `sessionId` is the hit's own session: a conversation can have several
 * transcripts, and the hit may lie in one it no longer shows (PAN-2649). Without it, or for a Claude
 * transcript, `byteOffset` is read in the shown transcript.
 */
export async function getConversationMessageLocator(
  name: string,
  byteOffset: number,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
  agentId?: string,
  sessionId?: string,
): Promise<ConversationReadResult> {
  try {
    const conv = getConversationByName(name) ?? getConversationByClaudeSessionId(name);
    const sessionFile = conv
      ? await deps.resolveSessionFile(conv)
      : await resolveUnregisteredSessionFile(name);
    if (!conv && !sessionFile) return result({ error: 'Conversation not found', lookedUp: name }, 404);
    if (!sessionFile) return result({ error: 'Conversation transcript not found', lookedUp: name }, 404);

    // A subagent palette hit's byte offset points into the subagent transcript,
    // not the parent's (PAN-3982). Codex parents are never indexed, so only the
    // Claude `<session>/subagents/agent-<id>.jsonl` layout applies here.
    let targetFile = sessionFile;
    if (agentId !== undefined) {
      const subagentFile = subagentTranscriptPath(sessionFile, agentId);
      if (!subagentFile) return result({ error: 'Invalid subagent id' }, 400);
      targetFile = subagentFile;
    }

    const claudeHit = agentId !== undefined || !sessionId || (isClaudeSessionId(sessionId) && isClaudeSessionFile(targetFile));
    if (!claudeHit) {
      const hitFile = await indexedTranscript(sessionId);
      return result(hitFile ? await locateHarnessMessage(hitFile, targetFile, byteOffset) : { messageId: null, reason: 'not-shown' });
    }

    const locator = await resolveConversationMessageLocator(targetFile, byteOffset);
    if (!locator) return result({ error: 'Message not found for byteOffset' }, 404);
    return result(locator);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] resolve message locator failed:', msg);
    return result({ error: 'Internal server error' }, 500);
  }
}

async function locateHarnessMessage(hitFile: string, shownFile: string, byteOffset: number) {
  // Codex folders can be links, so one transcript has several paths.
  const [hit, shown] = await Promise.all([hitFile, shownFile].map((path) => realpath(path).catch(() => path)));
  if (hit !== shown) return { messageId: null, reason: 'other-transcript' as const };
  const kind = transcriptKindOf(hitFile);
  const locator = kind === 'claude-jsonl' ? null : await resolveHarnessMessageLocator({
    kind, filePath: hitFile, byteOffset, readShownMessages: async () => (await getCachedMessages(shownFile, false)).messages,
  });
  return locator ?? { messageId: null, reason: 'not-shown' as const };
}

// ─── Title generation / retitle / about summary ──────────────────────────────

export function configuredTitleModel(): string {
  try {
    return loadConfigSync().config.conversations.titleModel || CONVERSATION_TITLE_MODEL;
  } catch {
    return CONVERSATION_TITLE_MODEL;
  }
}

export async function generateAiTitle(
  conversationName: string,
  firstMessage: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
): Promise<void> {
  if (!isBackgroundFeatureEnabled('conversationTitles')) return;

  const conv = getConversationByName(conversationName);
  if (!conv || !canReplaceTitle(conv)) return;

  console.log(`[claude-invoke] purpose=conversation-title | model=${CONVERSATION_TITLE_MODEL} | source=conversation-reads.ts:generateAiTitle | conversation=${conversationName} | promptChars=${firstMessage.length}`);

  const sanitized = await summarizeFirstMessageTitle(firstMessage, configuredTitleModel());
  if (!sanitized) {
    console.warn(`[generateAiTitle] Model returned empty title for "${conversationName}"`);
    return;
  }

  const freshConv = getConversationByName(conversationName);
  if (!freshConv || !canReplaceTitle(freshConv)) {
    console.log(`[generateAiTitle] Conversation "${conversationName}" was renamed while generating title; skipping update`);
    return;
  }

  updateConversationTitle(conversationName, sanitized, 'ai');
  console.log(`[claude-invoke] SUCCESS purpose=conversation-title | model=${CONVERSATION_TITLE_MODEL} | conversation=${conversationName} | outputChars=${sanitized.length}`);
}

const MAX_TITLE_LENGTH = 200;

/** A conversation by numeric id, stored name, or `conv-` session name (PAN-5516: the resume route uses it too). */
export function resolveConversationKey(key: string): Conversation | null {
  const numericId = Number(key);
  if (!Number.isNaN(numericId) && /^\d+$/.test(key)) {
    return getConversationById(numericId);
  }
  return getConversationByName(key) ?? getConversationByTmuxSession(key);
}

export function patchConversationTitle(
  key: string,
  body: Record<string, unknown>,
): { status: number; body: { success: true } | { error: string } } {
  const conv = resolveConversationKey(key);
  if (!conv) return { status: 404, body: { error: 'Conversation not found' } };

  if (typeof body.title === 'string' && body.title.trim()) {
    const trimmed = body.title.trim();
    if (trimmed.length > MAX_TITLE_LENGTH) {
      return { status: 400, body: { error: `Title exceeds maximum length of ${MAX_TITLE_LENGTH} characters` } };
    }
    updateConversationTitle(conv.name, trimmed, 'manual');
  }

  return { status: 200, body: { success: true } };
}

async function pathExistsAsync(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reassign a conversation's project — sets only the project_key override.
 * The cwd, the tmux session and the backing session file stay where they are, so
 * the sacred JSONL is not relocated (PAN-1577). Changing the folder at the next
 * start is not built yet.
 */
export async function handleConversationMove(
  name: string,
  body: Record<string, unknown>,
  deps: { invalidateListEnrichmentCache?: () => void } = {},
): Promise<{ status: number; body: Conversation | { error: string } }> {
  const conv = getConversationByName(name);
  if (!conv) return { status: 404, body: { error: 'Conversation not found' } };

  const projectKey = typeof body.projectKey === 'string' ? body.projectKey.trim() : '';
  const projects = await listProjectsAsync();
  const targetConfig = projectKey ? projects.find((p) => p.key === projectKey)?.config : null;
  if (!projectKey || !targetConfig || !(await pathExistsAsync(targetConfig.path))) {
    return { status: 400, body: { error: `Unknown project: ${projectKey}` } };
  }

  const effectiveKey = resolveEffectiveProjectKey(conv, projects);
  if (effectiveKey === projectKey) {
    return { status: 200, body: conv };
  }

  setConversationProjectKey(name, projectKey);
  deps.invalidateListEnrichmentCache?.();
  getEventStore().emitOnly({
    type: 'conversation.moved',
    timestamp: new Date().toISOString(),
    payload: { conversationName: name, projectKey },
  });
  return { status: 200, body: getConversationByName(name) ?? conv };
}

const retitleInFlight = new Set<string>();
const EXPLICIT_RETITLE_TIMEOUT_MS = 90_000;

function isClaudeInvocationTimeout(error: unknown): boolean {
  return error instanceof Error && /claude invocation timed out after \d+ms/.test(error.message);
}

interface ConversationAboutSummary {
  summary: string;
  messageCount: number;
  generatedAt: string;
}

const aboutSummaryCache = new Map<string, { transcriptSize: number; data: ConversationAboutSummary }>();
const ABOUT_SUMMARY_CACHE_MAX = 100;

export async function retitleConversation(
  name: string,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
): Promise<ConversationReadResult> {
  try {
    const conv = getConversationByName(name);
    if (!conv) return result({ error: 'Conversation not found' }, 404);
    if (retitleInFlight.has(name)) {
      return result({ error: 'A title regeneration is already running for this conversation' }, 409);
    }
    const sessionFile = await deps.resolveSessionFile(conv);
    if (!sessionFile || !existsSync(sessionFile)) {
      return result({ error: 'Conversation has no transcript yet' }, 400);
    }
    const { messages, latestCompactSummary } = await getCachedMessages(sessionFile, false);
    const transcript = serializeConversationTranscript(messages, { compactSummary: latestCompactSummary, purpose: 'title' });
    if (!transcript.trim()) {
      return result({ error: 'Conversation has no messages to summarize yet' }, 400);
    }

    retitleInFlight.add(name);
    try {
      const model = configuredTitleModel();
      console.log(`[claude-invoke] purpose=conversation-retitle | model=${model} | conversation=${name} | transcriptChars=${transcript.length}`);
      let title: string;
      try {
        title = await summarizeTranscriptTitle(transcript, model, EXPLICIT_RETITLE_TIMEOUT_MS);
      } catch (error: unknown) {
        if (!isClaudeInvocationTimeout(error)) throw error;
        title = fallbackTranscriptTitle(transcript);
        if (!title) throw error;
        console.warn(`[conversations] retitle timed out for "${name}"; using deterministic fallback title "${title}"`);
      }
      if (!title) return result({ error: 'Title model returned an empty result' }, 502);
      updateConversationTitle(name, title, 'ai-explicit');
      console.log(`[claude-invoke] SUCCESS purpose=conversation-retitle | conversation=${name} | title="${title}"`);
      return result({ title });
    } finally {
      retitleInFlight.delete(name);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[conversations] retitle failed for "${name}":`, msg);
    return result({ error: `Failed to regenerate title: ${msg}` }, 500);
  }
}

export async function getConversationAbout(
  name: string,
  forceRefresh: boolean,
  deps: Pick<ConversationReadDependencies, 'resolveSessionFile'>,
): Promise<ConversationReadResult> {
  try {
    const conv = getConversationByName(name);
    if (!conv) return result({ error: 'Conversation not found' }, 404);

    const sessionFile = await deps.resolveSessionFile(conv);
    if (!sessionFile || !existsSync(sessionFile)) {
      return result({ summary: null, messageCount: 0, generatedAt: null });
    }
    const { size } = await stat(sessionFile);
    const cached = aboutSummaryCache.get(name);
    if (!forceRefresh && cached && cached.transcriptSize === size) {
      return result({ ...cached.data, cached: true });
    }

    const { messages, latestCompactSummary } = await getCachedMessages(sessionFile, false);
    const conversational = messages.filter(
      (m) => m.role !== 'system' && typeof m.text === 'string' && m.text.trim().length > 0,
    );
    if (conversational.length === 0) {
      return result({ summary: null, messageCount: 0, generatedAt: null });
    }

    const transcript = serializeConversationTranscript(messages, { compactSummary: latestCompactSummary, purpose: 'about' });
    const aboutModel = configuredTitleModel();
    console.log(`[claude-invoke] purpose=conversation-about | model=${aboutModel} | conversation=${name} | transcriptChars=${transcript.length}`);
    const summary = await summarizeTranscriptAbout(transcript, aboutModel);
    if (!summary) return result({ error: 'Summary model returned an empty result' }, 502);

    const data: ConversationAboutSummary = {
      summary,
      messageCount: conversational.length,
      generatedAt: new Date().toISOString(),
    };
    aboutSummaryCache.set(name, { transcriptSize: size, data });
    if (aboutSummaryCache.size > ABOUT_SUMMARY_CACHE_MAX) {
      const firstKey = aboutSummaryCache.keys().next().value;
      if (firstKey !== undefined) aboutSummaryCache.delete(firstKey);
    }
    console.log(`[claude-invoke] SUCCESS purpose=conversation-about | conversation=${name} | summaryChars=${summary.length}`);
    return result({ ...data, cached: false });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[conversations] about summary failed for "${name}":`, msg);
    return result({ error: 'Failed to summarize conversation' }, 500);
  }
}
