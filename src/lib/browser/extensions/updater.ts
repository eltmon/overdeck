// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/extensions/web-store/browser-extension-webstore-updater.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/web-store/browser-extension-held-updates.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12, D-20): background updates of Web Store installs.
// Ported: the first check shortly after start then every five hours (unref timers), the
// "update only when its warnings do not grow, else hold it for Review access" rule, and installing
// exactly the held package after a person agrees (the download is checked against the access that
// was shown). Overdeck adaptations: one GET update check per extension (web-store.ts) instead of
// Orca's batched Omaha POST; a new version gets its own pristine folder, every open partition reloads
// it from a fresh prepared folder, and the old version's folder is deleted; held updates live in
// memory and are found again by the next check, as in Orca. Unpacked extensions never auto-update.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts';

import { readBrowserExtensionArchive, writeBrowserExtensionArchive } from './archive.js';
import type { VerifiedCrx } from './crx.js';
import { BrowserExtensionError } from './errors.js';
import { pristineExtensionDirectory, type ExtensionInstallStore, type StoredExtension } from './install-store.js';
import { readBrowserExtensionManifest } from './manifest.js';
import {
  describeBrowserExtensionAccess,
  hasBrowserExtensionWarnings,
  newBrowserExtensionWarnings,
  samePermissionSummary,
  summarizeManifestPermissions,
  type BrowserExtensionAccessLists,
} from './permission-warnings.js';
import { checkWebStoreUpdate, compareExtensionVersions, downloadWebStoreCrx, type WebStoreFetcher, type WebStoreUpdate } from './web-store.js';
import { isLowData } from '../../network/data-mode.js';

/** Held updates and update checks, as the service reaches them. */
export interface ExtensionUpdater {
  readonly held: (extensionId: string) => { readonly version: string; readonly newWarnings: readonly string[] } | null;
  readonly applyHeld: (extensionId: string) => Promise<void>;
  readonly checkNow: () => Promise<{ readonly checked: number; readonly held: number; readonly updated: number }>;
}

export interface ExtensionUpdaterDeps {
  readonly store: Pick<ExtensionInstallStore, 'listInstalls' | 'getInstall' | 'putInstall'>;
  /** `~/.overdeck/browser/extensions`. */
  readonly root: string;
  readonly engineVersion: () => Promise<string | null>;
  /** The `browser.extensions` switch; nothing updates while it is off. */
  readonly enabled: () => Promise<boolean>;
  /** Reloads the extension in every open partition where it is on. */
  readonly reload: (extensionId: string) => Promise<void>;
  /** Downloads and verifies an update package (defaults to the Web Store client). */
  readonly download?: (extensionId: string, update: { readonly url: string; readonly sha256: string | null; readonly engineVersion: string }) => Promise<VerifiedCrx>;
  readonly fetcher?: WebStoreFetcher;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
}

interface HeldUpdate {
  readonly version: string;
  readonly update: WebStoreUpdate;
  readonly access: BrowserExtensionAccessLists;
  readonly newWarnings: readonly string[];
}

export interface RunningExtensionUpdater extends ExtensionUpdater {
  /** Checks 60 s from now, then every 5 h; does nothing once started. */
  readonly start: () => void;
  readonly stop: () => void;
}

export function createExtensionUpdater(deps: ExtensionUpdaterDeps): RunningExtensionUpdater {
  const held = new Map<string, HeldUpdate>();
  const busy = new Set<string>();
  let checking: Promise<{ checked: number; held: number; updated: number }> | null = null;
  let timers: { first: ReturnType<typeof setTimeout>; every: ReturnType<typeof setInterval> | null } | null = null;

  const download =
    deps.download ??
    ((extensionId: string, update: { url: string; sha256: string | null; engineVersion: string }) =>
      downloadWebStoreCrx(extensionId, { engineVersion: update.engineVersion, url: update.url, sha256: update.sha256, ...(deps.fetcher ? { fetcher: deps.fetcher } : {}) }));

  /** Downloads, verifies and unpacks the update into a staging folder with its key set. */
  const stage = async (install: StoredExtension, update: WebStoreUpdate, engineVersion: string) => {
    const crx = await download(install.extensionId, { url: update.codebase, sha256: update.sha256, engineVersion });
    const directory = join(deps.root, 'staging', randomUUID());
    await mkdir(join(deps.root, 'staging'), { recursive: true, mode: 0o700 });
    try {
      await writeBrowserExtensionArchive(readBrowserExtensionArchive(crx.archive), directory);
      const manifestPath = join(directory, 'manifest.json');
      const manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^﻿/, '')) as Record<string, unknown>;
      if (typeof manifest.key !== 'string' || manifest.key === '') {
        await writeFile(manifestPath, `${JSON.stringify({ ...manifest, key: crx.keyBase64 }, null, 2)}\n`);
      }
      const summary = await readBrowserExtensionManifest(directory);
      return { directory, summary, access: summarizeManifestPermissions(summary.manifest) };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  /** Makes the staged version the installed one and reloads it where it runs. */
  const commit = async (install: StoredExtension, staged: Awaited<ReturnType<typeof stage>>) => {
    const next: StoredExtension = { ...install, version: staged.summary.version, manifest: staged.summary.manifest, updatedAt: deps.now() };
    const target = pristineExtensionDirectory(deps.root, next);
    const previous = pristineExtensionDirectory(deps.root, install);
    await rm(target, { recursive: true, force: true });
    await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
    await rename(staged.directory, target);
    await deps.store.putInstall(next);
    await deps.reload(install.extensionId);
    if (previous !== target) await rm(previous, { recursive: true, force: true });
  };

  /** Applies an offered update now, or holds it when its warnings grow (as Chrome does). */
  const apply = async (install: StoredExtension, update: WebStoreUpdate, engineVersion: string): Promise<'updated' | 'held' | 'none'> => {
    const staged = await stage(install, update, engineVersion);
    if (compareExtensionVersions(staged.summary.version, install.version) <= 0) {
      await rm(staged.directory, { recursive: true, force: true });
      return 'none';
    }
    const added = newBrowserExtensionWarnings(staged.access, summarizeManifestPermissions(install.manifest));
    if (hasBrowserExtensionWarnings(added)) {
      await rm(staged.directory, { recursive: true, force: true });
      held.set(install.extensionId, {
        version: staged.summary.version,
        update,
        access: staged.access,
        newWarnings: describeBrowserExtensionAccess(added.permissions, added.hostPermissions),
      });
      return 'held';
    }
    await commit(install, staged);
    held.delete(install.extensionId);
    return 'updated';
  };

  const checkNowOnce = async () => {
    const counts = { checked: 0, held: 0, updated: 0 };
    if (!(await deps.enabled().catch(() => false))) return counts;
    const engineVersion = await deps.engineVersion();
    if (engineVersion === null) return counts;
    const installs = (await deps.store.listInstalls()).filter((install) => install.source === 'webstore');
    for (const install of installs) {
      if (busy.has(install.extensionId)) continue;
      busy.add(install.extensionId);
      try {
        counts.checked += 1;
        const update = await checkWebStoreUpdate(install.extensionId, install.version, { engineVersion, ...(deps.fetcher ? { fetcher: deps.fetcher } : {}) });
        if (update === null) {
          held.delete(install.extensionId);
          continue;
        }
        // Why skip a held version: it would download again only to be held again.
        if (held.get(install.extensionId)?.version === update.version) {
          counts.held += 1;
          continue;
        }
        const outcome = await apply(install, update, engineVersion);
        if (outcome === 'held') counts.held += 1;
        if (outcome === 'updated') counts.updated += 1;
      } catch (error) {
        deps.warn(`[browser] updating extension ${install.extensionId} failed:`, error);
      } finally {
        busy.delete(install.extensionId);
      }
    }
    return counts;
  };

  const checkNow = () => {
    checking ??= checkNowOnce().finally(() => {
      checking = null;
    });
    return checking;
  };

  return {
    held: (extensionId) => {
      const entry = held.get(extensionId);
      return entry === undefined ? null : { version: entry.version, newWarnings: entry.newWarnings };
    },
    /** Review access → Update: installs exactly the held package, refusing one whose access changed. */
    applyHeld: async (extensionId) => {
      const entry = held.get(extensionId);
      const install = await deps.store.getInstall(extensionId);
      if (entry === undefined || install?.source !== 'webstore') {
        held.delete(extensionId);
        throw new BrowserExtensionError('request_not_pending', 'No update is waiting for this extension.');
      }
      const engineVersion = await deps.engineVersion();
      if (engineVersion === null) throw new BrowserExtensionError('store_unavailable', 'The browser engine is not set up; run pan browser setup.');
      busy.add(extensionId);
      try {
        const staged = await stage(install, entry.update, engineVersion);
        held.delete(extensionId);
        if (!samePermissionSummary(staged.access, entry.access)) {
          await rm(staged.directory, { recursive: true, force: true });
          throw new BrowserExtensionError('download_failed', 'The update changed since Overdeck checked it; it will be offered again.');
        }
        await commit(install, staged);
      } finally {
        busy.delete(extensionId);
      }
    },
    checkNow,
    start: () => {
      if (timers !== null) return;
      const run = () => {
        // PAN-7396: a check may download packages, so the timer skips it in low-data mode. By hand it runs.
        if (isLowData()) return;
        void checkNow().catch((error: unknown) => deps.warn('[browser] extension update check failed:', error));
      };
      // The first check runs 60 s after start; the next ones every 5 h after it.
      const first = setTimeout(() => {
        if (timers === null) return;
        const every = setInterval(run, BROWSER_EXTENSION_LIMITS.updateIntervalMs);
        every.unref?.();
        timers.every = every;
        run();
      }, BROWSER_EXTENSION_LIMITS.firstUpdateDelayMs);
      first.unref?.();
      timers = { first, every: null };
    },
    stop: () => {
      if (timers === null) return;
      clearTimeout(timers.first);
      if (timers.every !== null) clearInterval(timers.every);
      timers = null;
    },
  };
}
