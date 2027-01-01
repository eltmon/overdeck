/**
 * PAN-7057: the permission guard for a prompt answered by session name, as the
 * menu doors do: a two-option permission prompt also reads as a numbered menu.
 * A conversation goes through its own guard; an agent has no hook registry, so
 * its prompt's age comes from its transcript alone.
 *
 * PAN-6602 D-2: `readAgentPermissionPrompt` and `answerAgentPermissionPrompt` are
 * the prompt door of an agent. The menu doors reject the long "always allow"
 * label, and the conversation door needs a row that a planner never gets.
 *
 * PAN-8213: nobody allows a tool that writes at a vendor with one writer, in a session that got the tool before the
 * vendor had its owner. The owner's own calls are decided by the broker, never by this prompt.
 */
import { latePermissionAnswerRefusal } from '@overdeck/contracts';

import { getAgentJsonlPath } from '../agent-enrichment.js';
import { noteOwnerDenial } from '../fleet/owner-log.js';
import { ownedToolRefusal } from '../fleet/owner-restrict.js';
import { vendorsNamedIn } from '../fleet/owner-vendors.js';
import { noteGivenAnswer } from '../given-answers.js';
import { parsePermissionPrompt, type PermissionChoice, type PermissionPrompt } from '../agents/permission-prompt.js';
import { waitingToolCall } from '../agents/permission-prompt-start.js';
import { recordPermissionAnswer, type EmitPermissionAnswer } from '../permission-answer-record.js';
import { PANE_CAPTURE_LINES } from '../session-pane-choice.js';
import { resolveAgentPaneIo } from '../terminal-backends/agent-pane-io.js';
import {
  answerPermissionPromptOnPane,
  guardConversationPermissionAnswer,
  type PermissionAnswerGuard,
  type PermissionPromptAnswer,
} from './conversation-permission.js';
import { getConversationByTmuxSession } from './conversations.js';
import { managedBotPromptRefusal } from './managed-bot-runner.js';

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

  const nothing = () => {};
  const forBot = choice === 'deny' ? null : managedBotPromptRefusal(sessionName);
  if (forBot) return { refusal: { body: forBot, status: 409 }, answered: nothing, failed: nothing };
  const nowMs = (options.now ?? Date.now)();
  const path = await (options.transcriptPath ?? getAgentJsonlPath)(sessionName).catch(() => null);
  const call = path ? await waitingToolCall(prompt, path) : null;
  const owned = choice === 'deny' ? null : await ownedToolRefusal(call?.toolName);
  if (owned) {
    await noteOwnerDenial({ actorId: sessionName, issueId: options.issueId, vendors: vendorsNamedIn(call!.toolName), what: 'A tool', code: owned.code, reason: owned.error });
    return { refusal: { body: owned, status: 409 }, answered: nothing, failed: nothing };
  }
  const answeredAt = new Date(nowMs).toISOString();
  const since = call?.startedAt ?? answeredAt;
  const refusal = choice === 'deny' ? null : latePermissionAnswerRefusal({ since, nowMs, confirmedSince });
  if (refusal) return { refusal: { body: { ...refusal }, status: 409 }, answered: nothing, failed: nothing };
  return {
    refusal: null,
    answered: () => {
      // PAN-7905: a chat ask of this prompt names the verdict once it is closed.
      noteGivenAnswer(sessionName, prompt.signature, { behavior: choice === 'deny' ? 'deny' : 'allow' });
      recordPermissionAnswer({
        subject: sessionName, kind: 'agent', issueId: options.issueId, toolName: call?.toolName ?? prompt.header, since, answeredAt,
        answer: choice === 'deny' ? 'denied' : choice === 'allow-always' ? 'allowed always' : 'allowed once', via: options.via,
      }, options.record);
    },
    failed: nothing,
  };
}

/**
 * The permission prompt on the agent's screen, or null when it shows none. A
 * polled read, so a Herdr host never reads it through tmux (PAN-5169). Throws
 * when the pane cannot be read; tmux answers a missing pane with an empty
 * screen, which a running agent never shows.
 */
export async function readAgentPermissionPrompt(agentId: string): Promise<PermissionPrompt | null> {
  const io = await resolveAgentPaneIo(agentId, undefined, { legacyTmuxFallback: false });
  const screen = await io.read(PANE_CAPTURE_LINES);
  if (screen.trim() === '') throw new Error(`empty screen for ${agentId}`);
  return parsePermissionPrompt(screen);
}

/** Answers the prompt with this signature on the agent's pane, with the checks and the record of every other door. */
export async function answerAgentPermissionPrompt(
  agentId: string,
  body: PermissionPromptAnswer,
  options: SessionPermissionGuardOptions & { sleep?: (ms: number) => Promise<void> },
): Promise<{ body: Record<string, unknown>; status?: number }> {
  return answerPermissionPromptOnPane(
    await resolveAgentPaneIo(agentId),
    body,
    (prompt, choice, confirmedSince) => guardSessionPermissionAnswer(agentId, prompt, choice, confirmedSince, options),
    options.sleep,
  );
}
