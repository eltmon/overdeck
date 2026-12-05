/**
 * PAN-6057 WI-31: `POST /api/conversations/:name/compact-and-send` (`operate`).
 *
 * Body `{ message: string }`. For an idle Claude Code conversation: 202, then
 * `/compact` and, once the compact boundary moves (or after 10 minutes), the
 * message — see `lib/overdeck/conversation-compact-send.ts`. 400 for another
 * harness or an empty message, 404 unknown, 422 ended, 409 working.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { getAgentRuntimeStateSync } from '../../../lib/agents.js';
import { startCompactAndSend, type CompactAndSendDeps } from '../../../lib/overdeck/conversation-compact-send.js';
import { handleConversationMessage } from '../../../lib/overdeck/conversation-message.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { decodeDoorResponse } from '../../../lib/overdeck/scheduled-message-delivery.js';
import { jsonResponse } from '../http-helpers.js';
import { findLastCompactBoundary } from '../services/conversation/compact-boundary.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

const defaultDeps: CompactAndSendDeps = {
  getConversation: getConversationByName,
  isWorking: async (conv) => getAgentRuntimeStateSync(conv.tmuxSession)?.state === 'active',
  boundaryOffset: async (conv) => {
    const file = await resolveSessionFile(conv);
    return file ? findLastCompactBoundary(file) : null;
  },
  sendMessage: async (name, text) => {
    const { status, body } = decodeDoorResponse(
      await handleConversationMessage(name, { message: text }, { resolveSessionFile, generateAiTitle: async () => {} }),
    );
    if (status >= 200 && status < 300) return { ok: true };
    const error = (body as { error?: unknown } | null)?.error;
    return { ok: false, error: typeof error === 'string' ? error : `status ${status}` };
  },
  recordTimeout: (conv, reason) => emitActivityEntry({
    source: 'dashboard',
    level: 'warn',
    message: `Compact and send for "${conv.title || conv.name}": ${reason}; the message was sent anyway`,
    link: `/conv/${encodeURIComponent(conv.name)}`,
  }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export function makeConversationCompactSendRouteLayer(deps: CompactAndSendDeps = defaultDeps) {
  return HttpRouter.add(
    'POST',
    '/api/conversations/:name/compact-and-send',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
      const name = (yield* HttpRouter.params)['name'] ?? '';
      const text = yield* request.text;
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(text || '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: 'Body must be JSON' }, { status: 400 });
      }
      const result = yield* Effect.promise(() => startCompactAndSend(name, body, deps));
      return jsonResponse(result.body, { status: result.status });
    })),
  );
}

export const conversationCompactSendRouteLayer = makeConversationCompactSendRouteLayer();
