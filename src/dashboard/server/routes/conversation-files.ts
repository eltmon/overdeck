/**
 * PAN-8318: the files of a thing, the folder that a conversation from the first screen works in.
 *
 * - `GET /api/conversations/:name/files` (`read:conversations`): a `ThingFiles`. No answer has a path in it.
 * - `POST /api/conversations/:name/files/open` (`operate`): opens the folder in the file manager, 204. Only a
 *   person who sits at this computer has it opened, and no agent does (both agent fences refuse it).
 *
 * The caller names the conversation, never a path. 404 for an unknown conversation or one that is no thing,
 * 409 when the folder is gone or cannot open on the caller's screen.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { thingOf, type ThingFile, type ThingFiles } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { thingFolderOf } from '../../../lib/overdeck/thing-folder.js';
import { isWithin } from '../../../lib/projects/path-containment.js';
import { jsonResponse } from '../http-helpers.js';
import { PanOpen } from '../services/open.js';
import { isHeadlessAuthHost } from './codex-auth.js';
import {
  isTrustedLocalCaller,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
} from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const MOST_FILES = 200;

interface Thing {
  /** The folder as the conversation's row names it. */
  readonly folder: string;
  readonly place: string[];
}

function thingOfConversation(name: string): Thing | null {
  const conv = getConversationByName(name);
  const folder = conv && thingFolderOf(conv);
  const thing = conv && thingOf(conv);
  return folder && thing ? { folder, place: [thing.parent, thing.name] } : null;
}

/** The real folder, or null when it is gone, or when a link to another place stands where it was. */
async function realFolderOf({ folder }: Thing): Promise<string | null> {
  try {
    const [real, parent] = await Promise.all([realpath(folder), realpath(dirname(folder))]);
    if (real === parent || !isWithin(parent, real)) return null;
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

async function filesIn(folder: string): Promise<ThingFile[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, folder: entry.isDirectory() }))
    .sort((a, b) => Number(a.folder) - Number(b.folder) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** As `placeOf` in `sign-in.ts`: what this computer opens reaches only a person who sits at it. */
const sitsHere = (request: HttpServerRequest.HttpServerRequest) => !isHeadlessAuthHost() && isTrustedLocalCaller(request);

const opensFor = (here: boolean) => Effect.gen(function* () {
  if (!here) return false;
  const opener = yield* PanOpen;
  return (yield* opener.getAvailableEditors()).includes('file-manager');
});

const notFound = () => jsonResponse({ error: 'This conversation has no files of its own' }, { status: 404 });

const subject = Effect.gen(function* () {
  return thingOfConversation((yield* HttpRouter.params)['name'] ?? '');
});

const getFiles = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnauthorizedDashboardRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  const folder = yield* Effect.promise(() => realFolderOf(thing));
  const files = folder ? yield* Effect.promise(() => filesIn(folder)) : [];
  const here = sitsHere(request);
  const body: ThingFiles = {
    place: thing.place,
    state: folder ? 'there' : 'gone',
    files: files.slice(0, MOST_FILES),
    more: Math.max(0, files.length - MOST_FILES),
    here,
    opens: yield* opensFor(here),
  };
  return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
}));

const postOpen = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnsafeDashboardMutationRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  if (!(yield* opensFor(sitsHere(request)))) return jsonResponse({ error: 'The folder cannot open on your screen' }, { status: 409 });
  if (!(yield* Effect.promise(() => realFolderOf(thing)))) return jsonResponse({ error: 'This folder is not there any more' }, { status: 409 });
  const opener = yield* PanOpen;
  yield* opener.openInEditor({ cwd: thing.folder, editor: 'file-manager' });
  return HttpServerResponse.empty({ status: 204 });
}));

export const conversationFilesRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/conversations/:name/files', getFiles),
  HttpRouter.add('POST', '/api/conversations/:name/files/open', postOpen),
);
