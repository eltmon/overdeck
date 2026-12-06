/**
 * Visits recorded in browser history (PAN-6039 WI-12, D-7, FR-3). For each live page the feature
 * follows the tab's `navigated` events: a `Success` for an http(s) URL other than the URL the tab
 * last recorded is a visit; the same URL later with a title it did not have updates the title
 * only. Hidden tabs record nothing; the host's recorder skips ephemeral profiles and finds the
 * owner's project.
 */
import { Effect, Fiber, Stream } from 'effect';

import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';

const watchers = new WeakMap<ServerTab, Fiber.Fiber<void>>();
const titles = new WeakMap<ServerTab, string>();

const isWebUrl = (url: string) => url.startsWith('http://') || url.startsWith('https://');

function onNavigated(tab: ServerTab, internals: BrowserHostInternals, url: string, title: string): void {
  if (tab.hidden || !isWebUrl(url)) return;
  const visit = { owner: tab.owner, profileId: tab.profileId, url, title };
  if (url !== tab.chrome.lastHistoryUrl) {
    tab.chrome.lastHistoryUrl = url;
    titles.set(tab, title);
    void internals.recordVisit(visit).catch((error: unknown) => internals.warn('[browser] history record failed:', error));
    return;
  }
  if (title !== '' && title !== titles.get(tab)) {
    titles.set(tab, title);
    void internals.recordVisit({ ...visit, titleOnly: true }).catch((error: unknown) => internals.warn('[browser] history title failed:', error));
  }
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const fiber = Effect.runFork(
      Stream.runForEach(internals.manager.events, (event) =>
        Effect.sync(() => {
          if (event.tabId !== tab.tabId || event.type !== 'navigated' || event.snapshot.navStatus._tag !== 'Success') return;
          onNavigated(tab, internals, event.snapshot.navStatus.url, event.snapshot.navStatus.title);
        }),
      ),
    );
    watchers.set(tab, fiber);
  },
  dispose: (tab) => {
    const fiber = watchers.get(tab);
    watchers.delete(tab);
    if (fiber) Effect.runFork(Fiber.interrupt(fiber));
  },
};
