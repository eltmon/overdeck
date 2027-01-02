/**
 * The tab that shows the page of a thing beside its conversation (PAN-8319): one for each conversation, without
 * sign-ins (`incognito`), streamed also in the desktop app, and hidden, so the Browser pane looks as before. The
 * server remembers in memory which version the tab shows; after a restart it opens a new one.
 */
import { pathToFileURL } from 'node:url';

import { INCOGNITO_BROWSER_PROFILE_ID, type BrowserHostStatus, type BrowserTabSnapshot, type ThingResult } from '@overdeck/contracts';
import { Effect } from 'effect';

import { documentUrlForAddress } from '../../../lib/browser/documents/document-address.js';
import { documentAddressOf } from '../../../lib/browser/documents/document-grants.js';
import { automaticInstallAllowed } from '../../../lib/browser/engine-installer.js';
import { BrowserTabLimitError, BrowserTabNotFoundError, type ServerBrowser } from '../../../lib/browser/server-browser.js';
import { snapshotUrl } from '../../../lib/browser/stored-tabs.js';
import type { ThingPage } from '../../../lib/overdeck/thing-result.js';

type Browser = Pick<ServerBrowser['Service'], 'openTab' | 'getTab' | 'reload' | 'navigate'>;
type PageFile = Pick<ThingPage, 'path' | 'version'>;

export interface ThingResultTabs {
  /** The tab that shows the page as it is now, or null without a page. Throws the host's errors. */
  readonly show: (browser: Browser, name: string, read: () => Promise<PageFile | null>) => Promise<string | null>;
  /** The last try for this conversation failed, because too many tabs are open. */
  readonly hitLimit: (name: string) => boolean;
}

export function createThingResultTabs(): ThingResultTabs {
  const shown = new Map<string, { readonly tabId: string; readonly version: string }>();
  const limited = new Set<string>();
  /** The last call for each name; the next one waits for it. */
  const queue = new Map<string, Promise<unknown>>();

  const openOf = (browser: Browser, tabId: string): Promise<BrowserTabSnapshot | null> =>
    Effect.runPromise(browser.getTab(tabId)).catch((error: unknown) => {
      if (error instanceof BrowserTabNotFoundError) return null;
      throw error;
    });

  const showNow = async (browser: Browser, name: string, page: PageFile): Promise<string> => {
    const address = pathToFileURL(page.path).href;
    const last = shown.get(name);
    const tab = last ? await openOf(browser, last.tabId) : null;
    if (last && tab) {
      const at = documentAddressOf(snapshotUrl(tab) ?? '');
      const stopped = tab.lifecycle._tag === 'Crashed' || tab.lifecycle._tag === 'Unavailable';
      if (at !== null && last.version === page.version && !stopped) return last.tabId;
      await Effect.runPromise(at === address ? browser.reload(last.tabId) : browser.navigate(last.tabId, await documentUrlForAddress(address)));
      shown.set(name, { tabId: last.tabId, version: page.version });
      return last.tabId;
    }
    shown.delete(name);
    const { tabId } = await Effect.runPromise(browser.openTab({
      owner: { kind: 'conversation', name },
      url: await documentUrlForAddress(address),
      profileId: INCOGNITO_BROWSER_PROFILE_ID,
      render: 'server',
      hidden: true,
    }));
    shown.set(name, { tabId, version: page.version });
    return tabId;
  };

  return {
    hitLimit: (name) => limited.has(name),
    show: (browser, name, read) => {
      const mine = (queue.get(name) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        // Read now, not when the call came: a call that waited must not bring back an older version.
        const page = await read();
        limited.delete(name);
        return page && await showNow(browser, name, page);
      }).catch((error: unknown) => {
        if (error instanceof BrowserTabLimitError) limited.add(name);
        throw error;
      });
      queue.set(name, mine);
      const done = () => void (queue.get(name) === mine && queue.delete(name));
      mine.then(done, done);
      return mine;
    },
  };
}

let shared: ThingResultTabs | null = null;
/** The process's tabs. */
export const sharedThingResultTabs = (): ThingResultTabs => (shared ??= createThingResultTabs());

/** What the page may do with the viewer. `getting` only while this server downloads it by itself, or will. */
export function viewerOf(status: BrowserHostStatus, options: { readonly hitLimit: boolean; readonly automatic?: boolean }): ThingResult['viewer'] {
  if (status.engine.ok) return options.hitLimit && status.tabs.total >= status.tabs.maxTabs ? 'cannot' : 'ready';
  if (status.engine.reason === 'engine_installing') return 'getting';
  const automatic = options.automatic ?? automaticInstallAllowed();
  return status.engine.reason === 'engine_not_installed' && automatic && status.install?._tag !== 'Failed' ? 'getting' : 'cannot';
}
