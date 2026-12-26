/**
 * PAN-7375 — one picture of a tool result, for a conversation and for an agent session:
 *
 *   GET /api/conversations/:name/tool-body/:toolUseId/pictures/:index        (?agentId=, ?seq=)
 *   GET /api/agents/:id/conversation/tool-body/:toolUseId/pictures/:index    (?subagentId=, ?seq=)
 *
 * The bytes come from the transcript, so the picture also shows when the file the agent read is gone.
 * `index` is the place in the row's `pictures`. Everything that is not a picture is 404.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { resolveConversationTranscript } from '../../../lib/overdeck/conversation-reads.js';
import { jsonResponse } from '../http-helpers.js';
import { conversationReadDependencies } from '../services/conversation-message-door.js';
import { toolBodyQuery } from '../services/conversation/codex-transcript-ranges.js';
import { readToolPicture } from '../services/conversation/tool-pictures.js';
import { agentTranscriptPath } from './agents/conversation.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

function safeDecode(value: string | undefined): string {
  try {
    return decodeURIComponent(value ?? '');
  } catch {
    return '';
  }
}

const pictureNotFound = () => jsonResponse({ error: 'Picture not found' }, { status: 404 });

async function pictureResponse(sessionFile: string | null, toolUseId: string, index: string, seq: number | undefined) {
  if (!sessionFile || !toolUseId || !/^\d+$/.test(index)) return pictureNotFound();
  const picture = await readToolPicture(sessionFile, { toolUseId, index: Number(index), seq });
  if (!picture) return pictureNotFound();
  return HttpServerResponse.uint8Array(picture.bytes, {
    contentType: picture.mediaType,
    headers: {
      'X-Content-Type-Options': 'nosniff',
      // Not immutable: some row ids are positions, which can name another record after a rewind.
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

const conversationPictureRoute = HttpRouter.add(
  'GET',
  '/api/conversations/:name/tool-body/:toolUseId/pictures/:index',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const { agentId, seq } = toolBodyQuery(request.url);
    return yield* Effect.promise(async () => {
      const target = await resolveConversationTranscript(safeDecode(params['name']), conversationReadDependencies, agentId);
      return pictureResponse(target.kind === 'found' ? target.sessionFile : null, safeDecode(params['toolUseId']), params['index'] ?? '', seq);
    });
  })),
);

const agentPictureRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/conversation/tool-body/:toolUseId/pictures/:index',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const { subagentId, seq } = toolBodyQuery(request.url);
    return yield* Effect.promise(async () =>
      pictureResponse(await agentTranscriptPath(safeDecode(params['id']), subagentId), safeDecode(params['toolUseId']), params['index'] ?? '', seq));
  })),
);

export const conversationToolPictureRoutes = Layer.mergeAll(conversationPictureRoute, agentPictureRoute);
