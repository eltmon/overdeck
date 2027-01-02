/**
 * PAN-8319: the result of a simple thing, the page that the AI made in its folder.
 *
 * - `GET /api/conversations/:name/result` (`read:conversations`): a `ThingResult`. No answer has a path in it.
 * - `POST /api/conversations/:name/result/tab` (`operate`): `{ tabId }` of the tab that shows the page as it is
 *   now. 409 without a page, or when the viewer cannot show it.
 * - `POST /api/conversations/:name/result/open` (`operate`): opens the page in the person's own browser, 204.
 *   409 without a page, or when the caller does not sit at this computer.
 *
 * - `GET /api/conversations/:name/result/picture` (`read:conversations`, PAN-8320): the newest stored picture of the
 *   page, a JPEG. Its version in the address (`?v=`) is only for the cache of the browser. 404 without one.
 *
 * The caller names the conversation, never a path. 404 for every conversation that is no simple thing. No agent
 * reaches the two writes: both agent fences refuse them.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { thingKind, type ThingResult } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { beganAsSimpleThing } from '../../../lib/overdeck/thing-folder.js';
import { readThingPage } from '../../../lib/overdeck/thing-result.js';
import { jsonResponse } from '../http-helpers.js';
import { PanOpen } from '../services/open.js';
import { sharedThingPictures } from '../services/thing-pictures.js';
import { sharedThingResultTabs, viewerOf } from '../services/thing-result-tab.js';
import { turnEnded } from '../services/thing-turn.js';
import { sitsHere } from './conversation-files.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

interface SimpleThing {
  readonly conv: LegacyConversation;
  /** The name of the folder. */
  readonly name: string;
}

const subject = Effect.gen(function* () {
  const conv = getConversationByName((yield* HttpRouter.params)['name'] ?? '');
  const thing: SimpleThing | null = conv && beganAsSimpleThing(conv) ? { conv, name: basename(conv.cwd) } : null;
  return thing;
});

const pageOf = ({ conv, name }: SimpleThing) => readThingPage(conv.cwd, name);

/** Opening a program that is missing throws outside the Effect, so ask first. */
const opensFor = (here: boolean) => Effect.gen(function* () {
  if (!here) return false;
  const opener = yield* PanOpen;
  return (yield* opener.getAvailableBrowsers()).includes('default-browser');
});

const notFound = () => jsonResponse({ error: 'This conversation has no result to show' }, { status: 404 });
const conflict = (error: string) => jsonResponse({ error }, { status: 409 });
const NO_PAGE = 'There is no page yet';

const getResult = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnauthorizedDashboardRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  const browser = yield* ServerBrowser;
  const [page, ended, status] = yield* Effect.all(
    [Effect.promise(() => pageOf(thing)), Effect.promise(() => turnEnded(thing.conv)), browser.status],
    { concurrency: 'unbounded' },
  );
  // Nobody waits for the picture: it is for the list of Home.
  if (page && ended) void sharedThingPictures().want(browser, thing.conv, page.version);
  const here = sitsHere(request);
  const body: ThingResult = {
    name: thing.name,
    kind: thingKind(thing.name, page?.title),
    page: page && { title: page.title, version: page.version, changedAt: page.changedAt },
    viewer: viewerOf(status, { hitLimit: sharedThingResultTabs().hitLimit(thing.conv.name) }),
    here,
    opens: page !== null && (yield* opensFor(here)),
    ended,
  };
  return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
}));

const getPicture = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnauthorizedDashboardRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  const bytes = yield* Effect.promise(async () => {
    const picture = await sharedThingPictures().stored(thing.conv.cwd);
    return picture && readFile(picture.path).catch(() => null);
  });
  if (!bytes) return jsonResponse({ error: 'There is no picture yet' }, { status: 404 });
  return HttpServerResponse.uint8Array(bytes, {
    contentType: 'image/jpeg',
    headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' },
  });
}));

const postTab = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnsafeDashboardMutationRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  const browser = yield* ServerBrowser;
  // Asked first: to open a tab without an engine would start its download, also on a connection that costs money.
  if (viewerOf(yield* browser.status, { hitLimit: false }) !== 'ready') return conflict('The page cannot be shown here now');
  return yield* Effect.tryPromise(() => sharedThingResultTabs().show(browser, thing.conv.name, () => pageOf(thing))).pipe(
    Effect.map((tabId) => tabId === null ? conflict(NO_PAGE) : jsonResponse({ tabId })),
    Effect.catch((error) => Effect.sync(() => {
      console.warn(`[thing-result] no tab for ${thing.conv.name}:`, error.cause);
      return conflict('The page cannot be shown here now');
    })),
  );
}));

const postOpen = httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejected = rejectUnsafeDashboardMutationRequest(request);
  if (rejected) return rejected;
  const thing = yield* subject;
  if (!thing) return notFound();
  if (!(yield* opensFor(sitsHere(request)))) return conflict('The page cannot open on your screen');
  const page = yield* Effect.promise(() => pageOf(thing));
  if (!page) return conflict(NO_PAGE);
  const opener = yield* PanOpen;
  yield* opener.openInBrowser({ path: page.path, browser: 'default-browser' });
  return HttpServerResponse.empty({ status: 204 });
}));

export const conversationResultRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/conversations/:name/result', getResult),
  HttpRouter.add('GET', '/api/conversations/:name/result/picture', getPicture),
  HttpRouter.add('POST', '/api/conversations/:name/result/tab', postTab),
  HttpRouter.add('POST', '/api/conversations/:name/result/open', postOpen),
);
