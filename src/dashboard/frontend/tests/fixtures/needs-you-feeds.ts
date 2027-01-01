/**
 * Fake one or more feeds behind "Needs you" on a page of a real dashboard (PAN-7177).
 *
 * A page takes every feed from `GET /api/needs-you/feeds`, when it starts (PAN-7440)
 * and while the event stream is live. A spec that fakes only the feed's own route
 * therefore sees the real server's empty answer. `fakeNeedsYouFeeds` fakes both;
 * `pollNeedsYouRoutes` takes the combined route away, so the page asks each feed's
 * own route. `/m` and pop-outs without an event stream ask only the own routes.
 */
import type { Page } from '@playwright/test';

/** Feed name in the combined answer → the feed's own route. */
const OWN_ROUTES = {
  pendingInput: '**/api/conversations/pending-input',
  chatPlaces: '**/api/anywhere/chat-places',
  backendRestart: '**/api/backend-restart-recovery',
} as const;

/** Each value is the body of the feed's own route. */
export async function fakeNeedsYouFeeds(page: Page, feeds: Partial<Record<keyof typeof OWN_ROUTES, unknown>>): Promise<void> {
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ json: { revision: 1, feeds } }));
  for (const [name, body] of Object.entries(feeds)) {
    await page.route(OWN_ROUTES[name as keyof typeof OWN_ROUTES], (route) => route.fulfill({ json: body }));
  }
}

/** Without the combined route, as against an older server, the page asks each feed's own route. */
export async function pollNeedsYouRoutes(page: Page): Promise<void> {
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ status: 404, json: {} }));
}

/** A row of the `pendingInput` feed: a conversation that waits for the answer to one question. */
export const waitingQuestion = (name: string) => ({
  name,
  title: name,
  pendingAskUserQuestion: { toolUseId: name, askedAt: new Date().toISOString(), questions: [{ question: 'Which color?', options: [] }] },
});
