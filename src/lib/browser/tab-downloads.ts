/**
 * A tab's downloads (PAN-6039 WI-14, D-9, FR-11). Each page download is saved to the server's
 * downloads folder (`browser.downloads_dir`) under a name of its own: `name.ext`, else
 * `name (1).ext`, `name (2).ext`, … (each reserved with an exclusive create, so two downloads
 * never share a file). The tab keeps its 20 newest downloads in memory — the files are user
 * data and stay on disk; the list is not — and sends them as a `downloads` output to every
 * viewer on each change and on attach. A link that starts a download leaves the tab on the page
 * it was showing.
 *
 * The download routes (routes/browser-downloads.ts) find a download with `findTabDownload`.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import { BROWSER_DOWNLOADS_PER_TAB, type BrowserDownloadItem } from '@overdeck/contracts';
import type { Download } from 'playwright-core';

import { pushChromeOutput } from './chrome-output.js';
import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';
import { reportLoaded } from './tab-page.js';

export interface TabDownload {
  item: BrowserDownloadItem;
  /** Where the file is saved; null until a name is reserved. */
  path: string | null;
  readonly download: Download;
}

interface TabDownloads {
  readonly tab: ServerTab;
  readonly entries: TabDownload[];
  readonly onDownload: (download: Download) => void;
}

/** The live tabs' downloads by tab id; the routes read it. */
const byTab = new Map<string, TabDownloads>();

/** A file name with no folder part and no characters a file system refuses. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[/\\\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return cleaned === '' ? 'download' : cleaned.slice(0, 200);
}

/** Creates `name.ext`, else `name (n).ext`, in `dir` and returns its path; never overwrites a file. */
export async function reserveDownloadPath(dir: string, fileName: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const name = safeFileName(fileName);
  const ext = extname(name);
  const stem = ext === '' ? name : name.slice(0, -ext.length);
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const path = join(dir, attempt === 0 ? name : `${stem} (${attempt})${ext}`);
    try {
      const handle = await open(path, 'wx');
      await handle.close();
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`No free name for ${name} in ${dir}`);
}

const pushList = (state: TabDownloads) =>
  pushChromeOutput(state.tab, { type: 'downloads', items: state.entries.map((entry) => entry.item) });

const update = (state: TabDownloads, entry: TabDownload, patch: Partial<BrowserDownloadItem>) => {
  entry.item = { ...entry.item, ...patch };
  pushList(state);
};

async function onDownload(state: TabDownloads, internals: BrowserHostInternals, download: Download): Promise<void> {
  const { tab } = state;
  // A link that downloads ends its navigation without a new page: the tab keeps the page it shows.
  if (tab.loading) {
    tab.loading = false;
    void reportLoaded(internals, tab);
  }
  const entry: TabDownload = {
    download,
    path: null,
    item: {
      id: randomUUID(),
      fileName: safeFileName(download.suggestedFilename()),
      url: download.url(),
      state: 'inProgress',
      sizeBytes: null,
      startedAt: new Date(internals.now()).toISOString(),
      completedAt: null,
      error: null,
    },
  };
  state.entries.push(entry);
  // The newest 20 stay listed; the files of older ones stay on disk.
  if (state.entries.length > BROWSER_DOWNLOADS_PER_TAB) state.entries.splice(0, state.entries.length - BROWSER_DOWNLOADS_PER_TAB);
  pushList(state);
  try {
    const path = await reserveDownloadPath(internals.readConfig().downloadsDir, entry.item.fileName);
    entry.path = path;
    update(state, entry, { fileName: basename(path) });
    await download.saveAs(path);
    update(state, entry, { state: 'completed', sizeBytes: (await stat(path)).size, completedAt: new Date(internals.now()).toISOString() });
  } catch (error) {
    const failure = await download.failure().catch(() => null);
    if (entry.path) await rm(entry.path, { force: true }).catch(() => undefined);
    entry.path = null;
    const cancelled = entry.item.state === 'cancelled' || failure === 'canceled';
    update(state, entry, {
      state: cancelled ? 'cancelled' : 'failed',
      completedAt: new Date(internals.now()).toISOString(),
      error: cancelled ? null : (failure ?? (error instanceof Error ? error.message : String(error))),
    });
  }
}

/** The tab's download, or null when the tab or the download is not known. */
export function findTabDownload(tabId: string, downloadId: string): TabDownload | null {
  return byTab.get(tabId)?.entries.find((entry) => entry.item.id === downloadId) ?? null;
}

/** Cancels an in-progress download; false when it is not in progress. */
export async function cancelTabDownload(tabId: string, downloadId: string): Promise<boolean> {
  const state = byTab.get(tabId);
  const entry = state?.entries.find((candidate) => candidate.item.id === downloadId);
  if (!state || !entry || entry.item.state !== 'inProgress') return false;
  update(state, entry, { state: 'cancelled' });
  await entry.download.cancel().catch(() => undefined);
  return true;
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const state: TabDownloads = {
      tab,
      entries: byTab.get(tab.tabId)?.entries ?? [],
      onDownload: (download) => {
        void onDownload(state, internals, download).catch((error: unknown) => internals.warn('[browser] download failed:', error));
      },
    };
    byTab.set(tab.tabId, state);
    tab.page.on('download', state.onDownload);
  },
  onAttach: async (tab, viewer) => {
    const state = byTab.get(tab.tabId);
    if (state && state.entries.length > 0) viewer.push({ type: 'downloads', items: state.entries.map((entry) => entry.item) });
  },
  dispose: (tab) => {
    const state = byTab.get(tab.tabId);
    if (!state || state.tab !== tab) return;
    tab.page.off('download', state.onDownload);
    // A replacement page (crash, free) keeps the tab's list; a closed tab's goes.
    if (tab.closing) byTab.delete(tab.tabId);
  },
};
