/**
 * PAN-7057: the permission guard for a prompt answered by session name, as the
 * menu doors do: a two-option permission prompt also reads as a numbered menu.
 * A conversation goes through its own guard; an agent has no hook registry, so
 * its prompt's age comes from its transcript alone.
 */
import { latePermissionAnswerRefusal } from '@overdeck/contracts';

import { getAgentJsonlPath } from '../agent-enrichment.js';
import type { PermissionChoice, PermissionPrompt } from '../agents/permission-prompt.js';
import { waitingToolCall } from '../agents/permission-prompt-start.js';
import { recordPermissionAnswer, type EmitPermissionAnswer } from '../permission-answer-record.js';
import { guardConversationPermissionAnswer, type PermissionAnswerGuard } from './conversation-permission.js';
import { getConversationByTmuxSession } from './conversations.js';

export interface SessionPermissionGuardOptions {
  via: string;
  issueId?: string | null;
  now?: () => number;
  record?: EmitPermissionAnswer;
  transcriptPath?: (sessionName: string) => Promise<string | null>;
}

export async function guardSessionPermissionAnswer(
  sessionName: string,
  prompt: PermissionPrompt,
  choice: PermissionChoice,
  confirmedSince: unknown,
  options: SessionPermissionGuardOptions,
): Promise<PermissionAnswerGuard> {
  const conv = getConversationByTmuxSession(sessionName);
  if (conv) return guardConversationPermissionAnswer(conv, prompt, choice, confirmedSince, options);

  const nowMs = (options.now ?? Date.now)();
  const path = await (options.transcriptPath ?? getAgentJsonlPath)(sessionName).catch(() => null);
  const call = path ? await waitingToolCall(prompt, path) : null;
  const answeredAt = new Date(nowMs).toISOString();
  const since = call?.startedAt ?? answeredAt;
  const nothing = () => {};
  const refusal = choice === 'deny' ? null : latePermissionAnswerRefusal({ since, nowMs, confirmedSince });
  if (refusal) return { refusal: { body: { ...refusal }, status: 409 }, answered: nothing, failed: nothing };
  return {
    refusal: null,
    answered: () => recordPermissionAnswer({
      subject: sessionName, kind: 'agent', issueId: options.issueId, toolName: call?.toolName ?? prompt.header, since, answeredAt,
      answer: choice === 'deny' ? 'denied' : choice === 'allow-always' ? 'allowed always' : 'allowed once', via: options.via,
    }, options.record),
    failed: nothing,
  };
}
