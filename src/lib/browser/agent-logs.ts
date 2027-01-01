/**
 * `browser_console` and `browser_network` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.3,
 * ORCA-21, T3-11): reads of the tab's diagnostic ring buffers (`tab-diagnostics.ts`) on the
 * observe lane, so they work while a person controls the tab and on a watched tab of another
 * profile (D-3: a person watching already sees this). Answers are page text: `untrusted: true`.
 */
import {
  BROWSER_CONSOLE_LIMIT_DEFAULT,
  type BrowserConsoleInput,
  type BrowserConsoleResult,
  type BrowserNetworkInput,
  type BrowserNetworkResult,
} from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { visibleTo, type ObserveRuntime } from './agent-observe-runtime.js';

/** Matches in order, the newest `limit` of them, and how many matched. */
const newest = <A>(matches: readonly A[], limit: number | undefined) => {
  const keep = limit ?? BROWSER_CONSOLE_LIMIT_DEFAULT;
  return { entries: matches.slice(-keep), total: matches.length, truncated: matches.length > keep };
};

/** The tab's console messages, oldest first, filtered by `since` and `level`. */
export async function readConsole(
  rt: Pick<ObserveRuntime, 'browser' | 'now'>,
  caller: BrowserCaller,
  input: BrowserConsoleInput,
): Promise<BrowserConsoleResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  const levels = input.level === undefined ? null : new Set(typeof input.level === 'string' ? [input.level] : input.level);
  return rt.browser.runRead(target, async (tab) => {
    const matches = tab.consoleEntries.filter(
      (entry) => (input.since === undefined || entry.timestamp > input.since) && (levels === null || levels.has(entry.level)),
    );
    return { ...newest(matches, input.limit), now: new Date((rt.now ?? Date.now)()).toISOString(), untrusted: true };
  });
}

/** The tab's responses and failed requests, oldest first, filtered as the input asks. */
export async function readNetwork(
  rt: Pick<ObserveRuntime, 'browser' | 'now'>,
  caller: BrowserCaller,
  input: BrowserNetworkInput,
): Promise<BrowserNetworkResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  const resourceType = input.resourceType?.toLowerCase();
  const visible = visibleTo(caller);
  return rt.browser.runRead(target, async (tab) => {
    const matches = tab.networkEntries.filter(
      (entry) =>
        visible(entry.url) &&
        (input.since === undefined || entry.timestamp > input.since) &&
        (input.failedOnly !== true || entry.failed) &&
        (input.urlIncludes === undefined || entry.url.includes(input.urlIncludes)) &&
        (resourceType === undefined || entry.resourceType?.toLowerCase() === resourceType),
    );
    return { ...newest(matches, input.limit), now: new Date((rt.now ?? Date.now)()).toISOString(), untrusted: true };
  });
}
