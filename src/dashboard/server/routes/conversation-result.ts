/**
 * PAN-8319: the result of a simple thing, the page that the AI made in its folder.
 *
 * - `GET /api/conversations/:name/result` (`read:conversations`): a `ThingResult`. No answer has a path in it.
 * - `POST /api/conversations/:name/result/tab` (`operate`): `{ tabId }` of the tab that shows the page as it is
 *   now. 409 without a page, or when the viewer cannot show it.
 * - `POST /api/conversations/:name/result/open` (`operate`): opens the page in the person's own browser, 204.
 *   409 without a page, or when the caller does not sit at this computer.
 *
 * The caller names the conversation, never a path. 404 for every conversation that is no simple thing. No agent
 * reaches the two writes: both agent fences refuse them.
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';

import { thingKind, type ThingResult } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { conversationSessionAlive } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { readConversationWork } from '../../../lib/overdeck/conversation-working.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { beganAsSimpleThing } from '../../../lib/overdeck/thing-folder.js';
import { readThingPage } from '../../../lib/overdeck/thing-result.js';
import { jsonResponse } from '../http-helpers.js';
import { summarizeConversationActivity } from '../services/conversation/activity-summary.js';
import { PanOpen } from '../services/open.js';
import { sharedThingResultTabs, viewerOf } from '../services/thing-result-tab.js';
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

/** Both the transcript and the live session must say so: some programs write whole messages in the middle of a turn. */
async function turnEnded(conv: LegacyConversation): Promise<boolean> {
  try {
    const transcript = await resolveSessionFile(conv);
    if (!transcript || !existsSync(transcript)) return false;
    if (!(await summarizeConversationActivity(transcript, { harness: conv.harness })).turnEnded) return false;
    if (!(await conversationSessionAlive(conv.tmuxSession))) return true;
    const { isWorking, isKnown } = await readConversationWork(conv, transcript);
    return isKnown && !isWorking;
  } catch {
    return false;
  }
}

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
  HttpRouter.add('POST', '/api/conversations/:name/result/tab', postTab),
  HttpRouter.add('POST', '/api/conversations/:name/result/open', postOpen),
);
