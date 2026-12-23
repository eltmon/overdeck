/**
 * PAN-7057: the age check and the record for a Codex approval, over its app
 * server or its TUI menu.
 */
import { stat } from 'node:fs/promises';

import { latePermissionAnswerRefusal } from '@overdeck/contracts';

import { resolveCodexRolloutPath } from '../agents/transcript-resolver.js';
import { recordPermissionAnswer, type EmitPermissionAnswer } from '../permission-answer-record.js';
import type { LegacyConversation as Conversation } from './conversations.js';

export interface CodexApprovalOptions {
  /** The path the answer came through, for the record. */
  via?: string;
  now?: () => number;
  record?: EmitPermissionAnswer;
  rolloutPath?: (tmuxSession: string) => Promise<string | null>;
}

export interface CodexApprovalAnswer {
  /** When the host received the request; absent for a TUI menu or a host started before PAN-7057. */
  since: string | undefined;
  toolName: string;
  deny: boolean;
  confirmedSince: unknown;
}

/** The refusal to send, or what records the answer once it is delivered. */
export async function guardCodexApproval(
  conv: Conversation,
  answer: CodexApprovalAnswer,
  options: CodexApprovalOptions = {},
): Promise<{ refusal: Record<string, unknown> | null; answered: () => void }> {
  const nowMs = (options.now ?? Date.now)();
  const answeredAt = new Date(nowMs).toISOString();
  const since = answer.since ?? await rolloutLastWrite(conv, options) ?? answeredAt;
  const refusal = answer.deny ? null : latePermissionAnswerRefusal({ since, nowMs, confirmedSince: answer.confirmedSince });
  return {
    refusal: refusal ? { ...refusal } : null,
    answered: () => recordPermissionAnswer({
      subject: conv.name, kind: 'conversation', issueId: conv.issueId, toolName: answer.toolName, since, answeredAt,
      answer: answer.deny ? 'denied' : 'allowed', via: options.via ?? 'Overdeck',
    }, options.record),
  };
}

/** Codex writes nothing while it waits, so the rollout's last write dates an unstamped prompt. */
async function rolloutLastWrite(conv: Conversation, options: CodexApprovalOptions): Promise<string | undefined> {
  const path = await (options.rolloutPath ?? resolveCodexRolloutPath)(conv.tmuxSession).catch(() => null);
  return (path ? await stat(path).catch(() => null) : null)?.mtime.toISOString();
}
