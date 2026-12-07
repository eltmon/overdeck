// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PdfDocumentNavigation.ts @ c60c07ab2a1
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * HTTP Basic and Digest sign-in as an `auth` dialog (PAN-6038, FR-7, NFR-3, ORCA-35, PRD §6.5).
 * Chromium raises `Fetch.authRequired` only for requests a `Fetch` pattern intercepts, so every
 * document request of the tab is paused and continued at once; a challenge becomes the tab's
 * pending dialog, answered by the controller with credentials or Cancel.
 *
 * A structure-only port of t3code's `installPdfDocumentNavigation` (PdfDocumentNavigation.ts
 * lines 1–30 and 76–92; the PDF branch is dropped until P3) plus `requestAuth` and `settleOnAuth`
 * (ServerBrowser.ts lines 906–952) and the dismissal on a new main-frame navigation (1520–1525).
 * Credentials go to Chromium only: never logged, stored, reported in a snapshot or an event.
 */
import { randomUUID } from 'node:crypto';

import type { CDPSession } from 'playwright-core';

import { takeAgentCredentials } from './agent-credentials.js';
import type { ServerTab } from './host-types.js';
import { broadcastControl } from './tab-control.js';
import { isBlockedDocument } from './navigation-policy.js';

const noop = () => undefined;

type AuthChallengeResponse =
  | { readonly response: 'CancelAuth' }
  | { readonly response: 'ProvideCredentials'; readonly username: string; readonly password: string };

/** Holds a sign-in challenge as the tab's dialog; a second one while any dialog is pending is cancelled. */
export const requestAuth = (
  tab: ServerTab,
  requestId: string,
  challenge: { readonly source?: string; readonly origin: string; readonly realm: string },
) => {
  const respond = (authChallengeResponse: AuthChallengeResponse) =>
    tab.cdp.send('Fetch.continueWithAuth', { requestId, authChallengeResponse }).then(noop);
  // PAN-6043 (D-8): an agent's credentials for this origin answer it once per navigation.
  const agentCredentials = takeAgentCredentials(tab, challenge);
  if (agentCredentials) {
    void respond({ response: 'ProvideCredentials', ...agentCredentials }).catch(noop);
    return;
  }
  // Only one dialog can be answered at a time.
  if (tab.closing || tab.dialog) {
    void respond({ response: 'CancelAuth' }).catch(noop);
    return;
  }
  tab.dialog = {
    type: 'auth',
    authChallengeId: randomUUID(),
    message: `${challenge.source === 'Proxy' ? 'The proxy ' : ''}${challenge.origin} asks you to sign in.${challenge.realm ? ` It says: ${challenge.realm}` : ''}`,
    defaultValue: '',
    origin: challenge.origin,
    accept: (input) => respond({ response: 'ProvideCredentials', username: input.username ?? '', password: input.password ?? '' }),
    dismiss: () => respond({ response: 'CancelAuth' }),
  };
  broadcastControl(tab);
  for (const release of tab.authWaiters) release();
};

/** A sign-in prompt holds its navigation, so waiting for one ends when the prompt shows. */
export const settleOnAuth = (tab: ServerTab, start: () => Promise<unknown>): Promise<void> => {
  let release: () => void = noop;
  const challenged = new Promise<void>((resolve) => {
    release = resolve;
    tab.authWaiters.add(resolve);
  });
  return Promise.race([
    start()
      .then(noop)
      .finally(() => tab.authWaiters.delete(release)),
    challenged,
  ]);
};

/**
 * Intercepts the tab's document requests so HTTP auth challenges reach Overdeck. Every paused
 * request is continued at once; one left paused would hang the page. Runs on the tab's own CDP
 * session before its first navigation.
 *
 * PAN-6044: when the tab's navigation gate (navigation-gate.ts) is installed it already continues
 * every paused document request, with its identity headers, so the host passes
 * `continuePaused: false` and this module only handles the auth challenges. Two continues for one
 * request would race, and the second would fail.
 */
export const installDocumentFetch = async (
  tab: ServerTab,
  cdp: CDPSession = tab.cdp,
  options: { readonly continuePaused?: boolean } = {},
): Promise<void> => {
  if (options.continuePaused !== false) {
    cdp.on('Fetch.requestPaused', (event) => {
      // PAN-6042 (CP-6A): a document the navigation policy blocks fails, redirect hops included.
      const blocked = isBlockedDocument(tab, event.request.url);
      void (blocked
        ? cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
        : cdp.send('Fetch.continueRequest', { requestId: event.requestId })
      ).catch(noop);
    });
  }
  cdp.on('Fetch.authRequired', (event) => requestAuth(tab, event.requestId, event.authChallenge));
  // A new main-frame navigation abandons a pending sign-in; release its paused request.
  tab.page.on('request', (request) => {
    if (tab.dialog?.type !== 'auth') return;
    try {
      if (!request.isNavigationRequest() || request.frame() !== tab.page.mainFrame()) return;
    } catch {
      return;
    }
    void tab.dialog.dismiss().catch(noop);
    tab.dialog = null;
    broadcastControl(tab);
  });
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
    handleAuthRequests: true,
  });
};
