/**
 * Pages an extension opens become Overdeck tabs (PAN-6048 §5.9, D-16).
 *
 * `chrome.tabs.create`, `chrome.windows.create` and `runtime.openOptionsPage` open pages with no
 * Overdeck opener (probe P11-E). On the partition's `page` event the adopter waits for the runtime's
 * in-flight internal page (the side-panel helper of D-15) and for the host's in-flight tab pages,
 * then leaves alone: internal pages, pages a tab already owns, and pages with an opener (P1
 * `popups.ts` adopts those through `page.on('popup')`). Every other page becomes a tab of the owner
 * of the partition's last-activated tab (else floating), with no `openerTabId`, through the same
 * calls `popups.ts` makes. At `browser.max_tabs` the page is closed and the last-activated tab gets
 * `popupBlocked { reason: 'tab_limit_reached' }`. A `chrome-extension://` page is kept only when its
 * extension runs in the profile; other denied schemes are closed as `isDeniedPopupUrl` closes them.
 */
import { Effect } from 'effect';
import type { BrowserContext, Page } from 'playwright-core';

import type { BrowserHostInternals } from '../host-types.js';
import { isDeniedPopupUrl } from '../popups.js';

export type AdoptionInternals = Pick<BrowserHostInternals, 'tabs' | 'manager' | 'createTab' | 'persistNewTab' | 'atTabLimit' | 'warn'>;

export interface PageAdopterDeps {
  readonly profileId: string;
  /** The host's internals, or null before the host finished starting. */
  readonly internals: () => AdoptionInternals | null;
  /** Resolves once the host is making no tab page in this partition. */
  readonly hostCreationsSettled: () => Promise<void>;
  /** Resolves once the runtime's in-flight internal page exists. */
  readonly internalCreation: () => Promise<unknown>;
  readonly isInternal: (page: Page) => boolean;
  readonly lastActivatedTabId: () => string | null;
  readonly isRunningExtension: (extensionId: string) => boolean;
}

const EXTENSION_URL = /^chrome-extension:\/\/([a-p]{32})\//;

/** Whether an extension-opened page may stay: its own extension's pages, web pages, not denied schemes. */
export function isAdoptableUrl(url: string, isRunningExtension: (extensionId: string) => boolean): boolean {
  if (/^chrome-extension:/i.test(url)) {
    const extensionId = EXTENSION_URL.exec(url)?.[1];
    return extensionId !== undefined && isRunningExtension(extensionId);
  }
  return !isDeniedPopupUrl(url);
}

/** Adopts one page; resolves when it was adopted, left alone or closed. */
export async function adoptExtensionPage(page: Page, deps: PageAdopterDeps): Promise<'adopted' | 'skipped' | 'closed'> {
  await deps.internalCreation().catch(() => undefined);
  if (deps.isInternal(page)) return 'skipped';
  await deps.hostCreationsSettled();
  const internals = deps.internals();
  if (internals === null || page.isClosed()) return 'skipped';
  if ([...internals.tabs.values()].some((tab) => tab.page === page)) return 'skipped';
  if ((await page.opener().catch(() => null)) !== null) return 'skipped';

  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const close = async () => {
    await page.close().catch(() => undefined);
    return 'closed' as const;
  };
  const url = page.url();
  if (!isAdoptableUrl(url, deps.isRunningExtension)) return close();
  const lastId = deps.lastActivatedTabId();
  const last = lastId === null ? undefined : internals.tabs.get(lastId);
  if (await internals.atTabLimit()) {
    if (last) await run(Effect.ignore(internals.manager.popupBlocked({ openerTabId: last.tabId, reason: 'tab_limit_reached' })));
    return close();
  }
  try {
    const snapshot = await run(
      internals.manager.open({
        owner: last?.owner ?? { kind: 'floating' },
        profileId: deps.profileId,
        ...(/^https?:/i.test(url) ? { navStatus: { _tag: 'Loading', url, title: '' } } : {}),
      }),
    );
    try {
      await internals.createTab(snapshot, { adopted: page });
      internals.persistNewTab(snapshot, /^https?:/i.test(url) ? url : null);
      return 'adopted';
    } catch (error) {
      await run(Effect.ignore(internals.manager.close(snapshot.tabId)));
      throw error;
    }
  } catch (error) {
    internals.warn('[browser] could not adopt a page an extension opened:', error);
    return close();
  }
}

/** Installs the adopter on the partition; returns the uninstall. */
export function installPageAdopter(context: BrowserContext, deps: PageAdopterDeps): () => void {
  const onPage = (page: Page) => void adoptExtensionPage(page, deps).catch((error: unknown) => deps.internals()?.warn('[browser] page adoption failed:', error));
  context.on('page', onPage);
  return () => context.off('page', onPage);
}
