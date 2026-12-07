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

import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';

import { createSqliteExtensionInstallStore, browserExtensionsDir } from './extensions/install-store.js';
import { writeManagerExtension } from './extensions/manager-extension.js';
import {
  ineligiblePartitionRuntime,
  openPartitionRuntime,
  type PartitionExtensionRuntime,
  type PartitionRuntimeDeps,
} from './extensions/partition-runtime.js';
import { linkNativeHosts } from './extensions/native-hosts.js';
import { readExtensionsPolicy } from './extensions/policy.js';
import { prepareExtension } from './extensions/prepare.js';
import { browserProfilesDir } from './host-lock.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from './partitions.js';
import { isExtensionEligibleProfile } from './server-browser-contexts.js';

export interface ServerBrowserExtensionSeams {
  /** The extension runtime of the profile's open partition, or null when it is not open. */
  readonly extensionRuntime: (profileId: string) => Effect.Effect<PartitionExtensionRuntime | null>;
  /** Every open partition's runtime. */
  readonly extensionRuntimes: Effect.Effect<readonly PartitionExtensionRuntime[]>;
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

export function makeExtensionSeams(ctx: ExtensionSeamsContext): ExtensionSeams {
  const runtimes = new Map<string, Promise<PartitionExtensionRuntime>>();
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

  const settled = async () =>
    (await Promise.all([...runtimes.values()].map((pending) => pending.catch(() => null)))).filter(
      (runtime): runtime is PartitionExtensionRuntime => runtime !== null,
    );

  return {
    onContextOpen: async (context, profileId, isolationKey) => {
      if (isolationKey !== undefined) return;
      const opening = isExtensionEligibleProfile(profileId)
        ? openPartitionRuntime(context, profileId, deps)
        : Promise.resolve(ineligiblePartitionRuntime(context, profileId));
      runtimes.set(profileId, opening);
      context.on('close', () => void drop(profileId, context).catch(() => undefined));
      await opening;
    },
    onContextClosing: (context, profileId) => drop(profileId, context),
    service: {
      extensionRuntime: (profileId) => Effect.promise(async () => (await runtimes.get(profileId)?.catch(() => null)) ?? null),
      extensionRuntimes: Effect.promise(settled),
    },
  };
}
