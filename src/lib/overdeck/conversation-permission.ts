/**
 * PAN-4278: terminal permission prompts in Claude Code conversations.
 *
 * `conversationPendingPermission` combines two sources into the
 * `pendingPermission` field of the pending-input feed and the conversation
 * read:
 *
 *  - the pane, read through `resolveAgentPaneIo` (Herdr or tmux) and parsed by
 *    `parsePermissionPrompt`. It is the authority: only a prompt on screen is
 *    `answerable`.
 *  - the hook registry (`conversation-permission-registry.ts`), which names
 *    the agent that asked and when. A registry entry with no prompt on screen
 *    yields an `answerable: false` row — the dialog then offers only "Open
 *    terminal", never keys.
 *
 * `handleConversationPermissionAnswer` answers an on-screen prompt with arrows
 * + Enter after verifying the prompt's signature. PAN-7057: allowing a prompt
 * older than `LATE_PERMISSION_ANSWER_MS` is refused until the caller repeats
 * the prompt's start time; the age comes from the transcript, so a dashboard
 * restart does not reset it.
 */
import { latePermissionAnswerRefusal } from '@overdeck/contracts';

import {
  getConversationById,
  getConversationByName,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { clearedConversationRefusal, isSupersededConversation } from './conversation-clear-chain.js';
import {
  parsePermissionPrompt,
  permissionKeystrokes,
  type PermissionChoice,
  type PermissionPrompt,
} from '../agents/permission-prompt.js';
import { waitingToolCall, type WaitingToolCall } from '../agents/permission-prompt-start.js';
import { recordPermissionAnswer, type EmitPermissionAnswer, type RecordedPermissionAnswer } from '../permission-answer-record.js';
import { noteOwnerDenial } from '../fleet/owner-log.js';
import { ownedToolRefusal } from '../fleet/owner-restrict.js';
import { vendorsNamedIn } from '../fleet/owner-vendors.js';
import { noteGivenAnswer } from '../given-answers.js';
import { sessionFilePath } from '../runtimes/storage/claude-code.js';
import { findClaudeSessionFileById } from './claude-session-file-search.js';
import { resolveConversationClaudeSessionId } from './conversation-claude-session.js';
import { resolveAgentPaneIo, type AgentPaneIo } from '../terminal-backends/agent-pane-io.js';
import { managedBotPromptRefusal } from './managed-bot-runner.js';
import { PANE_CAPTURE_LINES } from '../session-pane-choice.js';
import {
  clearPermissionRequest,
  forgetOverdeckAllow,
  knownPromptStart,
  listPermissionRequests,
  markPermissionSeenOnPane,
  noteOverdeckAllow,
  pruneAnsweredPermissions,
  recordPermissionRequest,
  rememberPromptStart,
  takeReleasedPermission,
  type ConversationPermissionEntry,
} from './conversation-permission-registry.js';

export interface PendingPermission {
  signature: string | null;          // null when not answerable
  answerable: boolean;
  agentLabel: string;                // 'Main agent' | `Subagent: ${description or type}` | 'Unknown agent'
  agentKey: string | null;
  toolName: string | null;           // registry tool, else parsed header
  header: string | null;
  // PAN-4466: true when the on-screen prompt's rule and title scrolled off
  // the top of the pane; the asking thread is then unknown.
  clipped: boolean;
  // PAN-4466: the hook's input preview (start of the command), when a
  // registry entry matched; a clipped screen shows only the command's tail.
  inputPreview: string | null;
  detailLines: string[];
  reason: string | null;
  options: Array<{ choice: PermissionChoice; label: string }>;
  since: string;                     // the earliest of the transcript's call and the hook's request, else the first pane read
}

export interface ConversationPermissionDeps {
  read?: (agentId: string) => Promise<string>;
  now?: () => string;
  /** PAN-5169: false for the polled read-model reads, so a Herdr host never reads them through tmux. Default keeps the fallback. */
  legacyTmuxFallback?: boolean;
  /** PAN-7057: the call a prompt asks about, from the conversation's transcript. */
  waitingCall?: WaitingCallReader;
}

export type WaitingCallReader = (conv: Conversation, prompt: PermissionPrompt) => Promise<WaitingToolCall | null>;

export interface ConversationPermissionRead {
  pendingPermission: PendingPermission | null;
  /**
   * The screen this read used, from whichever backend holds the pane: the
   * PAN-3113 pane-choice check reuses it instead of reading again (PAN-5681).
   * Null when the pane could not be read.
   */
  paneText: string | null;
}

const PREVIEW_MATCH_CHARS = 80;

function isClaudeCodeConversation(conv: Conversation): boolean {
  return (conv.harness ?? 'claude-code') === 'claude-code';
}

function entryLabel(entry: ConversationPermissionEntry): string {
  if (entry.agentKey === 'main') return 'Main agent';
  const name = entry.agentDescription ?? entry.agentType ?? entry.agentId;
  return name ? `Subagent: ${name}` : 'Unknown agent';
}

/**
 * The registry entry that raised the on-screen prompt. The prompt's title
 * says whether a subagent asked (" · from the <type> agent"), which narrows the
 * candidates to that thread; one candidate wins outright, several are told
 * apart by their input preview appearing in the prompt's detail lines.
 */
function threadCandidates(prompt: PermissionPrompt, entries: ConversationPermissionEntry[]): ConversationPermissionEntry[] {
  // A clipped prompt's title is gone, so the asking thread is unknown — every
  // registry entry is a candidate.
  if (prompt.clipped) return entries;
  return entries.filter((entry) => (prompt.fromAgent === null) === (entry.agentKey === 'main'));
}

function entryForPrompt(prompt: PermissionPrompt, entries: ConversationPermissionEntry[]): ConversationPermissionEntry | null {
  const candidates = threadCandidates(prompt, entries);
  if (candidates.length === 1) return candidates[0]!;
  const detail = prompt.detailLines.join('\n');
  const matches = candidates.filter((entry) => {
    const preview = entry.toolInputPreview.slice(0, PREVIEW_MATCH_CHARS);
    return preview !== '' && detail.includes(preview);
  });
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Label when no registry entry was picked. Several candidates that cannot be
 * told apart are 'Unknown agent' (Decision 8). With none at all — the registry
 * is empty after a dashboard restart — the prompt's own title still says which
 * thread asked: " · from the <type> agent", or the main thread.
 */
function unmatchedLabel(prompt: PermissionPrompt, candidates: number): string {
  if (prompt.clipped || candidates > 1) return 'Unknown agent';
  return prompt.fromAgent !== null ? `Subagent: ${prompt.fromAgent}` : 'Main agent';
}

async function readWaitingCall(conv: Conversation, prompt: PermissionPrompt): Promise<WaitingToolCall | null> {
  const sessionId = await resolveConversationClaudeSessionId(conv);
  if (!sessionId) return null;
  const derived = sessionFilePath(conv.cwd, sessionId);
  return await waitingToolCall(prompt, derived)
    ?? await findClaudeSessionFileById(sessionId).then((found) => (found && found !== derived ? waitingToolCall(prompt, found) : null));
}

/**
 * When the on-screen prompt began waiting (PAN-7057): the earliest of its call
 * in the transcript and its hook entry, else now. Worked out once per prompt.
 * A prompt with no hook entry (the dashboard restarted, or the hook's post was
 * lost) gets one from the transcript, so its answer is still recorded.
 */
async function promptStart(
  conv: Conversation,
  prompt: PermissionPrompt,
  now: string,
  waitingCall: WaitingCallReader = readWaitingCall,
): Promise<string> {
  const known = knownPromptStart(conv.name, prompt.signature);
  if (known) return known;
  // An unreadable transcript leaves the hook's time, never an error.
  const call = await waitingCall(conv, prompt).catch(() => null);
  let entry = entryForPrompt(prompt, listPermissionRequests(conv.name));
  if (!entry && call && threadCandidates(prompt, listPermissionRequests(conv.name)).length === 0) {
    entry = {
      agentKey: call.agentId ?? 'main',
      agentId: call.agentId,
      agentType: prompt.fromAgent,
      agentDescription: null,
      toolName: call.toolName,
      toolInputPreview: call.inputPreview,
      requestedAt: call.startedAt,
    };
    recordPermissionRequest(conv.name, entry);
  }
  const start = [call?.startedAt, entry?.requestedAt].filter((at): at is string => at !== undefined).sort()[0] ?? now;
  rememberPromptStart(conv.name, prompt.signature, start);
  return start;
}

/** Build the feed row from a pane screen (or null when unread) and the registry. */
async function pendingPermissionFromPane(
  conv: Conversation,
  paneText: string | null,
  now: string,
  waitingCall?: WaitingCallReader,
): Promise<PendingPermission | null> {
  const prompt = paneText ? parsePermissionPrompt(paneText) : null;
  // A pane we could read is evidence: an entry whose prompt it showed before
  // and does not show now was answered. An unread pane proves nothing.
  if (paneText !== null) pruneAnsweredPermissions(conv.name, prompt?.signature ?? null, now);
  const since = prompt ? await promptStart(conv, prompt, now, waitingCall) : now;
  const entries = listPermissionRequests(conv.name);
  if (prompt) {
    const entry = entryForPrompt(prompt, entries);
    if (entry) markPermissionSeenOnPane(conv.name, entry.agentKey, prompt.signature);
    return {
      signature: prompt.signature,
      answerable: true,
      agentLabel: entry ? entryLabel(entry) : unmatchedLabel(prompt, threadCandidates(prompt, entries).length),
      agentKey: entry?.agentKey ?? (prompt.clipped ? null : prompt.fromAgent === null ? 'main' : null),
      toolName: entry?.toolName || prompt.header,
      header: prompt.header,
      clipped: prompt.clipped,
      inputPreview: entry?.toolInputPreview || null,
      detailLines: [...prompt.detailLines],
      reason: prompt.reason,
      options: prompt.options.map((option) => ({ choice: option.choice, label: option.label })),
      since,
    };
  }
  const oldest = entries[0];
  if (!oldest) return null;
  return {
    signature: null,
    answerable: false,
    agentLabel: entryLabel(oldest),
    agentKey: oldest.agentKey,
    toolName: oldest.toolName || null,
    header: null,
    clipped: false,
    inputPreview: oldest.toolInputPreview || null,
    detailLines: oldest.toolInputPreview ? [oldest.toolInputPreview] : [],
    reason: null,
    options: [],
    since: oldest.requestedAt,
  };
}

/** One pane read plus the registry → the conversation's pending permission. */
export async function readConversationPermission(
  conv: Conversation,
  deps: ConversationPermissionDeps = {},
): Promise<ConversationPermissionRead> {
  if (!isClaudeCodeConversation(conv)) return { pendingPermission: null, paneText: null };
  const now = deps.now?.() ?? new Date().toISOString();
  let paneText: string | null = null;
  try {
    if (deps.read) {
      paneText = await deps.read(conv.tmuxSession);
    } else {
      const io = await resolveAgentPaneIo(conv.tmuxSession, undefined, { legacyTmuxFallback: deps.legacyTmuxFallback });
      paneText = await io.read(PANE_CAPTURE_LINES);
    }
  } catch {
    // An unreadable pane is "no prompt on screen"; the registry may still speak.
    paneText = null;
  }
  return {
    pendingPermission: await pendingPermissionFromPane(conv, paneText, now, deps.waitingCall),
    paneText,
  };
}

export async function conversationPendingPermission(
  conv: Conversation,
  deps: ConversationPermissionDeps = {},
): Promise<PendingPermission | null> {
  return (await readConversationPermission(conv, deps)).pendingPermission;
}

export interface ConversationPermissionAnswerDeps {
  io?: Pick<AgentPaneIo, 'read' | 'sendKey'>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  waitingCall?: WaitingCallReader;
  /** PAN-7057: the path the answer came through, for the record. */
  via?: string;
  record?: EmitPermissionAnswer;
}

const RECORDED_ANSWER: Record<PermissionChoice, RecordedPermissionAnswer> = {
  'allow-once': 'allowed once',
  'allow-always': 'allowed always',
  deny: 'denied',
};

export interface PermissionAnswerGuard {
  /** Set when a late approval was not confirmed: send this, press nothing. */
  refusal: { body: Record<string, unknown>; status: number } | null;
  /** The prompt left the screen: record the answer. */
  answered: () => void;
  /** The keys did not answer the prompt. */
  failed: () => void;
}

/**
 * The checks and the record every Overdeck path that keys a conversation's
 * permission prompt shares (PAN-7057): the permission door and the menu door,
 * which also reads a two-option prompt. Called with the prompt just read from
 * the pane, before any key is sent.
 */
export async function guardConversationPermissionAnswer(
  conv: Conversation,
  prompt: PermissionPrompt,
  choice: PermissionChoice,
  confirmedSince: unknown,
  deps: Pick<ConversationPermissionAnswerDeps, 'now' | 'waitingCall' | 'via' | 'record'> = {},
): Promise<PermissionAnswerGuard> {
  const now = deps.now ?? Date.now;
  const since = await promptStart(conv, prompt, new Date(now()).toISOString(), deps.waitingCall);
  const nothing = () => {};
  if (choice !== 'deny') {
    const forBot = managedBotPromptRefusal(conv.tmuxSession);
    if (forBot) return { refusal: { body: forBot, status: 409 }, answered: nothing, failed: nothing };
    const refusal = latePermissionAnswerRefusal({ since, nowMs: now(), confirmedSince });
    if (refusal) return { refusal: { body: { ...refusal }, status: 409 }, answered: nothing, failed: nothing };
  }
  const entry = entryForPrompt(prompt, listPermissionRequests(conv.name));
  const agentKey = entry?.agentKey ?? (prompt.fromAgent === null && !prompt.clipped ? 'main' : null);
  const toolName = entry?.toolName || prompt.header;
  const owned = choice === 'deny' ? null : await ownedToolRefusal(toolName);
  if (owned) {
    await noteOwnerDenial({ actorId: conv.tmuxSession, issueId: conv.issueId, vendors: vendorsNamedIn(toolName ?? ''), what: 'A tool', code: owned.code, reason: owned.error });
    return { refusal: { body: owned, status: 409 }, answered: nothing, failed: nothing };
  }
  const answeredAt = new Date(now()).toISOString();
  if (agentKey && choice !== 'deny') noteOverdeckAllow(conv.name, agentKey, { toolName, inputPreview: entry?.toolInputPreview || null, since, answeredAt });
  return {
    refusal: null,
    answered: () => {
      if (agentKey) {
        // The answered prompt's hook entry is resolved; no hook reliably says so.
        clearPermissionRequest(conv.name, agentKey);
        takeReleasedPermission(conv.name, agentKey);
      }
      // PAN-7905: a chat ask of this prompt names the verdict once it is closed.
      noteGivenAnswer(conv.name, prompt.signature, { behavior: choice === 'deny' ? 'deny' : 'allow' });
      recordPermissionAnswer({
        subject: conv.name, kind: 'conversation', issueId: conv.issueId, toolName, since, answeredAt,
        answer: RECORDED_ANSWER[choice], via: deps.via ?? 'Overdeck',
      }, deps.record);
    },
    failed: () => { if (agentKey) forgetOverdeckAllow(conv.name, agentKey); },
  };
}

const PERMISSION_CHOICES: readonly PermissionChoice[] = ['allow-once', 'allow-always', 'deny'];
const KEYSTROKE_GAP_MS = 60;
const DELIVERY_CONFIRM_WAIT_MS = 700;

export interface PermissionPromptAnswer {
  choice: PermissionChoice;
  signature: string;
  confirmedSince?: unknown;
}

/**
 * Answers the permission prompt on a pane. Re-reads the pane and refuses,
 * sending no keys, when the prompt is gone or is not the one with this
 * signature; after the keys it re-reads and succeeds only when that prompt
 * left the screen. Throws when the pane cannot be read or keyed.
 */
export async function answerPermissionPromptOnPane(
  io: Pick<AgentPaneIo, 'read' | 'sendKey'>,
  body: PermissionPromptAnswer,
  guardFor: (prompt: PermissionPrompt, choice: PermissionChoice, confirmedSince: unknown) => Promise<PermissionAnswerGuard>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<{ body: Record<string, unknown>; status?: number }> {
  const { choice, signature } = body;
  const prompt = parsePermissionPrompt(await io.read(PANE_CAPTURE_LINES));
  if (!prompt) {
    return { body: { error: 'The permission prompt is no longer on screen', code: 'prompt-gone' }, status: 409 };
  }
  if (prompt.signature !== signature) {
    return { body: { error: 'The permission prompt changed since the dialog was rendered — refresh and re-answer', code: 'prompt-changed' }, status: 409 };
  }
  const keys = permissionKeystrokes(prompt, choice);
  if (!keys) {
    return { body: { error: `This prompt does not offer ${choice}`, code: 'choice-not-offered' }, status: 400 };
  }

  const guard = await guardFor(prompt, choice, body.confirmedSince);
  if (guard.refusal) return guard.refusal;

  for (const key of keys) {
    await io.sendKey(key);
    await sleep(KEYSTROKE_GAP_MS);
  }

  await sleep(DELIVERY_CONFIRM_WAIT_MS);
  const after = parsePermissionPrompt(await io.read(PANE_CAPTURE_LINES));
  if (after && after.signature === signature) {
    guard.failed();
    return { body: { error: 'The keys were sent but the prompt is still up — answer it in the terminal', code: 'delivery-unconfirmed' }, status: 409 };
  }
  guard.answered();
  return { body: { ok: true, answered: choice } };
}

/**
 * POST /api/conversations/:id/permission — answer the permission prompt on
 * the conversation's pane (`answerPermissionPromptOnPane`).
 *
 * PAN-7057: allowing a prompt older than an hour is refused with
 * `late-approval-unconfirmed` until the body carries `confirmedSince`, the
 * refusal's own `since`.
 */
export async function handleConversationPermissionAnswer(
  rawId: string,
  body: Record<string, unknown>,
  deps: ConversationPermissionAnswerDeps = {},
): Promise<{ body: Record<string, unknown>; status?: number }> {
  try {
    const choice = body['choice'];
    const signature = typeof body['signature'] === 'string' ? body['signature'] : '';
    if (typeof choice !== 'string' || !PERMISSION_CHOICES.includes(choice as PermissionChoice)) {
      return { body: { error: 'choice must be allow-once, allow-always or deny' }, status: 400 };
    }
    if (!signature) {
      return { body: { error: 'signature is required' }, status: 400 };
    }
    const conv = /^\d+$/.test(rawId) ? getConversationById(Number(rawId)) : getConversationByName(rawId);
    if (!conv) {
      return { body: { error: 'Conversation not found' }, status: 404 };
    }
    if (!isClaudeCodeConversation(conv)) {
      return { body: { error: 'Not a Claude Code conversation' }, status: 400 };
    }
    // PAN-4485: a superseded /clear row answers nothing; its chain head does.
    if (isSupersededConversation(conv)) return { body: clearedConversationRefusal(conv), status: 409 };

    const io = deps.io ?? await resolveAgentPaneIo(conv.tmuxSession);
    const result = await answerPermissionPromptOnPane(
      io,
      { choice: choice as PermissionChoice, signature, confirmedSince: body['confirmedSince'] },
      (prompt, picked, confirmedSince) => guardConversationPermissionAnswer(conv, prompt, picked, confirmedSince, deps),
      deps.sleep,
    );
    if (result.body['ok'] === true) console.log(`[conversations] ${conv.name}: permission answered ${choice}`);
    return result;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[conversations] permission answer failed:', message);
    return { body: { error: 'Internal server error' }, status: 500 };
  }
}
