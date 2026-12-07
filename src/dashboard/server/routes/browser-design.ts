/**
 * Design Mode's routes (PAN-6040, WI-16, PRD §5.5, NFR-3). Every route needs the `admin` scope
 * (route-scopes.ts); mutations pass the dashboard mutation guard first.
 *
 *   POST   /api/browser/tabs/:tabId/design/capture           PNG of overlay selection ids, or the clean viewport
 *   GET    /api/browser/tabs/:tabId/notes                    the tab's notes, oldest first
 *   POST   /api/browser/tabs/:tabId/notes                    multipart: `note` (BrowserNoteCreate JSON), optional `markup` PNG
 *   DELETE /api/browser/tabs/:tabId/notes                    deletes every note of the tab
 *   DELETE /api/browser/tabs/:tabId/notes/:noteId            deletes one note
 *   GET    /api/browser/tabs/:tabId/notes/:noteId/screenshot the note's PNG
 *   POST   /api/browser/tabs/:tabId/note-images              multipart: one pasted image
 *   POST   /api/browser/tabs/:tabId/notes/prepare            JSON BrowserNotesPrepareRequest: copies the notes' files to the
 *                                                            send target's folder (PAN-6041, PRD §5.2)
 *
 * Captures and note creation run on the tab's `system` lane (after queued viewer input). Crops are
 * taken only of overlay selection ids, never of a rect the client sends. Note reads and deletes
 * need the tab to exist, not to be live: notes outlive an unloaded page.
 */
import { readFile } from 'node:fs/promises';

import { BROWSER_DESIGN_LIMITS, BrowserNoteCreate, BrowserNotesPrepareRequest } from '@overdeck/contracts';
import { Data, Effect, Layer, Option, Schema, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import * as Multipart from 'effect/unstable/http/Multipart';

import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { DesignSelectionGoneError } from '../../../lib/browser/design/element-capture.js';
import {
  DeliveryTargetNotFoundError,
  isRemoteAgent,
  type NoteDeliveryDeps,
  NotesGoneError,
  prepareNotesForDelivery,
  TooManyNoteFilesError,
} from '../../../lib/browser/design/note-delivery.js';
import { listNotes, NOTE_IMAGE_EXTENSIONS } from '../../../lib/browser/design/note-store.js';
import { addNoteImage, clearTabNotes, createNote, deleteTabNote, DesignInactiveError, NotesFullError } from '../../../lib/browser/design/notes.js';
import { captureViewport, cropSelection, DesignScreenshotError } from '../../../lib/browser/design/screenshot.js';
import type { ServerTab } from '../../../lib/browser/host-types.js';
import {
  BrowserOperationError,
  BrowserTabNotFoundError,
  BrowserTabNotLiveError,
  BrowserUnavailableError,
  ServerBrowser,
} from '../../../lib/browser/server-browser.js';
import { draftAttachmentDirName } from '../../../lib/overdeck/conversation-drafts.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { jsonResponse } from '../http-helpers.js';
import { ensureConversationAttachmentDir } from '../services/conversation-attachments.js';
import { browserErrorResponse } from './browser.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const decodeNoteCreate = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserNoteCreate));
const decodePrepareRequest = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserNotesPrepareRequest));

const MULTIPART_ALLOWANCE_BYTES = 1024 * 1024;
const NOTE_FIELD_MAX_BYTES = 256 * 1024;

const badRequest = (message: string) => jsonResponse({ error: 'bad_request', message }, { status: 400 });
const tooLarge = (maxBytes: number) => jsonResponse({ error: 'upload_too_large', maxBytes }, { status: 413 });
const png = (bytes: Uint8Array) => HttpServerResponse.uint8Array(bytes, { status: 200, contentType: 'image/png' });

/** A rejected promise from Design Mode work, carried to {@link designErrorResponse}. */
class DesignRouteFailure extends Data.TaggedError('DesignRouteFailure')<{ readonly cause: unknown }> {}

/** Maps a Design Mode or host failure to its HTTP answer. */
function designErrorResponse(failure: unknown, tabId: string) {
  const error = failure instanceof DesignRouteFailure ? failure.cause : failure;
  if (error instanceof DesignInactiveError) return jsonResponse({ error: 'design_inactive', message: error.message }, { status: 409 });
  if (error instanceof DesignSelectionGoneError) return jsonResponse({ error: 'selection_gone', message: error.message }, { status: 409 });
  if (error instanceof NotesFullError) return jsonResponse({ error: 'notes_full', message: error.message }, { status: 409 });
  if (error instanceof NotesGoneError) return jsonResponse({ error: 'notes_gone', message: error.message }, { status: 409 });
  if (error instanceof TooManyNoteFilesError) return jsonResponse({ error: 'too_many_files', message: error.message }, { status: 409 });
  if (error instanceof DeliveryTargetNotFoundError) {
    return jsonResponse({ error: error.code, message: error.message }, { status: error.code === 'bad_request' ? 400 : 404 });
  }
  if (error instanceof DesignScreenshotError) return jsonResponse({ error: 'capture_failed', message: error.message }, { status: 503 });
  if (error instanceof BrowserTabNotLiveError) return jsonResponse({ error: 'tab_not_live', message: error.message }, { status: 409 });
  if (error instanceof BrowserTabNotFoundError) return jsonResponse({ error: 'tab_not_found', tabId }, { status: 404 });
  if (error instanceof BrowserUnavailableError || error instanceof BrowserOperationError) return browserErrorResponse(error);
  return jsonResponse({ error: 'browser_operation_failed', message: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

const params = Effect.map(HttpRouter.params, (all) => ({ tabId: all['tabId'] ?? '', noteId: all['noteId'] ?? '' }));

const guard = (contentType?: string) =>
  Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
    rejectUnsafeDashboardMutationRequest(request, contentType ? { contentType } : undefined),
  );

/** Runs `work` on the live tab's `system` lane and maps every failure to its HTTP answer. */
const onLiveTab = (tabId: string, work: (tab: ServerTab) => Promise<HttpServerResponse.HttpServerResponse>) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    return yield* browser
      .withTab(tabId, (tab) => Effect.tryPromise({ try: () => work(tab), catch: (cause) => new DesignRouteFailure({ cause }) }), { lane: 'system' })
      .pipe(Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))));
  });

/** The live tab when there is one, else undefined; fails only when the tab does not exist. */
const optionalLiveTab = (tabId: string) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    return yield* browser.withTab(tabId, (tab) => Effect.succeed<ServerTab | undefined>(tab), { lane: 'observe' }).pipe(
      Effect.catch((error: unknown) =>
        error instanceof BrowserTabNotLiveError ? Effect.succeed<ServerTab | undefined>(undefined) : Effect.fail(error),
      ),
    );
  });

interface ReceivedFile {
  readonly key: string;
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

class PartTooLarge extends Data.TaggedError('PartTooLarge')<{}> {}

/** Reads a small multipart body into memory with exact per-file limits. */
const readMultipart = (request: HttpServerRequest.HttpServerRequest, maxFileBytes: number) =>
  Effect.gen(function* () {
    const fields = new Map<string, string>();
    const files: ReceivedFile[] = [];
    yield* request.multipartStream.pipe(
      Stream.runForEach((part) => {
        if (Multipart.isField(part)) {
          if (part.value.length > NOTE_FIELD_MAX_BYTES) return Effect.fail(new PartTooLarge());
          fields.set(part.key, part.value);
          return Effect.void;
        }
        if (!Multipart.isFile(part)) return Effect.void;
        if (files.length >= 1 + BROWSER_DESIGN_LIMITS.maxNoteImages) return Effect.fail(new PartTooLarge());
        const chunks: Uint8Array[] = [];
        let size = 0;
        return Stream.runForEach(part.content, (chunk) => {
          size += chunk.byteLength;
          if (size > maxFileBytes) return Effect.fail(new PartTooLarge());
          chunks.push(chunk);
          return Effect.void;
        }).pipe(
          Effect.map(() => {
            files.push({ key: part.key, name: part.name, contentType: part.contentType, bytes: Buffer.concat(chunks) });
          }),
        );
      }),
      Effect.provideContext(
        Multipart.limitsServices({ maxFileSize: maxFileBytes + MULTIPART_ALLOWANCE_BYTES, maxTotalSize: maxFileBytes * 2 + MULTIPART_ALLOWANCE_BYTES }),
      ),
    );
    return { fields, files };
  });

/** A multipart failure as its HTTP answer: 413 when a part is too large, else 400. */
const multipartFailure = (error: unknown, maxBytes: number) =>
  error instanceof PartTooLarge ||
  (error instanceof Multipart.MultipartError && ['TooManyParts', 'FileTooLarge', 'BodyTooLarge'].includes(error.reason._tag))
    ? tooLarge(maxBytes)
    : badRequest('The upload is not a valid multipart form.');

const captureRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/design/capture',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard();
    if (rejection) return rejection;
    const { tabId } = yield* params;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const text = yield* request.text;
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text || '{}');
      if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
    } catch {
      return badRequest('The body must be JSON.');
    }
    const ids = body.ids;
    const elements =
      body.target === 'elements' &&
      Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= BROWSER_DESIGN_LIMITS.maxSelectedElements &&
      ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128);
    if (!elements && body.target !== 'viewport') {
      return badRequest("target must be { target: 'elements', ids: string[] (1–32) } or { target: 'viewport' }.");
    }
    return yield* onLiveTab(tabId, async (tab) => {
      if (!tab.design?.active) throw new DesignInactiveError();
      if (!elements) return png((await captureViewport(tab)).png);
      const shot = await cropSelection(tab, ids as string[]);
      if (!shot) throw new DesignSelectionGoneError({ id: (ids as string[])[0] ?? '' });
      return png(shot.png);
    });
  })),
);

const listNotesRoute = HttpRouter.add(
  'GET',
  '/api/browser/tabs/:tabId/notes',
  httpHandler(Effect.gen(function* () {
    const { tabId } = yield* params;
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap(() => Effect.promise(() => listNotes(tabId))),
      Effect.map((notes) => jsonResponse({ notes })),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

const createNoteRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/notes',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard('multipart/form-data');
    if (rejection) return rejection;
    const { tabId } = yield* params;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const received = yield* readMultipart(request, BROWSER_DESIGN_LIMITS.markupMaxBytes).pipe(Effect.result);
    if (received._tag === 'Failure') return multipartFailure(received.failure, BROWSER_DESIGN_LIMITS.markupMaxBytes);
    const input = decodeNoteCreate(received.success.fields.get('note') ?? '');
    if (Option.isNone(input)) return badRequest('note must be a BrowserNoteCreate JSON field.');
    const markup = received.success.files.find((file) => file.key === 'markup');
    if (markup && markup.contentType !== 'image/png') return badRequest('markup must be an image/png file.');
    return yield* onLiveTab(tabId, async (tab) =>
      jsonResponse(await createNote(tab, input.value, markup ? Buffer.from(markup.bytes) : null), { status: 201 }),
    );
  })),
);

const clearNotesRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/tabs/:tabId/notes',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard();
    if (rejection) return rejection;
    const { tabId } = yield* params;
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap((tab) => Effect.promise(() => clearTabNotes(tab, tabId))),
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

const deleteNoteRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/tabs/:tabId/notes/:noteId',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard();
    if (rejection) return rejection;
    const { tabId, noteId } = yield* params;
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap((tab) => Effect.promise(() => deleteTabNote(tab, tabId, noteId))),
      Effect.map((deleted) =>
        deleted ? HttpServerResponse.empty({ status: 204 }) : jsonResponse({ error: 'note_not_found', noteId }, { status: 404 }),
      ),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

const screenshotRoute = HttpRouter.add(
  'GET',
  '/api/browser/tabs/:tabId/notes/:noteId/screenshot',
  httpHandler(Effect.gen(function* () {
    const { tabId, noteId } = yield* params;
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap(() => Effect.promise(() => listNotes(tabId))),
      Effect.flatMap((notes) => {
        const path = notes.find((note) => note.id === noteId)?.screenshot?.path;
        if (!path) return Effect.succeed(jsonResponse({ error: 'note_not_found', noteId }, { status: 404 }));
        return Effect.tryPromise({ try: () => readFile(path), catch: (cause) => new DesignRouteFailure({ cause }) }).pipe(
          Effect.map((bytes) => png(bytes)),
          Effect.catch(() => Effect.succeed(jsonResponse({ error: 'note_not_found', noteId }, { status: 404 }))),
        );
      }),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

const noteImageRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/note-images',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard('multipart/form-data');
    if (rejection) return rejection;
    const { tabId } = yield* params;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const received = yield* readMultipart(request, BROWSER_DESIGN_LIMITS.noteImageMaxBytes).pipe(Effect.result);
    if (received._tag === 'Failure') return multipartFailure(received.failure, BROWSER_DESIGN_LIMITS.noteImageMaxBytes);
    const [file, ...extra] = received.success.files;
    if (!file || extra.length > 0) return badRequest('Send exactly one image file.');
    if (!NOTE_IMAGE_EXTENSIONS[file.contentType]) return badRequest('The image must be PNG, JPEG, GIF or WebP.');
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap(() => Effect.promise(() => addNoteImage(tabId, file.bytes, file.name || 'image', file.contentType))),
      Effect.map((image) => jsonResponse(image, { status: 201 })),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

const noteDeliveryDeps: NoteDeliveryDeps = {
  listNotes: (tabId) => listNotes(tabId),
  conversationExists: (name) => getConversationByName(name) !== null,
  agentExists: (agentId) => getAgentState(agentId) !== null,
  conversationAttachmentDir: (name) => ensureConversationAttachmentDir(name),
  draftAttachmentDir: (draftId) => ensureConversationAttachmentDir(draftAttachmentDirName(draftId)),
  isRemoteAgent,
  now: () => Date.now(),
};

const prepareNotesRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/notes/prepare',
  httpHandler(Effect.gen(function* () {
    const rejection = yield* guard();
    if (rejection) return rejection;
    const { tabId } = yield* params;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const input = decodePrepareRequest(yield* request.text);
    if (Option.isNone(input)) {
      return badRequest('The body must be { noteIds: string[] (1–400), target: conversation | draft | agent }.');
    }
    return yield* optionalLiveTab(tabId).pipe(
      Effect.flatMap(() =>
        Effect.tryPromise({
          try: () => prepareNotesForDelivery(tabId, input.value, noteDeliveryDeps),
          catch: (cause) => new DesignRouteFailure({ cause }),
        }),
      ),
      Effect.map((prepared) => jsonResponse(prepared)),
      Effect.catch((error: unknown) => Effect.succeed(designErrorResponse(error, tabId))),
    );
  })),
);

export const browserDesignRouteLayer = Layer.mergeAll(
  captureRoute,
  listNotesRoute,
  createNoteRoute,
  clearNotesRoute,
  deleteNoteRoute,
  screenshotRoute,
  noteImageRoute,
  prepareNotesRoute,
);
