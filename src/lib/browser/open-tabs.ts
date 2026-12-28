/**
 * PAN-7711: every open tab of every owner, with the state of the owner's work and whether the tab
 * is in use (PRD D-1, D-2, D-8). Reading the list is no view: it touches neither `lastViewedAt`
 * nor Memory Saver's idle time.
 *
 * "In use" is a reason not to close a tab that the host can see now. The host checks are
 * synchronous (`useOf`); the page itself is asked only for a live tab of finished work, because
 * only such a tab can be closed without a person.
 */
import type { BrowserFinishedTabsClosed, BrowserOpenTab, BrowserOpenTabs, BrowserTabSnapshot, BrowserTabUse } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import type { ServerTab } from './host-types.js';
import type { PageState } from './memory-saver.js';
import { ownerKey, UNKNOWN_OWNER_WORK, type OwnerWork, type OwnerWorkResolver } from './owner-work.js';
import { snapshotUrl } from './stored-tabs.js';

export interface ServerBrowserOpenTabsSeams {
  /** Every open tab, closable ones first. Does not count as a view of any tab. */
  readonly openTabs: Effect.Effect<BrowserOpenTabs>;
  /** Whether one more tab would pass `browser.max_tabs`, after a tab of finished work made room when one can. */
  readonly atTabLimit: Effect.Effect<boolean>;
  /** Closes those of the tabs whose work is finished and that are not in use. */
  readonly closeFinished: (tabIds: readonly string[]) => Effect.Effect<BrowserFinishedTabsClosed>;
  /** PAN-7797: tabs that count as in use, also without a page: a person has to sign in there. */
  readonly keepOpen: (needed: (tabId: string) => boolean) => void;
}

export interface OpenTabsContext {
  readonly tabs: ReadonlyMap<string, ServerTab>;
  /** Pages in the making; a pane is attaching, but the tab has no viewer yet. */
  readonly loads: ReadonlyMap<string, unknown>;
  /** Every tab, hidden ones included. */
  readonly listTabs: () => Promise<readonly BrowserTabSnapshot[]>;
  /** Absent: the work of every owner is unknown, so no tab is closable. */
  readonly ownerWork?: OwnerWorkResolver | undefined;
  readonly probe: (tab: ServerTab) => Promise<PageState>;
  readonly readConfig: () => Pick<NormalizedBrowserConfig, 'maxTabs'>;
}

const USE_OF_PAGE: Record<PageState, BrowserTabUse | null> = {
  edits: 'typing',
  audio: 'audio',
  unknown: 'unknown',
  pdf: null,
  clean: null,
};

/** A stopped tab may show its message on a screen without a viewer, so only these two may be closed for a person. */
export const mayClose = (snapshot: BrowserTabSnapshot): boolean =>
  snapshot.lifecycle._tag === 'Live' || snapshot.lifecycle._tag === 'Unloaded';

const groupOf = (tab: BrowserOpenTab): number => {
  if (tab.closable) return 0;
  return tab.work === 'finished' ? 1 : tab.work === 'unknown' ? 2 : 3;
};

export function createOpenTabs(ctx: OpenTabsContext) {
  let needed: (tabId: string) => boolean = () => false;
  const useOf = (tabId: string): BrowserTabUse | null => {
    const tab = ctx.tabs.get(tabId);
    if (tab && (tab.viewers > 0 || tab.render === 'desktop')) return 'screen';
    if ((tab && tab.protections.size > 0) || needed(tabId)) return 'agent';
    return ctx.loads.has(tabId) ? 'loading' : null;
  };

  /** The host's checks, then the page of a live tab. */
  const inspect = async (snapshot: BrowserTabSnapshot): Promise<BrowserTabUse | null> => {
    const use = useOf(snapshot.tabId);
    const tab = ctx.tabs.get(snapshot.tabId);
    if (use !== null || !tab) return use;
    return USE_OF_PAGE[await ctx.probe(tab)];
  };

  const workOf = async (snapshots: readonly BrowserTabSnapshot[]): Promise<(snapshot: BrowserTabSnapshot) => OwnerWork> => {
    const works = await ctx.ownerWork?.(snapshots.map((snapshot) => snapshot.owner));
    return (snapshot) => works?.get(ownerKey(snapshot.owner)) ?? UNKNOWN_OWNER_WORK;
  };

  const rowOf = async (snapshot: BrowserTabSnapshot, owner: OwnerWork): Promise<BrowserOpenTab> => {
    const use = owner.work === 'finished' ? await inspect(snapshot) : useOf(snapshot.tabId);
    return {
      tabId: snapshot.tabId,
      url: snapshotUrl(snapshot),
      title: snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.title,
      owner: snapshot.owner,
      ownerTitle: owner.title,
      work: owner.work,
      finishedAt: owner.finishedAt === null ? null : new Date(owner.finishedAt).toISOString(),
      openedAt: snapshot.createdAt,
      loaded: snapshot.lifecycle._tag === 'Live',
      hidden: snapshot.hidden,
      use,
      closable: owner.work === 'finished' && use === null && mayClose(snapshot),
    };
  };

  const list = async (): Promise<BrowserOpenTabs> => {
    const snapshots = await ctx.listTabs();
    const work = await workOf(snapshots);
    const tabs = await Promise.all(snapshots.map((snapshot) => rowOf(snapshot, work(snapshot))));
    return {
      maxTabs: ctx.readConfig().maxTabs,
      tabs: tabs.sort((a, b) => groupOf(a) - groupOf(b) || Date.parse(a.openedAt) - Date.parse(b.openedAt)),
    };
  };

  const keepOpen = (next: (tabId: string) => boolean) => void (needed = next);

  return { useOf, inspect, workOf, list, keepOpen };
}
