/**
 * PAN-6034: the multipart half of every attachment upload route —
 * `POST /api/conversations/:name/upload-image` and
 * `POST /api/conversation-drafts/:draftId/upload-image`. It checks the
 * origin and the per-client upload rate limit, parses the form within the
 * upload size limits and returns either a ready error response or the
 * uploaded file's temp path with its `filename` and `mimeType` fields.
 */
import { Effect } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import * as Multipart from 'effect/unstable/http/Multipart';
import { jsonResponse } from '../http-helpers.js';
import {
  checkConversationUploadRateLimit,
  MAX_UPLOAD_BYTES,
  resolveConversationUploadClientIp,
} from '../../../lib/overdeck/conversation-message.js';
import { getHeaderFromMap, validateOrigin, type HeaderMap } from './origin-validation.js';

export type AttachmentUploadRequest =
  | { readonly ok: true; readonly filename: string; readonly mimeType: string; readonly filePath: string }
  | { readonly ok: false; readonly response: ReturnType<typeof jsonResponse> };

function firstField(field: string | string[] | undefined): string | undefined {
  return Array.isArray(field) ? field[0] : field;
}

export const readAttachmentUploadRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const reject = (error: string, status: number): AttachmentUploadRequest => ({
    ok: false,
    response: jsonResponse({ error }, { status }),
  });
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) return reject(originCheck.error, 403);
  const remoteAddress = resolveConversationUploadClientIp(
    request.remoteAddress,
    getHeaderFromMap(request.headers as HeaderMap, 'x-forwarded-for'),
  );
  if (!checkConversationUploadRateLimit(remoteAddress)) return reject('Rate limit exceeded', 429);
  const multipart = yield* Effect.provideContext(
    request.multipart,
    Multipart.limitsServices({
      maxFileSize: MAX_UPLOAD_BYTES,
      maxTotalSize: MAX_UPLOAD_BYTES,
      maxParts: 3,
      maxFieldSize: 1024,
      // The default takes an application/json part for a field, also one with a filename: a .json file got lost.
      fieldMimeTypes: [],
    }),
  );
  const file = (multipart['file'] as Multipart.PersistedFile[] | undefined)?.[0];
  const filename = firstField(multipart['filename'] as string | string[] | undefined);
  const mimeType = firstField(multipart['mimeType'] as string | string[] | undefined);
  if (typeof filename !== 'string') return reject('filename is required', 400);
  if (typeof mimeType !== 'string') return reject('mimeType is required', 400);
  if (!file || !file.path) return reject('file is required', 400);
  return { ok: true, filename, mimeType, filePath: file.path } as AttachmentUploadRequest;
});
