/**
 * External-app links (PAN-6038, FR-10, ORCA-35, PRD §6.5, D-14). A page that navigates its main
 * frame to a non-web scheme (`mailto:`, `slack:`, `zoommtg:`, …) asks to open another app. The
 * server browser has no app to launch and the person is at the viewer, so the controller is
 * asked "This page wants to open a <scheme> link"; Open makes the viewer open the URL on its own
 * device, Cancel drops it. Schemes a page may never open (`DENIED_POPUP_SCHEMES`, plus `blob:`)
 * are refused with no prompt. Decisions are not remembered per site (P8).
 *
 * Overdeck code: Orca's version is bound to Electron (`browser-external-app-launch.ts`). The
 * request is seen through `Page.frameRequestedNavigation` on the tab's CDP session (checkpoint
 * CP-C). The offer and the re-offer on a handoff are `offerPendingPrompts` in tab-control.ts.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_URL_MAX_LENGTH } from '@overdeck/contracts';
import type { CDPSession } from 'playwright-core';

import type { ServerTab } from './host-types.js';
import { pageOrigin } from './page-dialogs.js';
import { DENIED_POPUP_SCHEMES } from './popups.js';
import { offerPendingPrompts } from './tab-control.js';

const WEB_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'about:', 'data:']);
const REFUSED_SCHEMES: ReadonlySet<string> = new Set([...DENIED_POPUP_SCHEMES, 'blob:']);

/** The scheme (with its colon) of a URL a page asked to open in another app, or null. */
export const externalAppScheme = (url: string): string | null => {
  const scheme = /^([a-z][a-z\d+.-]*:)/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined || WEB_SCHEMES.has(scheme) || REFUSED_SCHEMES.has(scheme)) return null;
  return scheme;
};

/** Ends the pending prompt and tells every viewer. */
export const closeExternalApp = (tab: ServerTab) => {
  const open = tab.externalApp;
  if (!open) return;
  tab.externalApp = null;
  for (const viewer of tab.viewerSet) viewer.push({ type: 'externalAppClosed', id: open.id });
};

/** A page asked its main frame to open `url`; an external-app scheme becomes the tab's prompt. */
export const requestExternalApp = (tab: ServerTab, url: string) => {
  const scheme = externalAppScheme(url);
  if (scheme === null || url.length > BROWSER_URL_MAX_LENGTH) return;
  closeExternalApp(tab);
  tab.externalApp = { id: randomUUID(), url, scheme: scheme.slice(0, -1), origin: pageOrigin(tab.page.url()), offeredTo: null };
  offerPendingPrompts(tab);
};

/** The controller answered prompt `id` (D-14: on Open the client opens the URL itself). */
export const answerExternalApp = (tab: ServerTab, id: string) => {
  if (tab.externalApp?.id === id) closeExternalApp(tab);
};

/** Watches the tab's main frame for external-app navigations; a new document ends a prompt. */
export const installExternalApp = async (tab: ServerTab, cdp: CDPSession = tab.cdp): Promise<void> => {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const mainFrameId = frameTree.frame.id;
  cdp.on('Page.frameRequestedNavigation', (event) => {
    if (event.frameId === mainFrameId) requestExternalApp(tab, event.url);
  });
  tab.page.on('framenavigated', (frame) => {
    if (frame === tab.page.mainFrame()) closeExternalApp(tab);
  });
  await cdp.send('Page.enable');
};
