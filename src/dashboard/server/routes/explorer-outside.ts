/**
 * PAN-7858: the permission to open a file outside of the home folder and the projects.
 *
 *   GET    /api/explorer/outside?path=<abs> | ?root=<rootId>&path=<rel>   → OutsideFileState
 *   POST   /api/explorer/outside/open     { path, identity }              → the new state
 *   POST   /api/explorer/outside/folders  { path, folder }                → the new state
 *   GET    /api/explorer/outside/folders                                  → { folders }
 *   DELETE /api/explorer/outside/folders?path=<folder>                    → { folders }
 *
 * A POST carries back what the page showed. When that is no longer true, or the file may not be
 * shown at all, the answer is 409 `{ error: 'changed', state }` and nothing is stored. Only a
 * person's credential changes a permission: any other one, the internal token included, gets 403
 * `person-only`, because agents hold those. All five routes need the `admin` scope, which a phone
 * app does not hold. The files themselves are read through `services/explorer/outside.ts` and
 * `services/file-at-path.ts`.
 */
import { join } from 'node:path';

import type { OutsideFileState, OutsideFolders } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { listOutsideFolders, removeOutsideFolder } from '../../../lib/overdeck/outside-folders.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { explorerError } from '../services/explorer/errors.js';
import { explorerErrorResponse } from '../services/explorer/http-errors.js';
import { isOutsideRoot } from '../services/explorer/outside.js';
import { resolveExplorerRoot } from '../services/explorer/roots.js';
import { allowFileOnce, allowFolder, describeOutsideFile, outsidePath, type AllowResult } from '../services/outside-files.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { parseObject } from './project-personal.js';

type Request = HttpServerRequest.HttpServerRequest;
type Response = HttpServerResponse.HttpServerResponse;

const isPerson = (request: Request): boolean => isPersonCredential(resolveRequestCredential(request));

function refuseUnlessPerson(request: Request): Response | null {
  const unsafe = rejectUnsafeDashboardMutationRequest(request);
  if (unsafe) return unsafe;
  if (isPerson(request)) return null;
  return jsonResponse({ error: 'person-only', message: 'Only a person allows a file outside of the projects, in the dashboard.' }, { status: 403 });
}

const query = (request: Request): URLSearchParams => new URL(request.url, 'http://localhost').searchParams;

/** The absolute path of a link in the Files pane; it can lead out of its root, which is why it is asked about. */
async function pathInRoot(rootId: string, path: string): Promise<string> {
  const refused = () => explorerError('PATH_OUTSIDE_ROOT', `${JSON.stringify(path)} is not a path in ${JSON.stringify(rootId)}`);
  if (isOutsideRoot(rootId)) {
    const absolute = outsidePath(rootId, path);
    if (absolute === null) throw refused();
    return absolute;
  }
  if (/[\\\0]/.test(path) || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) throw refused();
  return join((await resolveExplorerRoot(rootId)).absPath, path);
}

async function describe(request: Request): Promise<Response> {
  const unauthorized = rejectUnauthorizedDashboardRequest(request);
  if (unauthorized) return unauthorized;
  const params = query(request);
  const path = params.get('path');
  const root = params.get('root');
  if (!path) return jsonResponse({ error: 'path is required' }, { status: 400 });
  try {
    const state = await describeOutsideFile(root ? await pathInRoot(root, path) : path);
    return jsonResponse({ ...state, mayAllow: isPerson(request) } satisfies OutsideFileState);
  } catch (error) {
    return explorerErrorResponse(error);
  }
}

/** One click of a person: `path` and the value of `field` are what the page showed. */
async function allow(
  text: string,
  field: 'identity' | 'folder',
  act: (path: string, shown: string) => Promise<AllowResult>,
): Promise<Response> {
  const body = parseObject(text);
  const path = body['path'];
  const shown = body[field];
  if (typeof path !== 'string' || typeof shown !== 'string') return jsonResponse({ error: `path and ${field} are required` }, { status: 400 });
  try {
    const result = await act(path, shown);
    const state: OutsideFileState = { ...result.state, mayAllow: true };
    return result.ok ? jsonResponse(state) : jsonResponse({ error: 'changed', state }, { status: 409 });
  } catch (error) {
    return explorerErrorResponse(error);
  }
}

const folders = (): Response => jsonResponse({ folders: listOutsideFolders() } satisfies OutsideFolders);

const describeRoute = HttpRouter.add('GET', '/api/explorer/outside', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* Effect.promise(() => describe(request));
})));

const openRoute = HttpRouter.add('POST', '/api/explorer/outside/open', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refused = refuseUnlessPerson(request);
  if (refused) return refused;
  const text = yield* request.text;
  return yield* Effect.promise(() => allow(text, 'identity', allowFileOnce));
})));

const allowFolderRoute = HttpRouter.add('POST', '/api/explorer/outside/folders', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refused = refuseUnlessPerson(request);
  if (refused) return refused;
  const text = yield* request.text;
  return yield* Effect.promise(() => allow(text, 'folder', allowFolder));
})));

const foldersRoute = HttpRouter.add('GET', '/api/explorer/outside/folders', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return rejectUnauthorizedDashboardRequest(request) ?? folders();
})));

const removeFolderRoute = HttpRouter.add('DELETE', '/api/explorer/outside/folders', httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refused = refuseUnlessPerson(request);
  if (refused) return refused;
  const path = query(request).get('path');
  if (!path) return jsonResponse({ error: 'path is required' }, { status: 400 });
  removeOutsideFolder(path);
  return folders();
})));

export const explorerOutsideRouteLayer = Layer.mergeAll(describeRoute, openRoute, allowFolderRoute, foldersRoute, removeFolderRoute);
