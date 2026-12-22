/**
 * `POST /api/browser/tabs/:tabId/drop/:dropId` (PAN-6039 WI-16, D-19, FR-17): the files of a drop
 * the stream started with `dropStart`. Multipart, at most 20 files and 100 MiB in all, streamed
 * to `~/.overdeck/browser/staging/drop-<uuid>/` (a folder no isolated agent can write, each file
 * created exclusively; PAN-6257) with P2's upload streaming, then dropped on the page at the
 * ticket's point (tab-drop.ts). No path comes from the client: each file keeps only its base
 * name, in a folder of its own. `admin`; the mutation guard runs first.
 *
 * 204 dropped; 404 tab_not_found; 409 drop_gone (unknown, used, expired, or superseded by a
 * control handoff); 413 drop_too_large; 400 bad_request (not a multipart form, or no file).
 */
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { BROWSER_DROP_MAX_BYTES, BROWSER_DROP_MAX_FILES } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import * as Multipart from 'effect/unstable/http/Multipart';

import { safeFileName } from '../../../lib/browser/tab-downloads.js';
import { dropFiles, takeDropTicket } from '../../../lib/browser/tab-drop.js';
import { makeStagingDir, newStagingDirPath } from '../../../lib/browser/upload-staging.js';
import { jsonResponse } from '../http-helpers.js';
import { streamFilesToDir, TOO_LARGE } from './browser-stream.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

/** Drop limits; tests lower them. */
export const browserDropLimits = {
  maxFiles: BROWSER_DROP_MAX_FILES,
  maxFileBytes: BROWSER_DROP_MAX_BYTES,
  maxTotalBytes: BROWSER_DROP_MAX_BYTES,
};

const dropRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/drop/:dropId',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejection = rejectUnsafeDashboardMutationRequest(request, { contentType: 'multipart/form-data' });
    if (rejection) return rejection;
    const params = yield* HttpRouter.params;
    const tabId = params['tabId'] ?? '';
    const taken = takeDropTicket(tabId, params['dropId'] ?? '');
    if (taken === 'tab_not_found') return jsonResponse({ error: 'tab_not_found', tabId }, { status: 404 });
    if (taken === 'drop_gone') {
      return jsonResponse({ error: 'drop_gone', message: 'The drop expired or control moved. Drop the files again.' }, { status: 409 });
    }
    const dir = newStagingDirPath('drop');
    yield* Effect.promise(() => makeStagingDir(dir));
    return yield* streamFilesToDir(request, dir, { ...browserDropLimits }).pipe(
      Effect.flatMap((received) =>
        Effect.promise(async () => {
          if (received.length === 0) {
            await rm(dir, { recursive: true, force: true });
            return jsonResponse({ error: 'bad_request', message: 'The drop has no file.' }, { status: 400 });
          }
          // The page sees each file's base name: give every file a folder of its own.
          const paths = await Promise.all(
            received.map(async (file, index) => {
              const folder = join(dir, `${index}.d`);
              await mkdir(folder);
              const path = join(folder, safeFileName(file.name));
              await rename(file.path, path);
              return path;
            }),
          );
          await dropFiles(taken.tab, taken.ticket, paths, dir);
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
      Effect.catch((error) =>
        Effect.promise(async () => {
          await rm(dir, { recursive: true, force: true });
          if (error instanceof Multipart.MultipartError) {
            return TOO_LARGE.has(error.reason._tag)
              ? jsonResponse({ error: 'drop_too_large', maxFiles: browserDropLimits.maxFiles, maxBytes: browserDropLimits.maxTotalBytes }, { status: 413 })
              : jsonResponse({ error: 'bad_request', message: 'The drop is not a valid multipart form.' }, { status: 400 });
          }
          return jsonResponse({ error: 'browser_error', message: String(error) }, { status: 500 });
        }),
      ),
    );
  }),
);

export const browserDropRouteLayer = Layer.mergeAll(dropRoute);
