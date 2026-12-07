/**
 * A partition's browser CDP session (`context.browser().newBrowserCDPSession()`), limited to the
 * methods the root-session rule allows (PAN-6048 D-14): `Extensions.*`, `Target.getTargets` and
 * `Target.closeTarget`. Anything else is refused before it reaches Chromium.
 */
import type { CDPSession } from 'playwright-core';

const ALLOWED_BROWSER_METHODS = /^(Extensions\.[A-Za-z]+|Target\.getTargets|Target\.closeTarget)$/;

/** The partition's browser CDP session, limited to the methods D-14 allows. */
export interface BrowserExtensionSession {
  readonly send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  readonly detach: () => Promise<void>;
}

export function limitBrowserSession(session: Pick<CDPSession, 'send' | 'detach'>): BrowserExtensionSession {
  return {
    send: (method, params) => {
      if (!ALLOWED_BROWSER_METHODS.test(method)) {
        return Promise.reject(new Error(`The extension browser session does not send ${method}.`));
      }
      return (session.send as (method: string, params?: Record<string, unknown>) => Promise<unknown>)(method, params);
    },
    detach: () => session.detach(),
  };
}
