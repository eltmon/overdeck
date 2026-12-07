/**
 * The `BrowserExtensions` Effect service (PAN-6048 §5.14, D-3, D-4, D-6, D-10, D-19): what the admin
 * routes, the pane and Settings do with installed extensions.
 *
 * - `preview` reads a Web Store id (download, CRX3 verification with the publisher proof, safe
 *   unzip) or an unpacked folder (copied), gives the copy a manifest `key` so its id is known before
 *   it loads (the CRX key; for a folder without one, a key derived from the folder path, D-19), and
 *   keeps the copy staged for 10 minutes under a `previewId`.
 * - `install` moves the staged copy to its pristine folder, records it and turns it on in the one
 *   profile the person chose (D-4), loading it at once when that partition is open.
 * - `remove` uninstalls it from every open partition and deletes its prepared folders, pristine
 *   folder and rows, so its data goes too, as in Chrome (D-3).
 * - `reload` restarts it from its prepared folder in every open partition where it is on;
 *   `fromFolder` (people only, D-11) copies an unpacked source folder again first.
 * - `setProfileState` turns it on or off, or pins it, in one profile, live when the partition is open.
 * - `setSwitch` is the `browser.extensions` switch (D-6); a locked policy refuses it.
 * - `grantOptionalPermissions` stores a person's grant and reloads the extension with it (D-10).
 * - Held updates and update checks go through `ExtensionUpdater` (updater.ts).
 *
 * Every failure is a `BrowserExtensionError` with its approved copy.
 */
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

import {
  BROWSER_EXTENSION_LIMITS,
  isBrowserExtensionId,
  parseChromeWebStoreExtensionInput,
  type BrowserExtensionGrants,
  type BrowserExtensionInstallPreview,
  type BrowserExtensionList,
  type BrowserExtensionsStatus,
  type BrowserExtensionView,
  type BrowserTabOwner,
  type BrowserTabSnapshot,
} from '@overdeck/contracts';
import { Context, Effect, Layer } from 'effect';

import { saveBrowserProfileSettings } from '../settings.js';
import { isExtensionEligibleProfile } from '../server-browser-contexts.js';
import { ServerBrowser } from '../server-browser.js';
import { BrowserProfiles } from '../profiles.js';
import { readBrowserExtensionArchive, writeBrowserExtensionArchive } from './archive.js';
import { BrowserExtensionError } from './errors.js';
import {
  browserExtensionsDir,
  createSqliteExtensionInstallStore,
  pristineExtensionDirectory,
  type ExtensionInstallStore,
  type StoredExtension,
} from './install-store.js';
import { MANAGER_EXTENSION_ID } from './manager-extension.js';
import { readBrowserExtensionIconDataUrl, readBrowserExtensionManifest, type BrowserExtensionManifestSummary } from './manifest.js';
import { describeNativeHosts } from './native-hosts.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';
import { summarizeExtensionAccess } from './permission-warnings.js';
import { readExtensionsPolicy, type ExtensionsDecision } from './policy.js';
import { createExtensionUpdater, type ExtensionUpdater } from './updater.js';
import { extensionIdFromManifestKey } from './prepare.js';
import { downloadWebStoreCrx, type WebStoreFetcher } from './web-store.js';

/** How long a staged preview waits for its install. */
export const EXTENSION_PREVIEW_TTL_MS = 10 * 60 * 1000;

export type PreviewInput = { readonly webstore: string } | { readonly folder: string };

export interface BrowserExtensionsDeps {
  readonly store: ExtensionInstallStore;
  /** `~/.overdeck/browser/extensions`. */
  readonly root: string;
  readonly runtime: (profileId: string) => Promise<PartitionExtensionRuntime | null>;
  readonly runtimes: () => Promise<readonly PartitionExtensionRuntime[]>;
  readonly decide: () => Promise<ExtensionsDecision>;
  readonly saveSwitch: (enabled: boolean) => Promise<void>;
  readonly profileExists: (profileId: string) => Promise<boolean>;
  /** The bundled engine's Chromium version, for the Web Store's `prodversion`. */
  readonly engineVersion: () => Promise<string | null>;
  readonly openExtensionPage: (input: { owner: BrowserTabOwner; profileId: string; extensionId: string; page: string }) => Promise<BrowserTabSnapshot>;
  readonly tab: (tabId: string) => Promise<BrowserTabSnapshot>;
  readonly nativeHosts: (extensionId: string) => Promise<{ readonly hosts: { name: string; found: boolean }[]; readonly message: string | null }>;
  readonly updater: () => ExtensionUpdater;
  readonly fetcher?: WebStoreFetcher;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
}

interface Staged {
  readonly extensionId: string;
  readonly source: 'webstore' | 'unpacked';
  readonly sourcePath: string | null;
  readonly directory: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

const fail = (code: BrowserExtensionError['code'], detail?: string) => new BrowserExtensionError(code, detail);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** D-19: the key an unpacked folder without one loads under, fixed by the folder's path. */
export function unpackedManifestKey(sourceDirectory: string): string {
  return createHash('sha256').update(`overdeck-unpacked:${resolve(sourceDirectory)}`).digest('base64');
}

async function folderSize(directory: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    files += 1;
    bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return { files, bytes };
}

async function writeManifestKey(directory: string, key: string): Promise<void> {
  const path = join(directory, 'manifest.json');
  const manifest = JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, '')) as Record<string, unknown>;
  if (typeof manifest.key === 'string' && manifest.key !== '') return;
  await writeFile(path, `${JSON.stringify({ ...manifest, key }, null, 2)}\n`);
}

export function makeBrowserExtensions(deps: BrowserExtensionsDeps) {
  const staged = new Map<string, Staged>();
  const stagingDir = join(deps.root, 'staging');

  const dropStaged = async (previewId: string) => {
    const entry = staged.get(previewId);
    if (!entry) return;
    staged.delete(previewId);
    clearTimeout(entry.timer);
    await rm(entry.directory, { recursive: true, force: true }).catch(() => undefined);
  };

  const summaryOf = async (install: StoredExtension): Promise<BrowserExtensionManifestSummary | null> =>
    readBrowserExtensionManifest(pristineExtensionDirectory(deps.root, install)).catch(() => null);

  const viewOf = async (install: StoredExtension): Promise<BrowserExtensionView> => {
    const summary = await summaryOf(install);
    const name = summary?.name ?? (typeof install.manifest.name === 'string' ? install.manifest.name : install.extensionId);
    const permissions = summary?.permissions ?? [];
    const access = summarizeExtensionAccess(install.manifest);
    const held = deps.updater().held(install.extensionId);
    const native = permissions.includes('nativeMessaging') ? await deps.nativeHosts(install.extensionId) : { hosts: [], message: null };
    return {
      id: install.extensionId,
      name,
      version: install.version,
      source: install.source,
      sourcePath: install.sourcePath,
      description: summary?.description ?? '',
      iconPath: summary?.iconPath ?? null,
      permissions,
      hostPermissions: summary?.hostPermissions ?? [],
      optionalPermissions: summary?.optionalPermissions ?? [],
      optionalHostPermissions: summary?.optionalHostPermissions ?? [],
      optionsPage: summary?.optionsPage ?? null,
      popupPage: summary?.popupPage ?? null,
      sidePanelPage: summary?.sidePanelPage ?? null,
      hasWorker: summary?.worker !== null && summary?.worker !== undefined,
      nativeMessaging: permissions.includes('nativeMessaging'),
      unsupported: access.unsupported,
      installedAt: install.installedAt,
      updatedAt: install.updatedAt,
      profiles: (await deps.store.listProfileStates())
        .filter((row) => row.extensionId === install.extensionId)
        .map((row) => ({ extensionId: row.extensionId, profileId: row.profileId, enabled: row.enabled, pinned: row.pinned, granted: row.granted })),
      heldUpdate: held === null ? null : { version: held.version, newWarnings: [...held.newWarnings] },
      nativeHosts: native.hosts,
      nativeHostsMessage: native.message,
    };
  };

  const requireInstall = async (extensionId: string) => {
    const install = isBrowserExtensionId(extensionId) ? await deps.store.getInstall(extensionId) : null;
    if (install === null) throw fail('not_found');
    return install;
  };

  const view = async (extensionId: string) => viewOf(await requireInstall(extensionId));

  const status = async (): Promise<BrowserExtensionsStatus> => {
    const decision = await deps.decide();
    return {
      enabled: decision.enabled,
      policy: { locked: decision.locked, message: decision.message },
      partitions: (await deps.runtimes()).map((runtime) => runtime.status()),
    };
  };

  const list = async (): Promise<BrowserExtensionList> => ({
    status: await status(),
    extensions: await Promise.all(
      (await deps.store.listInstalls()).filter((install) => install.extensionId !== MANAGER_EXTENSION_ID).map(viewOf),
    ),
  });

  /** Copies an unpacked folder to `target` within the size limits and gives it its key. */
  const copyFolder = async (sourcePath: string, target: string): Promise<{ extensionId: string }> => {
    if (!isAbsolute(sourcePath)) throw fail('invalid_input', 'The folder must be an absolute path.');
    const info = await stat(sourcePath).catch(() => null);
    if (!info?.isDirectory()) throw fail('not_found', `No folder at ${sourcePath}.`);
    const size = await folderSize(sourcePath);
    if (size.files > BROWSER_EXTENSION_LIMITS.maxArchiveEntries || size.bytes > BROWSER_EXTENSION_LIMITS.maxUnpackedBytes) {
      throw fail('archive_too_large');
    }
    const source = await readBrowserExtensionManifest(sourcePath);
    await rm(target, { recursive: true, force: true });
    await cp(sourcePath, target, { recursive: true, dereference: true, filter: (path) => basename(path) !== '.git' });
    const key = source.key ?? unpackedManifestKey(sourcePath);
    await writeManifestKey(target, key);
    return { extensionId: extensionIdFromManifestKey(key) };
  };

  const preview = async (input: PreviewInput): Promise<BrowserExtensionInstallPreview> => {
    const previewId = randomUUID();
    const directory = join(stagingDir, previewId);
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    try {
      let extensionId: string;
      let source: 'webstore' | 'unpacked';
      let sourcePath: string | null = null;
      if ('webstore' in input) {
        const parsed = parseChromeWebStoreExtensionInput(input.webstore);
        if (parsed === null) throw fail('invalid_input');
        const engineVersion = await deps.engineVersion();
        if (engineVersion === null) throw fail('store_unavailable', 'The browser engine is not set up; run pan browser setup.');
        const crx = await downloadWebStoreCrx(parsed, { engineVersion, ...(deps.fetcher ? { fetcher: deps.fetcher } : {}) });
        await writeBrowserExtensionArchive(readBrowserExtensionArchive(crx.archive), directory);
        await writeManifestKey(directory, crx.keyBase64);
        extensionId = crx.extensionId;
        source = 'webstore';
      } else {
        sourcePath = resolve(input.folder);
        extensionId = (await copyFolder(sourcePath, directory)).extensionId;
        source = 'unpacked';
      }
      if ((await deps.store.getInstall(extensionId)) !== null) throw fail('already_installed');
      const summary = await readBrowserExtensionManifest(directory);
      const access = summarizeExtensionAccess(summary.manifest);
      const timer = setTimeout(() => void dropStaged(previewId), EXTENSION_PREVIEW_TTL_MS);
      timer.unref?.();
      staged.set(previewId, { extensionId, source, sourcePath, directory, timer });
      return {
        previewId,
        id: extensionId,
        name: summary.name,
        version: summary.version,
        iconDataUrl: await readBrowserExtensionIconDataUrl(directory, summary.iconPath),
        warnings: access.warnings,
        hostAccess: access.hostAccess,
        unsupported: access.unsupported,
        source,
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error instanceof BrowserExtensionError ? error : fail('manifest_invalid', messageOf(error));
    }
  };

  const requireEligible = async (profileId: string) => {
    if (!isExtensionEligibleProfile(profileId)) throw fail('profile_ineligible');
    if (!(await deps.profileExists(profileId))) throw fail('not_found', `No profile ${profileId}.`);
  };

  const install = async (previewId: string, profileId: string): Promise<BrowserExtensionView> => {
    const entry = staged.get(previewId);
    if (!entry) throw fail('request_not_pending', 'Preview the extension again.');
    await requireEligible(profileId);
    if ((await deps.store.getInstall(entry.extensionId)) !== null) throw fail('already_installed');
    if ((await deps.store.listInstalls()).length >= BROWSER_EXTENSION_LIMITS.maxInstalled) throw fail('limit_reached');
    const summary = await readBrowserExtensionManifest(entry.directory);
    const now = deps.now();
    const stored: StoredExtension = {
      extensionId: entry.extensionId,
      source: entry.source,
      sourcePath: entry.sourcePath,
      version: summary.version,
      manifest: summary.manifest,
      installedAt: now,
      updatedAt: now,
    };
    const pristine = pristineExtensionDirectory(deps.root, stored);
    await rm(pristine, { recursive: true, force: true });
    await mkdir(join(pristine, '..'), { recursive: true, mode: 0o700 });
    await rename(entry.directory, pristine);
    staged.delete(previewId);
    clearTimeout(entry.timer);
    await deps.store.putInstall(stored);
    await deps.store.setProfileState(profileId, entry.extensionId, { enabled: true });
    const runtime = await deps.runtime(profileId);
    if (runtime?.status().state === 'loaded') {
      await runtime.enable(entry.extensionId).catch((error: unknown) => deps.warn(`[browser] ${entry.extensionId} did not load:`, error));
    }
    return viewOf(stored);
  };

  const remove = async (extensionId: string): Promise<void> => {
    const install = await requireInstall(extensionId);
    for (const runtime of await deps.runtimes()) {
      await runtime.remove(extensionId).catch((error: unknown) => deps.warn(`[browser] could not uninstall ${extensionId} from ${runtime.profileId}:`, error));
    }
    for (const profileDir of await readdir(join(deps.root, 'prepared')).catch(() => [] as string[])) {
      await rm(join(deps.root, 'prepared', profileDir, extensionId), { recursive: true, force: true });
    }
    await rm(install.source === 'webstore' ? join(deps.root, 'store', extensionId) : pristineExtensionDirectory(deps.root, install), {
      recursive: true,
      force: true,
    });
    await deps.store.deleteInstall(extensionId);
  };

  /** Reloads it in every open partition where it is on. */
  const reloadEverywhere = async (extensionId: string) => {
    for (const runtime of await deps.runtimes()) {
      const on = (await deps.store.getProfileState(runtime.profileId, extensionId))?.enabled === true;
      if (!on || runtime.status().state !== 'loaded') continue;
      await runtime.reload(extensionId).catch((error: unknown) => deps.warn(`[browser] could not reload ${extensionId} in ${runtime.profileId}:`, error));
    }
  };

  const reload = async (extensionId: string, fromFolder: boolean): Promise<BrowserExtensionView> => {
    const install = await requireInstall(extensionId);
    if (fromFolder) {
      if (install.source !== 'unpacked' || install.sourcePath === null) throw fail('invalid_input', 'Only an unpacked extension reloads from its folder.');
      const target = join(stagingDir, randomUUID());
      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      try {
        const copied = await copyFolder(install.sourcePath, target);
        if (copied.extensionId !== extensionId) throw fail('manifest_invalid', 'The folder now has a different extension id.');
        const summary = await readBrowserExtensionManifest(target);
        const pristine = pristineExtensionDirectory(deps.root, install);
        await rm(pristine, { recursive: true, force: true });
        await rename(target, pristine);
        await deps.store.putInstall({ ...install, version: summary.version, manifest: summary.manifest, updatedAt: deps.now() });
      } finally {
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await reloadEverywhere(extensionId);
    return view(extensionId);
  };

  const setProfileState = async (extensionId: string, profileId: string, patch: { enabled?: boolean; pinned?: boolean }) => {
    await requireInstall(extensionId);
    await requireEligible(profileId);
    await deps.store.setProfileState(profileId, extensionId, patch);
    const runtime = await deps.runtime(profileId);
    if (patch.enabled !== undefined && runtime?.status().state === 'loaded') {
      await (patch.enabled ? runtime.enable(extensionId) : runtime.disable(extensionId)).catch((error: unknown) =>
        deps.warn(`[browser] could not turn ${patch.enabled ? 'on' : 'off'} ${extensionId}:`, error),
      );
    }
    return view(extensionId);
  };

  const setSwitch = async (enabled: boolean): Promise<BrowserExtensionsStatus> => {
    const decision = await deps.decide();
    if (decision.locked) throw fail('policy_denied', decision.message ?? undefined);
    await deps.saveSwitch(enabled);
    const after = await deps.decide();
    for (const runtime of await deps.runtimes()) {
      await runtime.setAllEnabled(after.enabled, after.message).catch((error: unknown) => deps.warn(`[browser] extensions switch in ${runtime.profileId}:`, error));
    }
    return status();
  };

  /** D-10: stores a person's grant in the profile and reloads the extension there with it. */
  const grantOptionalPermissions = async (profileId: string, extensionId: string, request: BrowserExtensionGrants) => {
    await requireInstall(extensionId);
    const current = (await deps.store.getProfileState(profileId, extensionId))?.granted ?? { permissions: [], hostPermissions: [] };
    const granted = {
      permissions: [...new Set([...current.permissions, ...request.permissions])],
      hostPermissions: [...new Set([...current.hostPermissions, ...request.hostPermissions])],
    };
    await deps.store.setProfileState(profileId, extensionId, { granted });
    const runtime = await deps.runtime(profileId);
    if (runtime?.status().state === 'loaded') await runtime.reload(extensionId);
  };

  const openOptions = async (extensionId: string, tabId: string): Promise<BrowserTabSnapshot> => {
    const install = await requireInstall(extensionId);
    const page = (await summaryOf(install))?.optionsPage ?? null;
    if (page === null) throw fail('not_found', 'This extension has no options page.');
    const tab = await deps.tab(tabId).catch(() => {
      throw fail('not_found', `No tab ${tabId}.`);
    });
    return deps.openExtensionPage({ owner: tab.owner, profileId: tab.profileId, extensionId, page });
  };

  /** The icon file, for the icon route; null when it is missing, outside the folder or not a raster image. */
  const icon = async (extensionId: string, query: { size?: string | null; path?: string | null }) => {
    const install = await requireInstall(extensionId);
    const directory = pristineExtensionDirectory(deps.root, install);
    let path = query.path ?? null;
    if (path === null) {
      const icons = install.manifest.icons;
      const sized = icons !== null && typeof icons === 'object' && query.size ? (icons as Record<string, unknown>)[query.size] : undefined;
      path = typeof sized === 'string' ? sized : ((await summaryOf(install))?.iconPath ?? null);
    }
    return path === null ? null : { directory, path };
  };

  return {
    list,
    status,
    view,
    preview,
    install,
    remove,
    reload,
    setProfileState,
    setSwitch,
    grantOptionalPermissions,
    openOptions,
    icon,
    applyHeldUpdate: async (extensionId: string) => {
      await requireInstall(extensionId);
      await deps.updater().applyHeld(extensionId);
      return view(extensionId);
    },
    checkUpdates: () => deps.updater().checkNow(),
    reloadEverywhere,
    /** Drops every staged preview (shutdown, tests). */
    dispose: async () => {
      for (const previewId of [...staged.keys()]) await dropStaged(previewId);
    },
  };
}

export type BrowserExtensionsImpl = ReturnType<typeof makeBrowserExtensions>;

type Lifted<F> = F extends (...args: infer A) => Promise<infer R> ? (...args: A) => Effect.Effect<R, BrowserExtensionError> : never;
type BrowserExtensionsShape = { readonly [K in Exclude<keyof BrowserExtensionsImpl, 'dispose' | 'reloadEverywhere'>]: Lifted<BrowserExtensionsImpl[K]> };

const asError = (cause: unknown) => (cause instanceof BrowserExtensionError ? cause : fail('load_failed', messageOf(cause)));

/** Each Promise operation as an Effect with a `BrowserExtensionError`. */
export function liftBrowserExtensions(impl: BrowserExtensionsImpl): BrowserExtensionsShape {
  const lift =
    <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    (...args: A) =>
      Effect.tryPromise({ try: () => run(...args), catch: asError });
  return {
    list: lift(impl.list),
    status: lift(impl.status),
    view: lift(impl.view),
    preview: lift(impl.preview),
    install: lift(impl.install),
    remove: lift(impl.remove),
    reload: lift(impl.reload),
    setProfileState: lift(impl.setProfileState),
    setSwitch: lift(impl.setSwitch),
    grantOptionalPermissions: lift(impl.grantOptionalPermissions),
    openOptions: lift(impl.openOptions),
    icon: lift(impl.icon),
    applyHeldUpdate: lift(impl.applyHeldUpdate),
    checkUpdates: lift(impl.checkUpdates),
  };
}

export class BrowserExtensions extends Context.Service<BrowserExtensions, BrowserExtensionsShape>()('overdeck/browser/BrowserExtensions') {}

/** The production deps over the host and the profiles service; `updater` is set by the layer. */
export function defaultBrowserExtensionsDeps(
  browser: ServerBrowser['Service'],
  profiles: BrowserProfiles['Service'],
  overrides: Partial<BrowserExtensionsDeps> & Pick<BrowserExtensionsDeps, 'updater'>,
): BrowserExtensionsDeps {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  return {
    store: createSqliteExtensionInstallStore(),
    root: browserExtensionsDir(),
    runtime: (profileId) => run(browser.extensionRuntime(profileId)),
    runtimes: () => run(browser.extensionRuntimes),
    decide: () => readExtensionsPolicy(),
    saveSwitch: async (enabled) => void (await saveBrowserProfileSettings({ extensions: enabled })),
    profileExists: (profileId) => run(profiles.profileExists(profileId).pipe(Effect.orElseSucceed(() => false))),
    engineVersion: async () => {
      const { engine } = await run(browser.status);
      return engine.ok ? engine.version : null;
    },
    openExtensionPage: (input) => run(browser.openExtensionPage(input)),
    tab: (tabId) => run(browser.getTab(tabId)),
    nativeHosts: (extensionId) =>
      describeNativeHosts(extensionId, {
        platform: process.platform,
        homeDir: homedir(),
        extensionsDir: browserExtensionsDir(),
        xdgConfigHome: process.env.XDG_CONFIG_HOME,
      }),
    now: Date.now,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    ...overrides,
  };
}

export const layer = Layer.effect(
  BrowserExtensions,
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    const profiles = yield* BrowserProfiles;
    // The updater reloads through the service, and the service reads the updater: bind them lazily.
    let updater: ExtensionUpdater | null = null;
    const deps = defaultBrowserExtensionsDeps(browser, profiles, {
      updater: () => {
        if (updater === null) throw new Error('The extension updater is not ready.');
        return updater;
      },
    });
    const impl = makeBrowserExtensions(deps);
    const running = createExtensionUpdater({
      store: deps.store,
      root: deps.root,
      engineVersion: deps.engineVersion,
      enabled: async () => (await deps.decide()).enabled,
      reload: impl.reloadEverywhere,
      now: deps.now,
      warn: deps.warn,
    });
    updater = running;
    // D-20: the first check runs 60 s after the engine starts, then every 5 h.
    yield* browser.onEngineStarted(() => running.start());
    return liftBrowserExtensions(impl);
  }),
);
