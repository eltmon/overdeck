/**
 * Fake one or more feeds behind "Needs you" on a page of a real dashboard (PAN-7177).
 *
 * The page reads a feed's own route once, and `GET /api/needs-you/feeds` for all
 * of them while the event stream is live. A spec that fakes only the feed's own
 * route therefore sees its rows replaced by the real server's empty answer. This
 * fakes both. A spec whose page has no event stream needs only the own route.
 */
import type { Page } from '@playwright/test';

/** Feed name in the combined answer → the feed's own route. */
const OWN_ROUTES = {
  pendingInput: '**/api/conversations/pending-input',
  backendRestart: '**/api/backend-restart-recovery',
} as const;

/** Each value is the body of the feed's own route. */
export async function fakeNeedsYouFeeds(page: Page, feeds: Partial<Record<keyof typeof OWN_ROUTES, unknown>>): Promise<void> {
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ json: { revision: 1, feeds } }));
  for (const [name, body] of Object.entries(feeds)) {
    await page.route(OWN_ROUTES[name as keyof typeof OWN_ROUTES], (route) => route.fulfill({ json: body }));
  }
}
