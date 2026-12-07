/**
 * The browser host's P12 seams (PAN-6048, PRD §5.4): the context hooks that open and drop each
 * partition's extension runtime, and the `ServerBrowser` methods that reach it. Split out of
 * server-browser.ts to keep that file under its size cap.
 *
 * `onContextOpen` runs before `contextFor` resolves, so before any tab page exists. Isolated shared
 * contexts get no runtime; Incognito and Agents get an `ineligible` one (D-5) so the pane can say
 * why. A runtime is dropped when its context closes, on purpose or not; nothing is uninstalled (D-3).
 */
import { homedir } from 'node:os';

import { isBrowserExtensionId, type BrowserTabOwner, type BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';

import { BrowserExtensionError } from './extensions/errors.js';
import { createSqliteExtensionInstallStore, browserExtensionsDir } from './extensions/install-store.js';
import { resolveInsideExtensionDirectory } from './extensions/manifest.js';
import { writeManagerExtension } from './extensions/manager-extension.js';
import {
  ineligiblePartitionRuntime,
  openPartitionRuntime,
  type PartitionExtensionRuntime,
  type PartitionRuntimeDeps,
} from './extensions/partition-runtime.js';
import { linkNativeHosts } from './extensions/native-hosts.js';
import { registerExtensionRuntime } from './extensions/runtime-registry.js';
import { readExtensionsPolicy } from './extensions/policy.js';
import type { AdoptionInternals } from './extensions/page-adoption.js';
import { prepareExtension } from './extensions/prepare.js';
import { browserProfilesDir } from './host-lock.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from './partitions.js';
import { isExtensionEligibleProfile } from './server-browser-contexts.js';

export interface ServerBrowserExtensionSeams {
  /** The extension runtime of the profile's open partition, or null when it is not open. */
  readonly extensionRuntime: (profileId: string) => Effect.Effect<PartitionExtensionRuntime | null>;
  /** Every open partition's runtime. */
  readonly extensionRuntimes: Effect.Effect<readonly PartitionExtensionRuntime[]>;
  /** Calls `listener` whenever the engine starts (its first partition opens), and now when it already runs. */
  readonly onEngineStarted: (listener: () => void) => Effect.Effect<void>;
  /**
   * §5.11: opens one of an extension's pages (its options page) in a new tab of `owner` and
   * `profileId`. Refuses `not_found` when the extension is not on in the profile and `invalid_input`
   * when `page` leaves the extension.
   */
  readonly openExtensionPage: (input: OpenExtensionPageInput) => Effect.Effect<BrowserTabSnapshot, BrowserExtensionError>;
}

export interface OpenExtensionPageInput {
  readonly owner: BrowserTabOwner;
  readonly profileId: string;
  readonly extensionId: string;
  /** A path inside the extension, such as the manifest's options page. */
  readonly page: string;
}

/** `chrome-extension://<id>/<page>` when `page` stays inside the extension, else null. */
export function extensionPageUrl(extensionId: string, page: string): string | null {
  const root = '/extension-root';
  const target = resolveInsideExtensionDirectory(root, page);
  if (target === null || !isBrowserExtensionId(extensionId)) return null;
  return `chrome-extension://${extensionId}/${target.slice(root.length + 1).split('/').map(encodeURIComponent).join('/')}`;
}

export interface ExtensionSeams {
  readonly onContextOpen: (context: BrowserContext, profileId: string, isolationKey: string | undefined) => Promise<void>;
  readonly onContextClosing: (context: BrowserContext, profileId: string) => Promise<void>;
  readonly service: ServerBrowserExtensionSeams;
}

export interface ExtensionSeamsContext {
  readonly warn: (message: string, error?: unknown) => void;
  /** D-16: the host's internals (null until it started) and its in-flight tab pages per partition. */
  readonly adoption?: PartitionRuntimeDeps['adoption'];
  /** Test seam: the runtime's stores and file operations. */
  readonly runtimeDeps?: Partial<PartitionRuntimeDeps>;
}

/**
 * §5.11: opens one of an extension's pages in a new tab through the host's internals. Shared by the
 * `openExtensionPage` seam and the extensions chrome feature (`extensionOptions`).
 */
export async function openExtensionPageIn(
  internals: Pick<AdoptionInternals, 'manager' | 'createTab' | 'persistNewTab'> | null,
  store: Pick<PartitionRuntimeDeps['store'], 'getInstall' | 'getProfileState'>,
  warn: (message: string, error?: unknown) => void,
  input: OpenExtensionPageInput,
): Promise<BrowserTabSnapshot> {
  const url = extensionPageUrl(input.extensionId, input.page);
  if (url === null) throw new BrowserExtensionError('invalid_input', `The page ${JSON.stringify(input.page)} is not inside the extension.`);
  const on = (await store.getInstall(input.extensionId)) !== null && (await store.getProfileState(input.profileId, input.extensionId))?.enabled === true;
  if (!on) throw new BrowserExtensionError('not_found', `It is not turned on in this profile.`);
  if (internals === null) throw new BrowserExtensionError('load_failed', 'The browser is not running.');
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const snapshot = await run(internals.manager.open({ owner: input.owner, profileId: input.profileId }));
  try {
    const tab = await internals.createTab(snapshot);
    internals.persistNewTab(snapshot, url);
    // The omnibox's normalizePreviewUrl refuses chrome-extension: addresses, so the seam navigates itself.
    await tab.page.goto(url, { waitUntil: 'commit' }).catch((error: unknown) => warn(`[browser] could not open ${url}:`, error));
    return snapshot;
  } catch (error) {
    await run(Effect.ignore(internals.manager.close(snapshot.tabId)));
    throw new BrowserExtensionError('load_failed', error instanceof Error ? error.message : String(error));
  }
}

export function makeExtensionSeams(ctx: ExtensionSeamsContext): ExtensionSeams {
  const runtimes = new Map<string, Promise<PartitionExtensionRuntime>>();
  const engineListeners = new Set<() => void>();
  const engineStarted = () => {
    for (const listener of engineListeners) {
      try {
        listener();
      } catch (error) {
        ctx.warn('[browser] extension engine-start listener failed:', error);
      }
    }
  };
  const deps: PartitionRuntimeDeps = {
    store: createSqliteExtensionInstallStore(),
    decide: () => readExtensionsPolicy(),
    root: browserExtensionsDir(),
    prepare: prepareExtension,
    writeManager: writeManagerExtension,
    warn: ctx.warn,
    ...(ctx.adoption ? { adoption: ctx.adoption } : {}),
    linkNativeHosts: (profileId, enabledIds) =>
      linkNativeHosts(partitionDirectory(browserProfilesDir(), profileId, LOCAL_EXECUTION_HOST), enabledIds, {
        platform: process.platform,
        homeDir: homedir(),
        extensionsDir: browserExtensionsDir(),
        xdgConfigHome: process.env.XDG_CONFIG_HOME,
      }),
    ...ctx.runtimeDeps,
  };

  const drop = async (profileId: string, context: BrowserContext) => {
    const pending = runtimes.get(profileId);
    if (!pending) return;
    const runtime = await pending;
    if (runtime.context !== context) return;
    runtimes.delete(profileId);
    await runtime.close();
  };

  const openExtensionPage = (input: OpenExtensionPageInput): Promise<BrowserTabSnapshot> =>
    openExtensionPageIn(deps.adoption?.internals() ?? null, deps.store, ctx.warn, input);

  const settled = async () =>
    (await Promise.all([...runtimes.values()].map((pending) => pending.catch(() => null)))).filter(
      (runtime): runtime is PartitionExtensionRuntime => runtime !== null,
    );

  return {
    onContextOpen: async (context, profileId, isolationKey) => {
      if (isolationKey !== undefined) return;
      if (runtimes.size === 0) engineStarted();
      const opening = isExtensionEligibleProfile(profileId)
        ? openPartitionRuntime(context, profileId, deps)
        : Promise.resolve(ineligiblePartitionRuntime(context, profileId));
      runtimes.set(profileId, opening);
      registerExtensionRuntime(context, opening);
      context.on('close', () => void drop(profileId, context).catch(() => undefined));
      await opening;
    },
    onContextClosing: (context, profileId) => drop(profileId, context),
    service: {
      extensionRuntime: (profileId) => Effect.promise(async () => (await runtimes.get(profileId)?.catch(() => null)) ?? null),
      extensionRuntimes: Effect.promise(settled),
      onEngineStarted: (listener) =>
        Effect.sync(() => {
          engineListeners.add(listener);
          if (runtimes.size > 0) listener();
        }),
      openExtensionPage: (input) =>
        Effect.tryPromise({
          try: () => openExtensionPage(input),
          catch: (cause) =>
            cause instanceof BrowserExtensionError ? cause : new BrowserExtensionError('load_failed', cause instanceof Error ? cause.message : String(cause)),
        }),
    },
  };
}
