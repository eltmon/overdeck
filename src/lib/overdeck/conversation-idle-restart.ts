/**
 * Restart one idle conversation as a resume of its session (PAN-8349). A person asks for it with the Restart button,
 * after an Overdeck update that gave the conversation new tools it cannot load while it runs.
 *
 * A refused restart leaves the session alone and nothing is queued: a restart that follows later would be an automatic
 * one. "Working" is what the conversation list shows, so the button and this door agree.
 */
import { existsSync } from 'node:fs';

import { isRespawnPending } from '../../dashboard/server/services/pending-respawn.js';
import { getAgentRuntimeStateSync } from '../agents.js';
import { isShutdownDrainingSync, SHUTDOWN_REFUSAL } from '../shutdown/drain-record.js';
import { resolveClearChainHead } from './conversation-clear-chain.js';
import { listLiveConversationSessions } from './conversation-liveness.js';
import { resolveSessionFile } from './conversation-reads.js';
import { conversationWriteRefusalBody } from './conversation-release.js';
import { restartConversationSession } from './conversation-restart-all.js';
import { readConversationWork } from './conversation-working.js';
import { getConversationByName, type LegacyConversation } from './conversations.js';
import { forgetToolReport } from './mcp-tool-reports.js';

export interface IdleRestartDeps {
  getConversation: (name: string) => LegacyConversation | null;
  chainHead: (conv: LegacyConversation) => LegacyConversation | null;
  isDraining: () => boolean;
  /** Null when the terminal backend did not answer. */
  liveSessions: () => Promise<ReadonlySet<string> | null>;
  isRespawnPending: (tmuxSession: string) => boolean;
  resolveSessionFile: (conv: LegacyConversation) => Promise<string | null>;
  readWork: typeof readConversationWork;
  /** The session asked its user something and waits. */
  waitsForAnswer: (tmuxSession: string) => boolean;
  restart: typeof restartConversationSession;
}

const realDeps: IdleRestartDeps = {
  getConversation: getConversationByName,
  chainHead: (conv) => resolveClearChainHead(conv),
  isDraining: isShutdownDrainingSync,
  liveSessions: () => listLiveConversationSessions(),
  isRespawnPending,
  resolveSessionFile,
  readWork: readConversationWork,
  waitsForAnswer: (tmuxSession) => getAgentRuntimeStateSync(tmuxSession)?.state === 'waiting-on-human',
  restart: restartConversationSession,
};

export interface IdleRestartResult {
  status: number;
  body: { restarted: string } | { error: string; code: string };
}

const refuse = (status: number, code: string, error: string): IdleRestartResult => ({ status, body: { error, code } });

/** Sessions this door restarts now. */
const restarting = new Set<string>();

export async function restartIdleConversation(name: string, deps: IdleRestartDeps = realDeps): Promise<IdleRestartResult> {
  const requested = deps.getConversation(name);
  if (!requested) return refuse(404, 'not-found', 'Conversation not found');
  const conv = deps.chainHead(requested);
  if (!conv) return refuse(409, 'conversation-cleared', 'Conversation was cleared and its continuation is unavailable');
  const readOnly = conversationWriteRefusalBody(conv);
  if (readOnly) return refuse(409, readOnly.code, readOnly.error);
  if (deps.isDraining()) return refuse(409, 'shutdown-draining', SHUTDOWN_REFUSAL);
  if (conv.awaitingStart) return refuse(409, 'starting', 'The conversation is still starting.');
  const live = await deps.liveSessions();
  if (!live) return refuse(503, 'backend-silent', 'The terminal backend did not answer, so nothing was restarted. Try again.');
  if (!live.has(conv.tmuxSession)) return refuse(409, 'not-running', 'The conversation is not running. Resume it to get the current tools.');
  if (restarting.has(conv.tmuxSession) || deps.isRespawnPending(conv.tmuxSession)) return refuse(409, 'restarting', 'The conversation is already restarting.');
  restarting.add(conv.tmuxSession);
  try {
    const transcript = await deps.resolveSessionFile(conv);
    const work = await deps.readWork(conv, transcript);
    if (!work.isKnown) return refuse(409, 'work-unknown', 'Overdeck cannot tell whether the conversation is working, so it was not restarted.');
    if (work.isWorking) return refuse(409, 'working', 'The conversation is working. Restart it when the turn ends.');
    // Such a session can read as idle, and a restart would drop its question.
    if (deps.waitsForAnswer(conv.tmuxSession)) return refuse(409, 'waiting', 'The conversation waits for your answer. Answer it, then restart.');
    // `restartConversationSession` starts an empty session when it finds no history file.
    if (!conv.claudeSessionId || !transcript || !existsSync(transcript)) {
      return refuse(409, 'no-history', 'Overdeck cannot find the saved history of this conversation, so a restart would lose it.');
    }
    if (await deps.restart(conv, { resolveSessionFile: deps.resolveSessionFile }) === 'failed') {
      return refuse(502, 'restart-failed', 'The restart failed. The dashboard log says why.');
    }
    forgetToolReport(conv.tmuxSession);
    return { status: 200, body: { restarted: conv.name } };
  } finally {
    restarting.delete(conv.tmuxSession);
  }
}
