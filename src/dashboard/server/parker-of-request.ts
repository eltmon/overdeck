/**
 * Who parks or unparks an issue (PAN-8472): a person when the request speaks for
 * the operator or a teammate and names no agent, else that agent. An agent's
 * conversation calls with the internal token, which alone looks like the
 * operator, so `pan parked` names itself in `agentId`.
 */
import type { HttpServerRequest } from 'effect/http';

import type { Parker } from '../../lib/backlog/parked-list.js';
import { isOperatorSender } from '../../lib/terminal-backends/prompt-guard.js';
import type { jsonResponse } from './http-helpers.js';
import { messageCallerForRequest } from './message-caller.js';

export function parkerForRequest(
  request: HttpServerRequest.HttpServerRequest,
  agentId: unknown,
): { ok: true; by: Parker } | { ok: false; response: ReturnType<typeof jsonResponse> } {
  const from = messageCallerForRequest(request);
  if (!from.ok) return from;
  const named = typeof agentId === 'string' ? agentId.trim() : '';
  const { sender } = from.caller;
  if (!named && (isOperatorSender(sender) || sender.id.startsWith('member:'))) return { ok: true, by: { kind: 'person' } };
  return { ok: true, by: { kind: 'agent', name: named || sender.id } };
}
