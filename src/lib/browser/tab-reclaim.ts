/**
 * PAN-7711: the tab limit, and the tabs of finished work that Overdeck closes for a person.
 *
 * One queue (PRD D-7) runs the limit check with its reservation and every close one after another.
 * So two opens never count the same free place, and two closers never take the same tab.
 *
 * At the limit, the oldest unloaded tabs of finished work make room (D-4): as many as are missing,
 * or none when there are not enough. A tab closes only after its address is in the closed-tab store,
 * and only when a second look, with no wait before the close, still finds it free.
 *
 * Every 10 minutes a sweep closes the tabs whose work finished 24 hours ago (D-3). The 24 hours count
 * from the latest of: the work finished, the tab was opened, the tab was last on a screen. The first
 * two survive a restart, so a restart starts no new wait.
 *
 * A tab without a viewer can still be on a screen (D-6): after a restart or a loss of the engine its
 * pane has to attach again. So nothing closes in the first two minutes of the host, nor does a tab
 * that was on a screen less than two minutes ago.
 *
 * Warnings name the tab id and the error's name only (D-9): an error text can hold the address.
 */
import type { BrowserFinishedTabsClosed, BrowserTabSnapshot } from '@overdeck/contracts';

import type { ClosedTabStore } from './closed-tab-store.js';
import type { ServerTab } from './host-types.js';
import { mayClose, type createOpenTabs } from './open-tabs.js';
import { snapshotUrl } from './stored-tabs.js';

/** How long a tab that left a screen, and every tab of a new host, is left alone. */
export const SCREEN_RETURN_MS = 2 * 60_000;

/** How long a tab stays open after its work finished. */
export const FINISHED_TAB_GRACE_MS = 24 * 60 * 60_000;
export const FINISHED_TAB_SWEEP_MS = 10 * 60_000;

export interface TabReclaimDeps {
  readonly tabs: ReadonlyMap<string, ServerTab>;
  readonly openTabs: Pick<ReturnType<typeof createOpenTabs>, 'useOf' | 'inspect' | 'workOf'>;
  /** Every tab, hidden ones included. */
  readonly listTabs: () => Promise<readonly BrowserTabSnapshot[]>;
  readonly maxTabs: () => number;
  /** Absent: no tab is closed, because its address would be lost. */
  readonly closedTabs?: Pick<ClosedTabStore, 'record' | 'remove'> | undefined;
  /** Starts the close before it returns, and resolves once the tab is off the list. */
  readonly closeTab: (snapshot: BrowserTabSnapshot) => Promise<void>;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown error');

/** What the host's hooks know of a tab; a tab without a page has no viewers. */
type GoneTab = Pick<BrowserTabSnapshot, 'tabId'> & Partial<Pick<ServerTab, 'viewers' | 'render'>>;

export function createTabReclaim(deps: TabReclaimDeps) {
  const startedAt = deps.now();
  /** When each tab was last on a screen, in this run of the host. */
  const seen = new Map<string, number>();
  let pendingOpens = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  const failed = (what: string, tabId: string, error: unknown) =>
    deps.warn(`[browser] ${what} of tab ${tabId} failed: ${errorName(error)}`);

  const forgetRow = async (tabId: string, closedTabId: string | null) => {
    if (closedTabId === null) return;
    await deps.closedTabs?.remove(closedTabId).catch((error: unknown) => failed('taking back the closed-tab row', tabId, error));
  };

  /** Whether the tab closed. The caller knows that its work is finished. */
  const closeTab = async (snapshot: BrowserTabSnapshot): Promise<boolean> => {
    const { tabId } = snapshot;
    if (!deps.closedTabs) return false;
    let closedTabId: string | null = null;
    try {
      const page = deps.tabs.get(tabId);
      if ((await deps.openTabs.inspect(snapshot)) !== null) return false;
      closedTabId = await deps.closedTabs.record(snapshot);
      const current = (await deps.listTabs()).find((tab) => tab.tabId === tabId);
      // From here to the close nothing waits, so no viewer, agent or navigation can come between.
      const same = current !== undefined && mayClose(current) && snapshotUrl(current) === snapshotUrl(snapshot) && deps.tabs.get(tabId) === page;
      if (same && deps.openTabs.useOf(tabId) === null) {
        await deps.closeTab(current);
        return true;
      }
    } catch (error) {
      failed('closing', tabId, error);
    }
    await forgetRow(tabId, closedTabId);
    return false;
  };

  const onScreenLately = (tabId: string) => deps.now() - Math.max(startedAt, seen.get(tabId) ?? 0) < SCREEN_RETURN_MS;

  /** Whether one more tab fits, after closing what may close. */
  const makeRoom = async (): Promise<boolean> => {
    const snapshots = await deps.listTabs();
    let missing = snapshots.length + pendingOpens + 1 - deps.maxTabs();
    if (missing <= 0) return true;
    if (!deps.closedTabs) return false;
    const unloaded = snapshots.filter(
      (tab) => tab.lifecycle._tag === 'Unloaded' && !onScreenLately(tab.tabId) && deps.openTabs.useOf(tab.tabId) === null,
    );
    if (unloaded.length < missing) return false;
    const work = await deps.openTabs.workOf(unloaded);
    const finished = unloaded
      .filter((tab) => work(tab).work === 'finished')
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    if (finished.length < missing) return false;
    for (const tab of finished) {
      if (await closeTab(tab)) missing -= 1;
      if (missing === 0) return true;
    }
    return false;
  };

  /** Closes each tab whose work finished long enough ago; one that fails is skipped. */
  const sweep = async (): Promise<void> => {
    if (!deps.closedTabs) return;
    const snapshots = (await deps.listTabs()).filter((tab) => mayClose(tab) && !onScreenLately(tab.tabId));
    const work = await deps.openTabs.workOf(snapshots);
    for (const tab of snapshots) {
      const { work: state, finishedAt } = work(tab);
      // Without a finish time nobody can say that the grace time is over.
      if (state !== 'finished' || finishedAt === null) continue;
      const since = Math.max(finishedAt, Date.parse(tab.createdAt), seen.get(tab.tabId) ?? 0);
      if (deps.now() - since >= FINISHED_TAB_GRACE_MS) await closeTab(tab);
    }
  };
  const timer = setInterval(() => {
    void enqueue(sweep).catch((error: unknown) => deps.warn(`[browser] the sweep of finished tabs failed: ${errorName(error)}`));
  }, FINISHED_TAB_SWEEP_MS);
  timer.unref?.();

  return {
    dispose: (): void => clearInterval(timer),
    /** Whether one more tab would pass `browser.max_tabs`. Closes a tab of finished work first when that makes room. */
    atLimit: (): Promise<boolean> => enqueue(async () => !(await makeRoom())),
    /** Takes a place for a tab that is about to open, or null at the limit. Call the result once the tab is listed, or did not open. */
    reserve: (): Promise<(() => void) | null> =>
      enqueue(async () => {
        if (!(await makeRoom())) return null;
        pendingOpens += 1;
        let held = true;
        return () => {
          if (held) pendingOpens -= 1;
          held = false;
        };
      }),
    /**
     * Closes the tabs of finished work that a person saw in the list, each checked again (WI-6). The two
     * minutes of D-6 do not count: a person asked for it. A tab that is gone already counts as closed.
     */
    closeFinished: (tabIds: readonly string[]): Promise<BrowserFinishedTabsClosed> =>
      enqueue(async () => {
        const asked = new Set(tabIds);
        const snapshots = (await deps.listTabs()).filter((tab) => asked.has(tab.tabId) && mayClose(tab));
        const work = await deps.openTabs.workOf(snapshots);
        for (const tab of snapshots) if (work(tab).work === 'finished') await closeTab(tab);
        const open = new Set((await deps.listTabs()).map((tab) => tab.tabId));
        return { closed: [...asked].filter((id) => !open.has(id)), kept: [...asked].filter((id) => open.has(id)) };
      }),
    onViewersChanged: (tab: Pick<ServerTab, 'tabId' | 'closing'>): void => {
      // A viewer that leaves a closed tab must not bring its entry back.
      if (!tab.closing || seen.has(tab.tabId)) seen.set(tab.tabId, deps.now());
    },
    onTabGone: (tab: GoneTab, closed: boolean): void => {
      if (closed) seen.delete(tab.tabId);
      else if ((tab.viewers ?? 0) > 0 || tab.render === 'desktop') seen.set(tab.tabId, deps.now());
    },
  };
}
