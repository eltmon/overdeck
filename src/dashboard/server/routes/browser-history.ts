/**
 * Browser history routes (PAN-6039 WI-12, D-7, FR-3) over the history store in `overdeck.db`.
 * Every route is `admin` until P6; every mutation calls the dashboard mutation guard first.
 *
 *   GET    /api/browser/history           ?project=&q=&order=recent|frequent&limit=&cursor= → BrowserHistoryPage
 *                                          (each entry with its origin's stored favicon, or null)
 *   GET    /api/browser/closed-tabs       ?conversation=<name> | ?issue=<id> → { tabs: BrowserClosedTab[] }, newest first
 *                                          (PAN-7711: the owner's tabs that Overdeck closed)
 *   DELETE /api/browser/closed-tabs/:closedTabId → { removed }
 *   DELETE /api/browser/history/:entryId  → { entry } (for Undo); 404 history_entry_not_found
 *   DELETE /api/browser/history           ?project= → { removed } (no project: every entry); clears the closed tabs too
 *   POST   /api/browser/history           BrowserHistoryEntry (Undo) → 201 { entry }; 400 on a bad body
 *
 * `limit` defaults to 50 (at most 200); `q` matches the URL or the title, case-insensitive;
 * `frequent` orders by visit count, then recency.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { createSqliteClosedTabStore } from '../../../lib/browser/closed-tab-store.js';
import { createSqliteFaviconStore } from '../../../lib/browser/favicon-store.js';
import { createSqliteHistoryStore, parseHistoryEntry } from '../../../lib/browser/history-store.js';
import { defaultLinkLabel } from '../../../lib/browser/server-browser-deps.js';
import { safeHttpOrigin } from '../../../lib/browser/tab-favicon.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, guardedBody } from './browser.js';
import { httpHandler } from './http-handler.js';

const store = createSqliteHistoryStore();
const favicons = createSqliteFaviconStore();
const closedTabs = createSqliteClosedTabStore({ linkLabel: defaultLinkLabel });

const queryOf = Effect.map(HttpServerRequest.HttpServerRequest, (request) => new URL(request.url, 'http://localhost').searchParams);

const listRoute = HttpRouter.add(
  'GET',
  '/api/browser/history',
  httpHandler(Effect.gen(function* () {
    const query = yield* queryOf;
    const order = query.get('order') ?? 'recent';
    if (order !== 'recent' && order !== 'frequent') return badRequest("order must be 'recent' or 'frequent'.");
    const limitText = query.get('limit');
    const limit = limitText === null ? undefined : Number(limitText);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return badRequest('limit must be a whole number of at least 1.');
    const page = yield* Effect.promise(() =>
      store.list({
        ...(query.get('project') ? { project: query.get('project')! } : {}),
        ...(query.get('q') ? { q: query.get('q')! } : {}),
        order,
        ...(limit === undefined ? {} : { limit }),
        ...(query.get('cursor') ? { cursor: query.get('cursor')! } : {}),
      }),
    );
    // PAN-6039 FR-13: each entry carries its origin's stored favicon.
    const origins = page.entries.map((entry) => safeHttpOrigin(entry.url));
    const icons = yield* Effect.promise(() => favicons.getMany(origins.filter((origin): origin is string => origin !== null)));
    return jsonResponse({
      ...page,
      entries: page.entries.map((entry, index) => ({ ...entry, favicon: icons.get(origins[index] ?? '') ?? null })),
    });
  })),
);

const removeEntryRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/history/:entryId',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const entryId = (yield* HttpRouter.params)['entryId'] ?? '';
    const entry = yield* Effect.promise(() => store.remove(entryId));
    return entry
      ? jsonResponse({ entry })
      : jsonResponse({ error: 'history_entry_not_found', message: 'That history entry no longer exists.' }, { status: 404 });
  })),
);

const clearRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/history',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const project = (yield* queryOf).get('project');
    const removed = yield* Effect.promise(() => store.clear(project || undefined));
    // PAN-7711: the tabs that Overdeck closed are part of the History sheet.
    yield* Effect.promise(() => closedTabs.clear(project || undefined));
    return jsonResponse({ removed });
  })),
);

const restoreRoute = HttpRouter.add(
  'POST',
  '/api/browser/history',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const entry = parseHistoryEntry(body);
    if (!entry) return badRequest('The body must be a browser history entry.');
    return jsonResponse({ entry: yield* Effect.promise(() => store.restore(entry)) }, { status: 201 });
  })),
);

const listClosedTabsRoute = HttpRouter.add(
  'GET',
  '/api/browser/closed-tabs',
  httpHandler(Effect.gen(function* () {
    const query = yield* queryOf;
    const name = query.get('conversation');
    const issueId = query.get('issue');
    if (Boolean(name) === Boolean(issueId)) return badRequest('Name one owner: conversation=<name> or issue=<id>.');
    const owner = name ? { kind: 'conversation' as const, name } : { kind: 'issue' as const, issueId: issueId! };
    return jsonResponse({ tabs: yield* Effect.promise(() => closedTabs.list(owner)) });
  })),
);

const removeClosedTabRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/closed-tabs/:closedTabId',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const closedTabId = (yield* HttpRouter.params)['closedTabId'] ?? '';
    return jsonResponse({ removed: yield* Effect.promise(() => closedTabs.remove(closedTabId)) });
  })),
);

export const browserHistoryRouteLayer = Layer.mergeAll(listRoute, removeEntryRoute, clearRoute, restoreRoute, listClosedTabsRoute, removeClosedTabRoute);
