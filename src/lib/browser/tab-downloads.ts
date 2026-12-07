// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
// upstream: apps/desktop/src/preview/Manager.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
/**
 * A tab's downloads (PAN-6039 WI-14, D-9, FR-11). Each page download is saved to the server's
 * downloads folder (`browser.downloads_dir`) under a name of its own: `name.ext`, else
 * `name (1).ext`, `name (2).ext`, … (each reserved with an exclusive create, so two downloads
 * never share a file). The tab keeps its 20 newest downloads in memory — the files are user
 * data and stay on disk; the list is not — and sends them as a `downloads` output to every
 * viewer on each change and on attach. A link that starts a download leaves the tab on the page
 * it was showing.
 *
 * The download routes (routes/browser-downloads.ts) find a download with `findTabDownload`. The
 * context menu's "Save image" (`saveUrlAsDownload`) fetches through the tab's context and is
 * listed the same way.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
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
  /** Null for a download the host fetched itself (Save image). */
  readonly download: Download | null;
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

/** Lists a new in-progress download; the newest 20 stay listed (older files stay on disk). */
function addEntry(state: TabDownloads, internals: BrowserHostInternals, download: Download | null, fileName: string, url: string): TabDownload {
  const entry: TabDownload = {
    download,
    path: null,
    item: {
      id: randomUUID(),
      fileName: safeFileName(fileName),
      url,
      state: 'inProgress',
      sizeBytes: null,
      startedAt: new Date(internals.now()).toISOString(),
      completedAt: null,
      error: null,
    },
  };
  state.entries.push(entry);
  if (state.entries.length > BROWSER_DOWNLOADS_PER_TAB) state.entries.splice(0, state.entries.length - BROWSER_DOWNLOADS_PER_TAB);
  pushList(state);
  return entry;
}

async function onDownload(state: TabDownloads, internals: BrowserHostInternals, download: Download): Promise<void> {
  const { tab } = state;
  // A link that downloads ends its navigation without a new page: the tab keeps the page it shows.
  if (tab.loading) {
    tab.loading = false;
    void reportLoaded(internals, tab);
  }
  const entry = addEntry(state, internals, download, download.suggestedFilename(), download.url());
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

/** The file name a URL suggests: its last path segment, else `image`. */
const urlFileName = (url: string) => {
  const parsed = URL.parse(url);
  const last = parsed ? decodeURIComponent(parsed.pathname.split('/').at(-1) ?? '') : '';
  return last === '' ? 'image' : last;
};

/**
 * Saves a URL through the tab's own browser context as a download of the tab (the context
 * menu's "Save image"), listed like a page download. Resolves once it is saved or failed.
 */
export async function saveUrlAsDownload(tab: ServerTab, internals: BrowserHostInternals, url: string): Promise<void> {
  const state = byTab.get(tab.tabId);
  if (!state) return;
  const entry = addEntry(state, internals, null, urlFileName(url), url);
  try {
    const response = await tab.page.context().request.get(url, { timeout: 30_000, maxRedirects: 5 });
    if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
    const body = await response.body();
    const path = await reserveDownloadPath(internals.readConfig().downloadsDir, entry.item.fileName);
    entry.path = path;
    await writeFile(path, body);
    update(state, entry, {
      fileName: basename(path),
      state: 'completed',
      sizeBytes: body.length,
      completedAt: new Date(internals.now()).toISOString(),
    });
  } catch (error) {
    if (entry.path) await rm(entry.path, { force: true }).catch(() => undefined);
    entry.path = null;
    update(state, entry, {
      state: 'failed',
      completedAt: new Date(internals.now()).toISOString(),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * PAN-6043 (D-12): saves bytes the host made (a printed page) as a download of the tab, listed in
 * the downloads shelf like a page download. Resolves once it is saved or failed.
 */
export async function saveBufferAsDownload(tab: ServerTab, internals: BrowserHostInternals, fileName: string, buffer: Uint8Array): Promise<void> {
  const state = byTab.get(tab.tabId);
  if (!state) return;
  const entry = addEntry(state, internals, null, fileName, tab.page.url());
  try {
    const path = await reserveDownloadPath(internals.readConfig().downloadsDir, entry.item.fileName);
    entry.path = path;
    await writeFile(path, buffer);
    update(state, entry, {
      fileName: basename(path),
      state: 'completed',
      sizeBytes: buffer.byteLength,
      completedAt: new Date(internals.now()).toISOString(),
    });
  } catch (error) {
    if (entry.path) await rm(entry.path, { force: true }).catch(() => undefined);
    entry.path = null;
    update(state, entry, {
      state: 'failed',
      completedAt: new Date(internals.now()).toISOString(),
      error: error instanceof Error ? error.message : String(error),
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
  if (!state || !entry || entry.item.state !== 'inProgress' || entry.download === null) return false;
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
