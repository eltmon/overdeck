/**
 * The document route (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-11, D-12).
 *
 * One `context.route('**\/*')` per browser context, registered after P6's blocks so it runs first
 * (Playwright runs routes in reverse registration order). It answers document-origin requests
 * (`https://<grant>.doc.overdeck.invalid/...`) from disk, so they never leave Chromium:
 *
 * - The first request for a grant binds it to that request's tab; other tabs, workers and
 *   service workers get 404. A subresource is served only to a frame on the same document origin.
 * - An unknown grant (a stale link, or `EXPIRED_DOCUMENT_URL`) gets the "expired" page.
 * - Every response carries the D-12 CSP, `Cache-Control: no-store`, `nosniff` and
 *   `Referrer-Policy: no-referrer` (so leaving never sends the grant id).
 *
 * It also blocks document exits: a main-frame navigation from a document page to another origin
 * is answered 204 (the document stays) unless `takeDocumentExit` allows it, which for a page of a
 * simple thing only the host's own pass does (`documentStays`, PAN-8319). Every other request
 * falls back to P6's route.
 */
import { browserCaptureFailureCopy } from '@overdeck/contracts';
import type { BrowserContext, Frame, Request, Route } from 'playwright-core';

import type { BrowserHostInternals, ServerTab } from '../host-types.js';
import { reportLoaded } from '../tab-page.js';
import { bindGrant, documentStays, grantFor, isDocumentOrigin, isDocumentUrl, parseDocumentUrl } from './document-grants.js';
import { dropDocumentExit, takeDocumentExit } from './document-exit.js';
import { DOCUMENT_CONTENT_SECURITY_POLICY, readDocumentFile } from './document-reader.js';

export const DOCUMENT_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': DOCUMENT_CONTENT_SECURITY_POLICY,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const EXPIRED_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Document link expired</title></head><body style="font: 15px system-ui, sans-serif; margin: 48px;"><p>${browserCaptureFailureCopy.document_expired}</p></body></html>`;

type NoticeListener = (tab: ServerTab, message: string) => void;
const noticeListeners = new Set<NoticeListener>();

/** Calls `listener` when a document page was refused something; returns the unsubscribe. */
export function onDocumentNotice(listener: NoticeListener): () => void {
  noticeListeners.add(listener);
  return () => void noticeListeners.delete(listener);
}

function notice(tab: ServerTab, message: string): void {
  for (const listener of noticeListeners) {
    try {
      listener(tab, message);
    } catch {
      // One listener must not stop the others.
    }
  }
}

const frameOf = (request: Request): Frame | null => {
  try {
    return request.frame();
  } catch {
    // Workers and service workers have no frame.
    return null;
  }
};

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const notFound = (route: Route) =>
  route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', headers: { ...DOCUMENT_RESPONSE_HEADERS }, body: 'Not found' });

type TabFor = (page: unknown) => ServerTab | undefined;
type ExitBlocked = (tab: ServerTab) => void;

async function serveDocument(route: Route, request: Request, frame: Frame | null, tabFor: TabFor): Promise<void> {
  const target = parseDocumentUrl(request.url());
  const tab = frame ? tabFor(frame.page()) : undefined;
  if (!target || !frame || !tab) return notFound(route);
  const grant = grantFor(target.grantId);
  if (!grant) {
    return route.fulfill({ status: 404, contentType: 'text/html; charset=utf-8', headers: { ...DOCUMENT_RESPONSE_HEADERS }, body: EXPIRED_PAGE });
  }
  if (!bindGrant(grant, tab.tabId)) return notFound(route);
  if (!request.isNavigationRequest() && originOf(frame.url()) !== originOf(request.url())) return notFound(route);
  const relativePath = target.relativePath === '' ? grant.entry : target.relativePath;
  const outcome = await readDocumentFile(grant.root, relativePath, { method: request.method(), range: request.headers().range ?? null });
  if (!outcome.ok) {
    if (outcome.reason === 'refused') notice(tab, `This page asked for ${relativePath}, which is outside its folder. Documents read only their own folder and below.`);
    if (outcome.reason === 'too_large') notice(tab, `${relativePath} is larger than 50 MiB, so it was not loaded.`);
    return route.fulfill({
      status: outcome.status,
      contentType: 'text/plain; charset=utf-8',
      headers: { ...DOCUMENT_RESPONSE_HEADERS, ...outcome.headers },
      body: outcome.message,
    });
  }
  return route.fulfill({
    status: outcome.status,
    contentType: outcome.contentType,
    headers: { ...DOCUMENT_RESPONSE_HEADERS, ...outcome.headers },
    body: outcome.body,
  });
}

/** Handles one request of a context; exported for tests. */
export async function handleDocumentRequest(
  route: Route,
  tabFor: TabFor,
  now: () => number = Date.now,
  onExitBlocked: ExitBlocked = () => undefined,
): Promise<void> {
  const request = route.request();
  const frame = frameOf(request);
  const mainFrameTab = frame && request.isNavigationRequest() && frame.parentFrame() === null ? tabFor(frame.page()) : undefined;
  const documentRequest = isDocumentUrl(request.url());
  // The page's origin, not its URL scheme: a same-origin `blob:` page of a document is a document page too.
  if (mainFrameTab && !documentRequest && isDocumentOrigin(frame?.url() ?? '')) {
    const stays = documentStays(frame?.url() ?? '');
    if (!takeDocumentExit(mainFrameTab, now(), { stays })) {
      const rule = stays ? 'This page cannot leave its folder.' : 'A document leaves only when you click a link or press Enter.';
      notice(mainFrameTab, `The page tried to open ${originOf(request.url()) ?? 'another site'}. ${rule}`);
      await route.fulfill({ status: 204, body: '' });
      onExitBlocked(mainFrameTab);
      return;
    }
  } else if (mainFrameTab) {
    // Playwright routes only the first request of a redirect chain, so this is the navigation the pass was for.
    dropDocumentExit(mainFrameTab);
  }
  if (documentRequest) return serveDocument(route, request, frame, tabFor);
  return route.fallback();
}

/**
 * Installs the document route on a context; call it after P6's `makeContextBlocks`. A blocked
 * exit starts no load and commits nothing, so the host's `Loading` report for it is replaced
 * with the committed document's status (CP-16A fallback c).
 */
export async function installDocumentRoute(
  context: BrowserContext,
  tabs: ReadonlyMap<string, ServerTab>,
  internals: Pick<BrowserHostInternals, 'manager' | 'warn'>,
): Promise<void> {
  const tabFor: TabFor = (page) => [...tabs.values()].find((tab) => tab.page === page);
  const onExitBlocked: ExitBlocked = (tab) => {
    tab.loading = false;
    void reportLoaded(internals, tab);
  };
  await context.route('**/*', (route) => handleDocumentRequest(route, tabFor, Date.now, onExitBlocked));
}
