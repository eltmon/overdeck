/**
 * PAN-7016: the answer to a request the page sends after this call.
 *
 * Call it before the action that sends the request, then await it. It listens for `request`
 * events, so a request sent before the call never matches. Each request that `match` accepts is
 * awaited with `Request.response()`, which has no timeout of its own: only the test's timeout
 * bounds the wait. `page.waitForRequest` and `page.waitForResponse` do not fit, because the test
 * runner gives them the 10 s `actionTimeout` (playwright.config.ts).
 *
 * A matching request that gets no response (failed, or aborted by a reload or a refetch) is
 * skipped. So is a response that `accept` rejects; pass `accept` for a poll, so that an answer
 * that left before the change, and so carries old data, does not count.
 * Assert on the UI that the response drives afterwards, with the default expect timeout.
 */
import type { Page, Request, Response } from '@playwright/test';

export function nextResponse(
  page: Page,
  match: (request: Request) => boolean,
  accept?: (response: Response) => boolean | Promise<boolean>,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let done = false;
    const onRequest = (request: Request): void => {
      if (done || !match(request)) return;
      void (async () => {
        const response = await request.response();
        if (done || !response) return;
        if (accept && !(await accept(response))) return;
        done = true;
        page.off('request', onRequest);
        resolve(response);
      })().catch((error: unknown) => {
        if (done) return;
        done = true;
        page.off('request', onRequest);
        reject(error);
      });
    };
    page.on('request', onRequest);
  });
}

/**
 * PAN-7031: `nextResponse` for the page load that follows. Call it before `page.goto` or
 * `page.reload`. It ignores requests until the page sends a navigation request, so a poll the old
 * page still sends cannot answer for the new page. A hash-only `goto` sends no navigation request,
 * so it never resolves there.
 */
export function nextLoadResponse(
  page: Page,
  match: (request: Request) => boolean,
  accept?: (response: Response) => boolean | Promise<boolean>,
): Promise<Response> {
  let navigated = false;
  const onRequest = (request: Request): void => {
    if (request.isNavigationRequest()) navigated = true;
  };
  page.on('request', onRequest);
  return nextResponse(page, (request) => navigated && match(request), accept)
    .finally(() => page.off('request', onRequest));
}

/** Matches a GET whose URL path is `pathname`, or matches it when `pathname` is a RegExp. */
export function isGet(pathname: string | RegExp): (request: Request) => boolean {
  return (request) => {
    if (request.method() !== 'GET') return false;
    const path = new URL(request.url()).pathname;
    return typeof pathname === 'string' ? path === pathname : pathname.test(path);
  };
}
