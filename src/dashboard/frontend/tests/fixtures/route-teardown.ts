/**
 * PAN-6626: guards for page.route / context.route handlers that proxy the real server with
 * route.fetch(). Closing a context (or a page) while such a handler is still in flight
 * disposes the request context under it; route.fetch() then throws "Request context disposed."
 * and a body read throws "Response has been disposed" (a plain Error). Playwright reports the
 * throw against the test. Specs never call route.fetch() directly (ESLint enforces it).
 */
import type { APIResponse, BrowserContext, Route } from '@playwright/test';

const TEARDOWN_MESSAGES = [
  'Request context disposed',
  'Response has been disposed',
  'Fetch response has been disposed',
  'Target page, context or browser has been closed',
];

/** True when `error` is one of the errors Playwright throws because the context or page closed. */
export function isRouteTeardownError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TEARDOWN_MESSAGES.some((text) => message.includes(text));
}

/**
 * Fetches the real response for `route` and reads its body with `read`. Returns null when the
 * context or page closed first (the caller must then return without fulfilling); rethrows
 * every other error.
 */
export async function fetchForRoute<T>(
  route: Route,
  read: (response: APIResponse) => Promise<T>,
): Promise<{ response: APIResponse; body: T } | null> {
  try {
    // PAN-7177: a page that holds the conversation list asks only for what changed since. A spec that
    // edits the answer needs the whole list, which a request without the mark gets.
    const { 'x-overdeck-list-mark': _mark, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    return { response, body: await read(response) };
  } catch (error) {
    if (isRouteTeardownError(error)) return null;
    throw error;
  }
}

/**
 * Unroutes every page of `context` and the context itself with `ignoreErrors`, so handlers
 * still in flight cannot fail the test, then closes the context. Page routes and context
 * routes are separate lists in Playwright, so both levels are needed.
 */
export async function closeContextQuietly(context: BrowserContext): Promise<void> {
  await Promise.all(context.pages().map((page) => page.unrouteAll({ behavior: 'ignoreErrors' })));
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  await context.close();
}
