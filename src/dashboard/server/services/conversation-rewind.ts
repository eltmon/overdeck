/**
 * PAN-5852 Edit from here: the rewind service behind
 *   GET  /api/conversations/:name/rewind/options?messageId=
 *   POST /api/conversations/:name/rewind
 *
 * Options report, for one user message: whether the conversation may rewind to it
 * (D-4, D-5), whether "Revert files too" is available and why not (D-14), the message
 * split back into prompt and attachment URLs (D-19), and the last server row id the
 * client must send back (D-6). The POST re-checks everything under the per-conversation
 * lock (D-17), optionally restores the files first (D-15), then rewinds the transcript
 * through the harness tier (D-8 to D-11). The server is the authority; the client
 * only shows buttons.
 */
import { basename } from 'node:path';

import { lastServerRowId, type ChatMessage, type WorkLogEntry } from '@overdeck/contracts';

import { CheckpointRestoreError, restoreCheckpointTree } from '../../../lib/checkpoint/checkpoint-restore.js';
import { readConversationRows, type ConversationRows } from '../../../lib/conversations/conversation-rows.js';
import {
  conversationBusy,
  fileRestoreVerdict,
  isStale,
  messageEligibility,
  REWIND_REASONS,
  userRowWindow,
  type FileRestoreVerdict,
} from '../../../lib/conversations/rewind-eligibility.js';
import { tryLockRewind, unlockRewind } from '../../../lib/conversations/rewind-lock.js';
import {
  defaultRewindTranscriptDeps,
  rewindConversationTranscript,
  RewindTranscriptError,
  type RewindTranscriptDeps,
} from '../../../lib/conversations/rewind-transcript.js';
import { endCodexQuestionsSince } from '../../../lib/overdeck/agent-question-records.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { conversationWriteRefusal } from '../../../lib/overdeck/conversation-release.js';
import { decomposeSentMessage } from '../../../lib/overdeck/sent-message-decompose.js';
import { jsonResponse } from '../http-helpers.js';
import { getConversationAttachmentDir } from './conversation-attachments.js';

type Response = ReturnType<typeof jsonResponse>;

export interface ConversationRewindDeps {
  getConversation: (name: string) => LegacyConversation | null;
  readRows: (conv: LegacyConversation) => Promise<ConversationRows | null>;
  busy: (conv: LegacyConversation, rows: ConversationRows) => Promise<boolean>;
  fileVerdict: (conv: LegacyConversation, window: { startMs: number | null; endMs: number }) => Promise<FileRestoreVerdict>;
  restoreFiles: (conv: LegacyConversation, snapshotId: string) => Promise<{ safetyRef: string }>;
  rewindTranscript: (conv: LegacyConversation, input: Parameters<typeof rewindConversationTranscript>[1]) => Promise<void>;
  attachmentDir: (name: string) => string;
  /** PAN-8359: ends the questions Codex asked from this time on, because that part of the conversation is gone. */
  endQuestions: (name: string, sinceMs: number) => void;
}

export const defaultConversationRewindDeps: ConversationRewindDeps = {
  getConversation: getConversationByName,
  readRows: readConversationRows,
  busy: (conv, rows) => conversationBusy(conv, rows),
  fileVerdict: (conv, window) => fileRestoreVerdict(conv, window),
  restoreFiles: (conv, snapshotId) => restoreCheckpointTree(conv, snapshotId),
  rewindTranscript: async (conv, input) => {
    const deps: RewindTranscriptDeps = await defaultRewindTranscriptDeps();
    await rewindConversationTranscript(conv, input, deps);
  },
  attachmentDir: getConversationAttachmentDir,
  endQuestions: (name, sinceMs) => endCodexQuestionsSince(name, sinceMs, Date.now()),
};

function attachmentUrl(name: string, path: string): string {
  return `/api/conversations/${encodeURIComponent(name)}/attachments/${encodeURIComponent(basename(path))}`;
}

/** The 1-based position of the cut among the parse's user rows (D-10; a Codex parse's user rows are its codex-user-@ rows). */
function userOrdinalOf(rows: readonly ChatMessage[], index: number): number {
  return rows.slice(0, index + 1).filter((row) => row.role === 'user').length;
}

/** The work-log entries that ran before the cut row. */
function keptWorkLog(workLog: readonly WorkLogEntry[], cut: ChatMessage): WorkLogEntry[] {
  const cutMs = Date.parse(cut.createdAt);
  if (!Number.isFinite(cutMs)) return [];
  return workLog.filter((entry) => {
    const ms = Date.parse(entry.createdAt);
    return Number.isFinite(ms) && ms < cutMs;
  });
}

export async function getRewindOptions(name: string, messageId: string, deps: ConversationRewindDeps = defaultConversationRewindDeps): Promise<Response> {
  const conv = deps.getConversation(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  if (!messageId) return jsonResponse({ error: 'messageId is required' }, { status: 400 });
  const rows = await deps.readRows(conv);
  if (!rows) {
    return jsonResponse({
      conversation: { ok: false, code: 'ineligible', reason: REWIND_REASONS.notInParse },
      files: { available: false, reason: REWIND_REASONS.notInParse },
      restore: { prompt: '', attachments: [] },
      lastRowId: null,
    });
  }
  const busy = await deps.busy(conv, rows);
  const verdict = messageEligibility({
    action: 'rewind', rows: rows.messages, messageId, harness: conv.harness ?? 'claude-code', conv, busy, compactBoundaries: rows.compactBoundaries,
  });
  const index = rows.messages.findIndex((row) => row.id === messageId);
  const target = index >= 0 ? rows.messages[index]! : null;

  let files: { available: boolean; reason?: string; headMoved?: boolean };
  if (verdict.ok || (verdict.code === 'busy' && target)) {
    const fileVerdict = await deps.fileVerdict(conv, userRowWindow(rows.messages, index));
    files = fileVerdict.available ? { available: true, headMoved: fileVerdict.headMoved } : { available: false, reason: fileVerdict.reason };
  } else {
    files = { available: false, reason: verdict.reason };
  }

  const decomposed = target && target.role === 'user'
    ? decomposeSentMessage(target.text, deps.attachmentDir(name))
    : { prompt: '', attachmentPaths: [] };
  return jsonResponse({
    conversation: verdict.ok ? { ok: true } : { ok: false, code: verdict.code, reason: verdict.reason },
    files,
    restore: {
      prompt: decomposed.prompt,
      attachments: decomposed.attachmentPaths.map((path) => ({ fileName: basename(path), url: attachmentUrl(name, path) })),
    },
    lastRowId: lastServerRowId(rows.messages),
  });
}

export interface RewindRequestBody {
  messageId?: unknown;
  expectedLastRowId?: unknown;
  restoreFiles?: unknown;
}

export async function performRewind(name: string, body: RewindRequestBody, deps: ConversationRewindDeps = defaultConversationRewindDeps): Promise<Response> {
  const conv = deps.getConversation(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  const refusal = conversationWriteRefusal(conv);
  if (refusal) return refusal;
  const messageId = typeof body.messageId === 'string' ? body.messageId : '';
  if (!messageId) return jsonResponse({ error: 'messageId is required' }, { status: 400 });
  const expectedLastRowId = typeof body.expectedLastRowId === 'string' ? body.expectedLastRowId : null;
  const restoreFiles = body.restoreFiles === true;

  if (!tryLockRewind(conv.name)) {
    return jsonResponse({ error: 'This conversation is already being rewound.', code: 'rewinding' }, { status: 409 });
  }
  try {
    const rows = await deps.readRows(conv);
    if (!rows) return jsonResponse({ error: REWIND_REASONS.notInParse, code: 'ineligible' }, { status: 422 });
    if (isStale(rows.messages, expectedLastRowId)) return jsonResponse({ error: REWIND_REASONS.staleRewind, code: 'stale' }, { status: 409 });
    const harness = conv.harness ?? 'claude-code';
    const verdict = messageEligibility({
      action: 'rewind', rows: rows.messages, messageId, harness, conv, busy: await deps.busy(conv, rows), compactBoundaries: rows.compactBoundaries,
    });
    if (!verdict.ok) return jsonResponse({ error: verdict.reason, code: verdict.code }, { status: verdict.code === 'busy' ? 409 : 422 });
    const cutIndex = verdict.cutIndex!;
    const target = rows.messages[cutIndex]!;

    let safetyRef: string | undefined;
    let headMoved: boolean | undefined;
    if (restoreFiles) {
      const fileVerdict = await deps.fileVerdict(conv, userRowWindow(rows.messages, cutIndex));
      if (!fileVerdict.available) return jsonResponse({ error: fileVerdict.reason, code: 'files-unavailable' }, { status: 422 });
      headMoved = fileVerdict.headMoved;
      try {
        safetyRef = (await deps.restoreFiles(conv, fileVerdict.snapshotId)).safetyRef;
      } catch (error) {
        const restoreError = error instanceof CheckpointRestoreError ? error : null;
        return jsonResponse({
          error: `The files could not be restored, and the conversation was not rewound: ${error instanceof Error ? error.message : String(error)}`,
          code: 'restore-failed',
          ...(restoreError?.safetyRef ? { safetyRef: restoreError.safetyRef } : {}),
        }, { status: 500 });
      }
    }

    try {
      await deps.rewindTranscript(conv, {
        sessionFile: rows.sessionFile,
        cut: { rowId: target.id, userOrdinal: userOrdinalOf(rows.messages, cutIndex) },
        kept: { messages: rows.messages.slice(0, cutIndex), workLog: keptWorkLog(rows.workLog, target) },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof RewindTranscriptError && error.code === 'seed-failed') {
        return jsonResponse({ error: message, code: 'seed-failed', ...(safetyRef ? { safetyRef } : {}) }, { status: 500 });
      }
      if (safetyRef) {
        return jsonResponse({ error: `Files were restored, but the conversation could not be rewound: ${message}`, code: 'transcript-failed', safetyRef }, { status: 500 });
      }
      if (error instanceof RewindTranscriptError) return jsonResponse({ error: message, code: error.code }, { status: error.status });
      return jsonResponse({ error: message, code: 'transcript-failed' }, { status: 500 });
    }
    const sinceMs = Date.parse(target.createdAt);
    try {
      if (Number.isFinite(sinceMs)) deps.endQuestions(conv.name, sinceMs);
    } catch (error) { // the rewind itself is done
      console.warn(`[conversations] questions of ${conv.name} could not be ended after a rewind:`, error);
    }
    return jsonResponse({ filesRestored: safetyRef !== undefined, ...(safetyRef ? { safetyRef } : {}), ...(headMoved !== undefined ? { headMoved } : {}) });
  } finally {
    unlockRewind(conv.name);
  }
}
