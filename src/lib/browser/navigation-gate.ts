/**
 * The navigation gate (PAN-6044, PRD §5.8, D-6): a CDP `Fetch` interception of document
 * requests on each tab's own CDP session, plus `prepare` for navigations the host starts.
 *
 * - Paused main-frame request: the identity the site rule picks (`Emulation.setUserAgentOverride`)
 *   and the site's stored appearance and zoom are sent, then the request continues with matching
 *   identity headers (the paused request was built before the override).
 * - Paused subframe request: only when the site rule picks another identity than the mode (Chase
 *   iframes in `standard` mode) does it continue with rewritten identity headers; no Emulation call.
 * - Every paused request is continued exactly once, whatever fails (NFR-4).
 * - Same-document navigations and back/forward-cache restores send no document request, so the
 *   display is applied again on every main-frame `framenavigated`.
 *
 * Checkpoint CP-A (2026-12-05, Chromium 153 / r1243): while a navigation is in flight Chromium holds
 * Emulation commands until the new document commits, and they reach that document only after its
 * first scripts ran. So the gate sends the settings without awaiting them before it continues the
 * request (awaiting deadlocks the navigation), and a document reached by a link click or a redirect
 * gets its site's appearance, zoom and script-visible identity at commit: its CSS and media-query
 * listeners follow, a first-script `matchMedia` read sees the previous site's value. Settings sent
 * before a navigation starts do reach its first script, so the host calls `prepare(url)` before
 * every navigation it starts itself (open, navigate, load). Request headers are rewritten in the
 * gate either way, so the server always sees the site's identity.
 */
import type { BrowserAppearance } from '@overdeck/contracts';

import { readBrowserConfig } from './config.js';
import type { ServerTab } from './host-types.js';
import { applyAppearance, normalizeZoomPercent } from './site-display.js';
import { applyDisplayZoom } from './tab-viewport.js';
import { identityFor, rewriteIdentityHeaders, siteIdentityOverride, type IdentityKind } from './site-identity.js';
import { isBlockedDocument } from './navigation-policy.js';

export interface SiteDisplaySetting {
  readonly zoomPercent: number | null;
  readonly appearance: BrowserAppearance | null;
}

export interface NavigationGateDeps {
  /** The stored display of the URL's site in the tab's profile, or null. */
  readonly siteDisplay: (url: string) => Promise<SiteDisplaySetting | null>;
  readonly identityMode: () => IdentityKind;
  readonly browserVersion: { readonly product: string; readonly userAgent: string };
  readonly host: { readonly platform: NodeJS.Platform; readonly arch: string };
  readonly warn: (message: string, error?: unknown) => void;
  /** PAN-6039: zoom and appearance for a site with no stored value (`browser.default_zoom`/`default_appearance`). */
  readonly displayDefaults?: () => { readonly zoomPercent: number; readonly appearance: BrowserAppearance };
}

const configDisplayDefaults = () => {
  const config = readBrowserConfig();
  return { zoomPercent: config.defaultZoom, appearance: config.defaultAppearance };
};

/** PAN-6039: the viewers too, so a site's zoom reaches them as a `viewport` output. */
type GateTab = Pick<ServerTab, 'page' | 'cdp' | 'zoomFactor' | 'viewerSet' | 'closing' | 'control'>;

interface RequestPausedEvent {
  readonly requestId: string;
  readonly request: { readonly url: string; readonly headers: Record<string, string> };
  readonly frameId: string;
}

export interface NavigationGate {
  /** Applies the identity and display of `url`'s site before the host navigates the tab there. */
  readonly prepare: (url: string) => Promise<void>;
  /** Applies the stored display of the page's current site again (after a settings change). */
  readonly refreshDisplay: () => Promise<void>;
}

/** Sent settings whose answers the caller awaits later. */
type Sent = Array<Promise<unknown>>;

export async function installNavigationGate(tab: GateTab, deps: NavigationGateDeps): Promise<NavigationGate> {
  const { frameTree } = (await tab.cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrameId = frameTree.frame.id;

  /** Runs one setting; a failure is logged and never stops the others. */
  const step = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      deps.warn(`[browser] navigation gate: ${what} failed:`, error);
    }
  };

  /** Sends the main-frame identity for `hostname`; returns the identity for the request headers. */
  const sendIdentity = (hostname: string, isMainFrame: boolean, sent: Sent) => {
    const mode = deps.identityMode();
    const kind = siteIdentityOverride({ hostname, isMainFrame, mobilePreset: false, mode }) ?? mode;
    const identity = identityFor(kind, deps.browserVersion, deps.host);
    if (identity && isMainFrame) {
      sent.push(
        step('identity', () =>
          tab.cdp.send('Emulation.setUserAgentOverride', {
            userAgent: identity.userAgent,
            userAgentMetadata: {
              ...identity.userAgentMetadata,
              brands: [...identity.userAgentMetadata.brands],
              fullVersionList: [...identity.userAgentMetadata.fullVersionList],
            },
          }),
        ),
      );
    }
    return { identity, differs: kind !== mode };
  };

  /** Reads the site's display, then sends it; the commands are on the wire when this resolves. */
  const sendDisplay = async (url: string, sent: Sent) => {
    let setting: SiteDisplaySetting | null = null;
    await step('site display read', async () => {
      setting = await deps.siteDisplay(url);
    });
    const display = setting as SiteDisplaySetting | null;
    const defaults = (deps.displayDefaults ?? configDisplayDefaults)();
    sent.push(step('appearance', () => applyAppearance(tab, display?.appearance ?? defaults.appearance)));
    const percent = normalizeZoomPercent(display?.zoomPercent ?? defaults.zoomPercent);
    // An unchanged 100 % needs no command (setViewportSize would only repeat the viewport).
    if (!(percent === 100 && tab.zoomFactor === 1)) sent.push(step('zoom', () => applyDisplayZoom(tab, percent)));
  };

  const onPaused = async (event: RequestPausedEvent) => {
    let headers: Array<{ name: string; value: string }> | undefined;
    const sent: Sent = [];
    try {
      const url = URL.parse(event.request.url);
      if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:')) {
        const isMainFrame = event.frameId === mainFrameId;
        const { identity, differs } = sendIdentity(url.hostname, isMainFrame, sent);
        if (isMainFrame) await sendDisplay(event.request.url, sent);
        if (identity && (isMainFrame || differs)) headers = rewriteIdentityHeaders(event.request.headers, identity);
      }
    } catch (error) {
      deps.warn('[browser] navigation gate failed:', error);
    } finally {
      // PAN-6042 (CP-6A): a document the navigation policy blocks fails here, redirect hops included.
      await (isBlockedDocument(tab, event.request.url)
        ? tab.cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
        : tab.cdp.send('Fetch.continueRequest', { requestId: event.requestId, ...(headers === undefined ? {} : { headers }) })
      ).catch((error: unknown) => deps.warn('[browser] navigation gate could not continue a request:', error));
      await Promise.all(sent);
    }
  };

  tab.cdp.on('Fetch.requestPaused', (event) => void onPaused(event as RequestPausedEvent));
  await tab.cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });

  const applyDisplay = async (url: string) => {
    const sent: Sent = [];
    await sendDisplay(url, sent);
    await Promise.all(sent);
  };

  tab.page.on('framenavigated', (frame) => {
    if (frame !== tab.page.mainFrame()) return;
    void applyDisplay(tab.page.url());
  });

  return {
    prepare: async (rawUrl) => {
      const url = URL.parse(rawUrl);
      if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
      const sent: Sent = [];
      sendIdentity(url.hostname, true, sent);
      await sendDisplay(rawUrl, sent);
      await Promise.all(sent);
    },
    refreshDisplay: () => applyDisplay(tab.page.url()),
  };
}
