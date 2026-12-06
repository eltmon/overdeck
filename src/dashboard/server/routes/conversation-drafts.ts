/**
 * PAN-6034: attachments for Home's unsent composer draft —
 * POST /api/conversation-drafts/:draftId/upload-image and
 * POST /api/conversation-drafts/:draftId/delete-image. Uploads start before the
 * conversation exists and land in `conversation-attachments/draft-<draftId>/`.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { isValidDraftId } from '../../../lib/overdeck/conversation-drafts.js';
import { handleDraftImageDelete, handleDraftImageUploadFile } from '../../../lib/overdeck/conversation-message.js';
import { readAttachmentUploadRequest } from './attachment-upload.js';
import { validateOrigin } from './origin-validation.js';

const invalidDraftId = () => jsonResponse({ error: 'Invalid draftId' }, { status: 400 });

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {} as Record<string, unknown>;
  }
});

function internalError(action: string, error: unknown): ReturnType<typeof jsonResponse> {
  const msg = error instanceof Error ? error.message : String(error);
  console.error(`[conversation-drafts] ${action} failed:`, msg);
  return jsonResponse({ error: 'Internal server error' }, { status: 500 });
}

const postDraftUploadImageRoute = HttpRouter.add(
  'POST',
  '/api/conversation-drafts/:draftId/upload-image',
  Effect.gen(function* () {
    const draftId = (yield* HttpRouter.params)['draftId'] ?? '';
    // Refuse a bad id before the form is parsed and written to a temp file.
    if (!isValidDraftId(draftId)) return invalidDraftId();
    const upload = yield* readAttachmentUploadRequest;
    if (!upload.ok) return upload.response;
    return yield* Effect.promise(async () => {
      try {
        return await handleDraftImageUploadFile(draftId, upload.filename, upload.filePath, upload.mimeType);
      } catch (error: unknown) {
        return internalError('upload image', error);
      }
    });
  }),
);

const postDraftDeleteImageRoute = HttpRouter.add(
  'POST',
  '/api/conversation-drafts/:draftId/delete-image',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const draftId = (yield* HttpRouter.params)['draftId'] ?? '';
    const body = yield* readJsonBody;
    return yield* Effect.promise(async () => {
      try {
        return await handleDraftImageDelete(draftId, body);
      } catch (error: unknown) {
        return internalError('delete image', error);
      }
    });
  }),
);

export const conversationDraftsRouteLayer = Layer.mergeAll(postDraftUploadImageRoute, postDraftDeleteImageRoute);
