/**
 * `browser_cookies` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.7, D-10, ORCA-21): get, set
 * and delete cookies of the tab's profile.
 *
 * A cookie belongs to the profile, not the tab (D-4), so set and delete change every tab of that
 * profile; D-3 keeps agents out of other profiles (cookies include HttpOnly sign-ins). `get` is a
 * read on the observe lane and answers page data (`untrusted: true`); set and delete claim the tab.
 * The tab says nothing about whose cookies these are, so for an agent the address, the domain and each cookie are checked
 * against the vendors with one writer (PAN-8213).
 */
import type { BrowserCookie, BrowserCookiesInput, BrowserCookiesResult } from '@overdeck/contracts';

import { ownedVendorError } from './agent-browser.js';
import type { BrowserCaller } from './agent-caller.js';
import { denyForeignData, visibleTo, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import type { ServerTab } from './host-types.js';

const isHttpUrl = (url: string) => {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/** The site of a cookie, whose domain can start with a dot. */
const siteOf = (domain: string) => `https://${domain.trim().replace(/^\.+/, '')}/`;

/** The URL cookies are read for: the given one, or the page's. */
const cookieUrl = (tab: ServerTab, url: string | undefined) => {
  const resolved = url ?? tab.page.url();
  if (!isHttpUrl(resolved)) throw new BrowserAgentError('bad_request', 'Cookies need an http(s) page or url. Pass url, or open the site first.');
  return resolved;
};

const pageCookies = async (caller: BrowserCaller, tab: ServerTab, url: string | undefined, filter: { readonly name?: string; readonly domain?: string; readonly path?: string }) => {
  const visible = visibleTo(caller);
  return (await tab.page.context().cookies(cookieUrl(tab, url))).filter(
    (cookie) =>
      visible(siteOf(cookie.domain)) &&
      (filter.name === undefined || cookie.name === filter.name) &&
      (filter.domain === undefined || cookie.domain === filter.domain) &&
      (filter.path === undefined || cookie.path === filter.path),
  ) as BrowserCookie[];
};

async function setCookie(tab: ServerTab, input: BrowserCookiesInput): Promise<void> {
  const where =
    input.domain !== undefined
      ? { domain: input.domain, path: input.path ?? '/' }
      : input.url !== undefined
        ? { url: input.url }
        : isHttpUrl(tab.page.url())
          ? { url: tab.page.url() }
          : null;
  if (where === null) throw new BrowserAgentError('bad_request', 'This page has no http(s) URL. Pass url or domain.');
  await tab.page.context().addCookies([
    {
      name: input.name!,
      value: input.value!,
      ...where,
      ...(input.secure === undefined ? {} : { secure: input.secure }),
      ...(input.httpOnly === undefined ? {} : { httpOnly: input.httpOnly }),
      ...(input.sameSite === undefined ? {} : { sameSite: input.sameSite }),
      ...(input.expires === undefined ? {} : { expires: input.expires }),
    },
  ]);
}

/** `browser_cookies get|set|delete`. */
export async function cookies(rt: Pick<ObserveRuntime, 'browser'>, caller: BrowserCaller, input: BrowserCookiesInput): Promise<BrowserCookiesResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  const named = [...(input.url === undefined ? [] : [input.url]), ...(input.domain === undefined ? [] : [siteOf(input.domain)])];
  const owned = caller.kind === 'agent' ? named.map(ownedVendorError).find((error) => error !== null) : undefined;
  if (owned) throw owned;
  if (input.action === 'get') {
    return rt.browser.runRead(target, async (tab) => ({
      cookies: await pageCookies(caller, tab, input.url, { ...(input.name === undefined ? {} : { name: input.name }) }),
      untrusted: true,
    }));
  }
  return rt.browser.runMutation(caller, target, async (tab) => {
    if (input.action === 'set') {
      await setCookie(tab, input);
      return { untrusted: true };
    }
    const matches = await pageCookies(caller, tab, input.url, {
      name: input.name!,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.path === undefined ? {} : { path: input.path }),
    });
    for (const cookie of matches) await tab.page.context().clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
    return { deleted: matches.length, untrusted: true };
  });
}
