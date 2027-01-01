import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect } from 'effect';
import { leadingSkillToken } from '@overdeck/contracts';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { getAgentState, messageAgent } from '../../../../lib/agents.js';
import type { MessageDeliveryOutcome } from '../../../../lib/agents/messaging.js';
import { isOperatorSender } from '../../../../lib/terminal-backends/prompt-guard.js';
import { closeOpenDecisionOnOperatorMessage } from '../../../../lib/cloister/operator-decision.js';
import {
  ComposerCommandConfirmationError,
  composerCommandConfirmationFromBody,
  type ComposerCommandConfirmationInput,
} from '../../../../lib/composer-commands/confirmations.js';
import { ComposerCommandParseError } from '../../../../lib/composer-commands/parser.js';
import {
  ComposerCommandRefusedError,
  composerCommandResultHttpStatus,
  handleComposerCommandMessage,
  isComposerCommandMessage,
  type ComposerCommandAuthorizer,
} from '../../../../lib/composer-commands/router.js';
import { composerCommandAuthorizerForRequest } from '../../composer-command-authorization.js';
import { jsonResponse } from '../../http-helpers.js';
import { messageCallerForRequest, type MessageCaller } from '../../message-caller.js';
import { noteMessageOfPerson } from '../../services/conversation-message-door.js';
import { resolveRequestCredential } from '../dashboard-auth.js';
import { httpHandler } from '../http-handler.js';
import { validateOrigin } from '../origin-validation.js';
import { readJsonBody } from './shared.js';
import { rewriteTypedSkill } from '../../../../lib/overdeck/typed-skill-invocation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

type SendAgentMessageResult =
  | { kind: 'sent'; body: { success: true; remote?: true; steerDegraded?: string } }
  | { kind: 'refused'; refusal: NonNullable<MessageDeliveryOutcome['inputTargetRefusal']> }
  | { kind: 'steer-refused'; reason: string }
  | { kind: 'sender-refused'; reason: string };

/** PAN-4292: `steer` interrupts the running turn (the body's `deliverAs: 'steer'`). */
export interface AgentMessageOptions {
  /** PAN-6286: who the request's credential speaks for. */
  from: MessageCaller;
  steer?: boolean;
  /** PAN-6231: the route's decision on composer commands; absent means the sender runs none. */
  authorizeComposerCommand?: ComposerCommandAuthorizer;
}

/** PAN-7868: a leading `/<skill>` in the agent's own skill form; as typed when its state cannot be read. */
async function inAgentSkillForm(id: string, message: string): Promise<string> {
  if (leadingSkillToken(message) === null) return message;
  try {
    const state = getAgentState(id);
    if (!state?.harness) return message;
    return await rewriteTypedSkill(message, state.harness, { cwd: state.workspace, issueId: state.issueId });
  } catch {
    return message;
  }
}

async function sendAgentMessage(id: string, message: string, options: AgentMessageOptions): Promise<SendAgentMessageResult> {
  const remoteStateFile = join(getOverdeckHome(), 'agents', id, 'remote-state.json');
  let isRemote = false;

  if (existsSync(remoteStateFile)) {
    try {
      const state = JSON.parse(await readFile(remoteStateFile, 'utf-8'));
      isRemote = state.location === 'remote' && Boolean(state.vmName);
    } catch {}
  }

  // Only the operator's message is recorded as an operator intervention, so another sender has its own label.
  const label = isOperatorSender(options.from.sender) ? 'dashboard:user-message' : 'dashboard:agent-message';
  const outcome = await messageAgent(id, await inAgentSkillForm(id, message), label, { ...(options.steer ? { steer: true } : {}), sender: options.from.sender });
  if (outcome.senderRefusal) return { kind: 'sender-refused', reason: outcome.senderRefusal };
  // PAN-4268: Claude Code's input could not be moved to the main agent.
  if (outcome.inputTargetRefusal) return { kind: 'refused', refusal: outcome.inputTargetRefusal };
  // PAN-4292: a steer that cannot reach a running Claude Code turn is refused
  // outright — nothing delivered, nothing mailed.
  if (options.steer && !outcome.delivered && !outcome.queuedToMail) {
    return { kind: 'steer-refused', reason: outcome.reason ?? 'steer is not available for this agent' };
  }
  // PAN-4383: a delivered operator message answers the agent's open `pan ask` decision. PAN-6286: only the operator's.
  if (outcome.delivered && options.from.closesDecision) closeOpenDecisionOnOperatorMessage(id, message, 'dashboard-message');
  const steerDegraded = options.steer && outcome.delivered && outcome.reason ? { steerDegraded: outcome.reason } : {};
  return { kind: 'sent', body: isRemote ? { success: true, remote: true, ...steerDegraded } : { success: true, ...steerDegraded } };
}

function senderRefusedResponse(reason: string) {
  return jsonResponse({ error: reason, code: 'sender-refused', deliveryUnknown: false, retryable: false }, { status: 403 });
}

export async function handleAgentMessage(
  id: string,
  message: string,
  confirmation: ComposerCommandConfirmationInput | undefined,
  options: AgentMessageOptions,
) {
  try {
    if (isComposerCommandMessage(message)) {
      let agentState;
      try {
        agentState = getAgentState(id);
      } catch {
        return jsonResponse({
          error: `Failed to resolve agent target: ${id}`,
          code: 'agent-resolution-failed',
        }, { status: 503 });
      }
      if (!agentState) {
        return jsonResponse({
          error: `Agent not found: ${id}`,
          code: 'agent-not-found',
        }, { status: 404 });
      }
      if (!agentState.harness) {
        return jsonResponse({
          error: `Agent harness could not be resolved: ${id}`,
          code: 'agent-harness-unresolved',
        }, { status: 503 });
      }
      const result = await handleComposerCommandMessage({
        message,
        confirmation,
        authorize: options.authorizeComposerCommand,
        target: {
          kind: 'agent',
          id,
          harness: agentState.harness,
          cwd: agentState.workspace,
          issueId: agentState.issueId,
        },
      });
      if (result !== null) {
        return jsonResponse(result, { status: composerCommandResultHttpStatus(result) });
      }
    }
  } catch (error) {
    if (error instanceof ComposerCommandConfirmationError) {
      return jsonResponse({
        error: error.message,
        code: error.code,
      }, { status: 422 });
    }
    // PAN-6231: a refused composer command is not run and is not delivered as text.
    if (error instanceof ComposerCommandRefusedError) {
      return jsonResponse({ error: error.message, code: error.code }, { status: 403 });
    }
    if (!(error instanceof ComposerCommandParseError)) throw error;
    const status = error.code === 'unknown-command' ? 404 : error.code === 'unknown-flag' ? 422 : 400;
    return jsonResponse({
      error: error.message,
      code: error.code,
      token: error.token,
      expected: error.expected,
    }, { status });
  }

  const sent = await sendAgentMessage(id, message, options);
  if (sent.kind === 'sender-refused') return senderRefusedResponse(sent.reason);
  if (sent.kind === 'steer-refused') {
    return jsonResponse({
      error: sent.reason,
      code: 'steer-unsupported',
      deliveryUnknown: false,
      retryable: false,
    }, { status: 422 });
  }
  if (sent.kind === 'refused') {
    return jsonResponse({
      error: sent.refusal.reason,
      code: 'input-target-not-main',
      inputTarget: sent.refusal.inputTarget,
      deliveryUnknown: false,
      retryable: true,
    }, { status: 409 });
  }
  return jsonResponse(sent.body);
}

export function validateAgentMessageOrigin(request: HttpServerRequest.HttpServerRequest) {
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) {
    return {
      ok: false as const,
      response: jsonResponse({ ok: false, error: originCheck.error }, { status: 403 }),
    };
  }
  return { ok: true as const };
}

function postAgentMessageLikeRoute(path: `/${string}`) {
  return HttpRouter.add(
    'POST',
    path,
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateAgentMessageOrigin(request);
      if (!originCheck.ok) return originCheck.response;
      const from = messageCallerForRequest(request);
      if (!from.ok) return from.response;

      const params = yield* HttpRouter.params;
      const id = params['id'] ?? '';
      const body = yield* readJsonBody;

      const { message, deliverAs } = body as any;
      if (!message) {
        return jsonResponse({ error: 'Message required' }, { status: 400 });
      }

      const response = yield* Effect.promise(() => handleAgentMessage(
        id,
        message,
        composerCommandConfirmationFromBody(body as Record<string, unknown>),
        {
          from: from.caller,
          ...(deliverAs === 'steer' ? { steer: true } : {}),
          authorizeComposerCommand: composerCommandAuthorizerForRequest(request),
        },
      ));
      noteMessageOfPerson(resolveRequestCredential(request), response.status);
      return response;
    })),
  );
}

// ─── Route: POST /api/agents/:id/message ─────────────────────────────────────

export const postAgentMessageRoute = postAgentMessageLikeRoute('/api/agents/:id/message');

// ─── Route: POST /api/agents/:id/tell ────────────────────────────────────────

export const postAgentTellRoute = postAgentMessageLikeRoute('/api/agents/:id/tell');

// ─── Route: POST /api/agents/:id/poke ────────────────────────────────────────

export const postAgentPokeRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/poke',
  httpHandler(Effect.gen(function* () {
    const from = messageCallerForRequest(yield* HttpServerRequest.HttpServerRequest);
    if (!from.ok) return from.response;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;

    const { message } = body as any;
    const defaultPokeMessage =
      "You seem to have been inactive for a while. If you're stuck:\n" +
      '1. Check your current xBRIEF task with `pan task show <issue> <item-id>`\n' +
      '2. Try an alternative approach if blocked\n' +
      '3. Ask for help if needed\n\n' +
      "What's your current status?";
    const pokeMsg = message || defaultPokeMessage;
    const outcome = yield* Effect.promise(() => messageAgent(id, pokeMsg, 'internal', { sender: from.caller.sender }));
    if (outcome.senderRefusal) return senderRefusedResponse(outcome.senderRefusal);
    return jsonResponse({ success: true, message: 'Agent poked successfully' });
  })),
);
