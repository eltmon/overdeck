/**
 * The extension runtime of one open partition (PAN-6048 §5.4, D-2, D-3, D-6, D-14, D-25).
 *
 * Opened by the host seam when an extension-eligible partition opens, before its first tab page
 * exists: it opens the partition's browser CDP session (`context.browser().newBrowserCDPSession()`,
 * probe P11-B), loads Overdeck's manager extension and then every extension turned on in the
 * profile with `Extensions.loadUnpacked`. Chromium forgets runtime-loaded extensions on relaunch
 * (probe P5), so every open loads the set again. A manager that will not load leaves the partition
 * `unsupported` (D-25) and loads nothing else; one extension that fails never fails the others.
 *
 * Live operations run one at a time under the partition lock (D-12): turning an extension off or on
 * goes through the manager's `chrome.management.setEnabled`, which keeps its data (D-3, probe P12);
 * Remove is `Extensions.uninstall`, which deletes it. Closing the partition never uninstalls.
 *
 * Root-session rule (D-14): the browser session sends only `Extensions.*`, `Target.getTargets` and
 * `Target.closeTarget` (`BrowserExtensionSession` refuses anything else); nothing here sends on
 * Playwright's root session.
 */
import type { BrowserExtensionFailure, BrowserExtensionPartitionState } from '@overdeck/contracts';
import type { BrowserContext, Page, Worker } from 'playwright-core';

import { limitBrowserSession, type BrowserExtensionSession } from './browser-session.js';
import { BrowserExtensionError } from './errors.js';
import { watchExtensionWorkers, type ExtensionWorkers } from './extension-workers.js';
import { MANAGER_EXTENSION_ID } from './manager-extension.js';
import type { ExtensionsDecision } from './policy.js';
import type { PrepareExtensionInput, PreparedExtension } from './prepare.js';
import { EMPTY_EXTENSION_GRANTS, pristineExtensionDirectory, type ExtensionInstallStore } from './install-store.js';
import { installPageAdopter, type AdoptionInternals } from './page-adoption.js';
import { createTabIdentity, type TabIdentityResolver } from './tab-identity.js';

/** How long the runtime waits for an extension's service worker to appear. */
export const EXTENSION_WORKER_WAIT_MS = 10_000;

/** One extension's state in this partition. */
export interface PartitionExtension {
  readonly extensionId: string;
  /** The prepared folder it was loaded from; null when preparing failed. */
  readonly directory: string | null;
  /** Running in this partition (loaded and not turned off through the manager). */
  readonly running: boolean;
  /** Why it did not load, with its approved copy; null when it loaded. */
  readonly failure: { readonly code: BrowserExtensionFailure; readonly message: string } | null;
}

export interface PartitionRuntimeStatus {
  readonly profileId: string;
  readonly state: BrowserExtensionPartitionState;
  readonly message: string | null;
}

export interface PartitionExtensionRuntime {
  readonly profileId: string;
  readonly context: BrowserContext;
  readonly status: () => PartitionRuntimeStatus;
  readonly extensions: () => readonly PartitionExtension[];
  /** The browser session, for `Target.getTargets`/`Target.closeTarget` and `Extensions.*`; null when not open. */
  readonly session: () => BrowserExtensionSession | null;
  /** The manager extension's worker, loaded again when it went away. */
  readonly managerWorker: () => Promise<Worker>;
  /** The partition's extension workers (§5.8); null where extensions never run. */
  readonly workers: () => ExtensionWorkers | null;
  /** Maps an Overdeck tab to its `chrome.tabs` id and tab target (D-12). */
  readonly tabIdentity: TabIdentityResolver;
  /** Opens a page the page adopter never adopts (the side-panel helper of D-15). */
  readonly createInternalPage: () => Promise<Page>;
  /** Runs `work` alone among this partition's extension operations (D-12). */
  readonly withLock: <A>(work: () => Promise<A>) => Promise<A>;
  /** Loads it (first time in this partition) or turns it back on. */
  readonly enable: (extensionId: string) => Promise<void>;
  /** Turns it off, keeping its data. */
  readonly disable: (extensionId: string) => Promise<void>;
  /** Uninstalls it from this partition, deleting its data. */
  readonly remove: (extensionId: string) => Promise<void>;
  /** Prepares it again (current grants) and reloads it from its prepared folder. */
  readonly reload: (extensionId: string) => Promise<void>;
  /** D-11, agents: restarts it from the folder it is loaded from; never prepares or copies. */
  readonly restart: (extensionId: string) => Promise<void>;
  /** The live switch (D-6): off turns every user extension off; on loads or re-enables the profile's set. */
  readonly setAllEnabled: (enabled: boolean, offMessage?: string | null) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface PartitionRuntimeDeps {
  readonly store: Pick<ExtensionInstallStore, 'listProfileStates' | 'getInstall' | 'getProfileState'>;
  readonly decide: () => Promise<ExtensionsDecision>;
  /** `~/.overdeck/browser/extensions`. */
  readonly root: string;
  readonly prepare: (input: PrepareExtensionInput) => Promise<PreparedExtension>;
  /** Writes the manager extension and returns its folder. */
  readonly writeManager: (root: string) => Promise<string>;
  readonly warn: (message: string, error?: unknown) => void;
  readonly workerWaitMs?: number;
  /** D-18: links the host manifests of the extensions on in this profile into the partition. */
  readonly linkNativeHosts?: (profileId: string, enabledIds: readonly string[]) => Promise<unknown>;
  /** D-16: what the page adopter needs from the host; no adopter without it. */
  readonly adoption?: {
    readonly internals: () => AdoptionInternals | null;
    readonly hostCreationsSettled: (profileId: string) => Promise<void>;
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A partition where extensions never run: Incognito, Agents (D-5). */
export function ineligiblePartitionRuntime(context: BrowserContext, profileId: string): PartitionExtensionRuntime {
  const refuse = () => Promise.reject(new BrowserExtensionError('profile_ineligible'));
  return {
    profileId,
    context,
    status: () => ({ profileId, state: 'ineligible', message: null }),
    extensions: () => [],
    session: () => null,
    managerWorker: refuse,
    workers: () => null,
    tabIdentity: { resolve: refuse, lastActivatedTabId: () => null, markActivated: () => undefined, forget: () => undefined },
    createInternalPage: refuse,
    withLock: (work) => work(),
    enable: refuse,
    disable: refuse,
    remove: refuse,
    reload: refuse,
    restart: refuse,
    setAllEnabled: async () => undefined,
    close: async () => undefined,
  };
}

/** Opens the extension runtime of an eligible partition. Never throws: a failure is the `unsupported` state. */
export async function openPartitionRuntime(
  context: BrowserContext,
  profileId: string,
  deps: PartitionRuntimeDeps,
): Promise<PartitionExtensionRuntime> {
  let session: BrowserExtensionSession | null = null;
  let state: BrowserExtensionPartitionState = 'loaded';
  let stateMessage: string | null = null;
  let managerDirectory: string | null = null;
  /** Chromium's error when the manager did not load (D-25). */
  let unsupportedDetail: string | null = null;
  const loaded = new Map<string, PartitionExtension>();
  let queue: Promise<unknown> = Promise.resolve();
  const waitMs = deps.workerWaitMs ?? EXTENSION_WORKER_WAIT_MS;

  const withLock = <A>(work: () => Promise<A>): Promise<A> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  const requireSession = () => {
    if (state === 'unsupported' || session === null) {
      throw new BrowserExtensionError('engine_unsupported', unsupportedDetail ?? 'The partition has no extension session.');
    }
    return session;
  };

  const loadUnpacked = async (path: string, expectedId: string) => {
    const answer = (await requireSession().send('Extensions.loadUnpacked', { path })) as { id?: unknown } | undefined;
    if (answer?.id !== expectedId) {
      throw new BrowserExtensionError('load_failed', `Chromium loaded it as ${String(answer?.id)}, not ${expectedId}.`);
    }
  };

  const managerFrom = (workers: readonly Worker[]) =>
    workers.find((worker) => worker.url().startsWith(`chrome-extension://${MANAGER_EXTENSION_ID}/`)) ?? null;

  const waitForManager = async (): Promise<Worker> =>
    managerFrom(context.serviceWorkers()) ??
    (await context.waitForEvent('serviceworker', {
      predicate: (worker) => worker.url().startsWith(`chrome-extension://${MANAGER_EXTENSION_ID}/`),
      timeout: waitMs,
    }));

  const managerWorker = async (): Promise<Worker> => {
    const live = managerFrom(context.serviceWorkers());
    if (live) return live;
    // Another extension with the management permission may have turned the manager off: load it again.
    if (managerDirectory === null) throw new BrowserExtensionError('engine_unsupported', unsupportedDetail ?? undefined);
    await loadUnpacked(managerDirectory, MANAGER_EXTENSION_ID);
    return waitForManager();
  };

  const setEnabled = async (extensionId: string, enabled: boolean) => {
    const worker = await managerWorker();
    await worker.evaluate(
      ([id, on]) => (globalThis as unknown as { chrome: { management: { setEnabled: (id: string, on: boolean) => Promise<void> } } }).chrome.management.setEnabled(id, on),
      [extensionId, enabled] as const,
    );
  };

  const prepareAndLoad = async (extensionId: string) => {
    const install = await deps.store.getInstall(extensionId);
    if (install === null) throw new BrowserExtensionError('not_found', extensionId);
    const granted = (await deps.store.getProfileState(profileId, extensionId))?.granted ?? EMPTY_EXTENSION_GRANTS;
    let directory: string | null = null;
    try {
      directory = (
        await deps.prepare({ pristineDir: pristineExtensionDirectory(deps.root, install), profileId, extensionId, granted, root: deps.root })
      ).directory;
      await loadUnpacked(directory, extensionId);
      loaded.set(extensionId, { extensionId, directory, running: true, failure: null });
    } catch (error) {
      const failure = error instanceof BrowserExtensionError ? error : new BrowserExtensionError('load_failed', message(error));
      loaded.set(extensionId, { extensionId, directory, running: false, failure: { code: failure.code, message: failure.message } });
      throw failure;
    }
  };

  const enableNow = async (extensionId: string) => {
    const current = loaded.get(extensionId);
    if (current?.directory && current.failure === null) {
      await setEnabled(extensionId, true);
      loaded.set(extensionId, { ...current, running: true });
      return;
    }
    await prepareAndLoad(extensionId);
  };

  const disableNow = async (extensionId: string) => {
    const current = loaded.get(extensionId);
    if (!current?.running) return;
    await setEnabled(extensionId, false);
    loaded.set(extensionId, { ...current, running: false });
  };

  const enabledInProfile = async () =>
    (await deps.store.listProfileStates(profileId))
      .filter((row) => row.enabled && row.extensionId !== MANAGER_EXTENSION_ID)
      .map((row) => row.extensionId);

  /** D-18: links the host manifests of the extensions on in this profile; Chromium reads them at connect time. */
  const relinkNativeHosts = async (enabled: boolean) =>
    deps
      .linkNativeHosts?.(profileId, enabled ? await enabledInProfile().catch(() => []) : [])
      .catch((error: unknown) => deps.warn(`[browser] could not link native messaging hosts for ${profileId}:`, error));

  const loadProfileSet = async () => {
    for (const extensionId of await enabledInProfile()) {
      await enableNow(extensionId).catch((error: unknown) => deps.warn(`[browser] extension ${extensionId} did not load in ${profileId}:`, error));
    }
  };

  const tabIdentity = createTabIdentity({ withLock, session: () => session, managerWorker });
  let workers: ExtensionWorkers | null = null;
  let uninstallAdopter: (() => void) | null = null;
  const internalPages = new Set<Page>();
  let internalCreation: Promise<unknown> = Promise.resolve();
  const createInternalPage = async (): Promise<Page> => {
    // Set before the page event fires, so the adopter waits for this page and then skips it.
    const creating = context.newPage();
    internalCreation = creating.catch(() => undefined);
    const page = await creating;
    internalPages.add(page);
    page.once('close', () => internalPages.delete(page));
    return page;
  };

  // ── Open sequence (§5.4) ────────────────────────────────────────────────
  try {
    const browser = context.browser();
    if (browser === null) throw new Error('The partition has no browser connection.');
    session = limitBrowserSession(await browser.newBrowserCDPSession());
    // Watching starts before any extension loads, so no worker's first events are missed.
    workers = watchExtensionWorkers(context, { warn: deps.warn });
    managerDirectory = await deps.writeManager(deps.root);
    await loadUnpacked(managerDirectory, MANAGER_EXTENSION_ID);
  } catch (error) {
    state = 'unsupported';
    unsupportedDetail = message(error);
    stateMessage = new BrowserExtensionError('engine_unsupported', unsupportedDetail).message;
    managerDirectory = null;
  }
  if (state !== 'unsupported') {
    const decision = await deps.decide().catch((error: unknown) => ({ enabled: false, locked: false, message: message(error) }));
    await relinkNativeHosts(decision.enabled);
    if (decision.enabled) {
      await withLock(loadProfileSet);
    } else {
      state = 'off';
      stateMessage = decision.message;
    }
    if (deps.adoption) {
      const adoption = deps.adoption;
      uninstallAdopter = installPageAdopter(context, {
        profileId,
        internals: adoption.internals,
        hostCreationsSettled: () => adoption.hostCreationsSettled(profileId),
        internalCreation: () => internalCreation,
        isInternal: (page) => internalPages.has(page),
        lastActivatedTabId: tabIdentity.lastActivatedTabId,
        isRunningExtension: (extensionId) => loaded.get(extensionId)?.running === true,
      });
    }
  }

  return {
    profileId,
    context,
    status: () => ({ profileId, state, message: stateMessage }),
    extensions: () => [...loaded.values()],
    session: () => session,
    managerWorker,
    workers: () => workers,
    tabIdentity,
    createInternalPage,
    withLock,
    enable: (extensionId) =>
      withLock(async () => {
        requireSession();
        if (state === 'off') throw new BrowserExtensionError('extensions_off');
        // An extension turned on in an open partition reaches its native host without a relaunch.
        await relinkNativeHosts(true);
        await enableNow(extensionId);
      }),
    disable: (extensionId) =>
      withLock(async () => {
        requireSession();
        await disableNow(extensionId);
      }),
    remove: (extensionId) =>
      withLock(async () => {
        if (!loaded.has(extensionId)) return;
        await requireSession().send('Extensions.uninstall', { id: extensionId });
        loaded.delete(extensionId);
      }),
    reload: (extensionId) =>
      withLock(async () => {
        requireSession();
        if (state === 'off') throw new BrowserExtensionError('extensions_off');
        await prepareAndLoad(extensionId);
      }),
    restart: (extensionId) =>
      withLock(async () => {
        requireSession();
        const current = loaded.get(extensionId);
        if (!current?.running || current.directory === null) throw new BrowserExtensionError('not_found', 'It is not running in this profile.');
        await loadUnpacked(current.directory, extensionId);
      }),
    setAllEnabled: (enabled, offMessage = null) =>
      withLock(async () => {
        if (state === 'unsupported') return;
        if (!enabled) {
          for (const extensionId of loaded.keys()) {
            await disableNow(extensionId).catch((error: unknown) => deps.warn(`[browser] could not turn off ${extensionId}:`, error));
          }
          state = 'off';
          stateMessage = offMessage;
          return;
        }
        state = 'loaded';
        stateMessage = null;
        await relinkNativeHosts(true);
        await loadProfileSet();
      }),
    close: async () => {
      const closing = session;
      session = null;
      workers?.close();
      workers = null;
      uninstallAdopter?.();
      uninstallAdopter = null;
      await closing?.detach().catch(() => undefined);
    },
  };
}
