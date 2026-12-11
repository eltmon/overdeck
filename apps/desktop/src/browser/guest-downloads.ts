/**
 * PAN-6050 WI-13 (P14 D-11): where a native tab's downloads go.
 *
 * - While Playwright is connected it sets a download folder through the relay
 *   (`Browser.setDownloadBehavior`); the file is placed there under the download's guid, and the
 *   server's own download handling (P3's shelf, `name (n).ext`, the agent folder) takes over.
 * - Otherwise the desktop saves it into `browser.downloads_dir` as `name.ext`, or `name (n).ext`
 *   when that exists, and reports `download` events that feed P3's shelf.
 */
import { closeSync, mkdirSync, openSync } from "node:fs";
import * as Path from "node:path";

import type { DesktopBrowserEvent } from "@overdeck/contracts";
import type { DownloadItem, WebContents } from "electron";

/** A file name with no folder part and no characters a file system refuses (tab-downloads.ts). */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[/\\\u0000-\u001f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  return cleaned === "" ? "download" : cleaned.slice(0, 200);
}

/**
 * Creates `name.ext`, else `name (n).ext`, in `dir` and returns its path; never overwrites a file.
 * Synchronous on purpose: Electron asks for a save dialog unless `will-download` sets the path
 * before it returns (desktop main; no child process).
 */
export function reserveDownloadPath(dir: string, fileName: string): string {
  mkdirSync(dir, { recursive: true });
  const name = safeFileName(fileName);
  const ext = Path.extname(name);
  const stem = ext === "" ? name : name.slice(0, -ext.length);
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const path = Path.join(dir, attempt === 0 ? name : `${stem} (${attempt})${ext}`);
    try {
      closeSync(openSync(path, "wx"));
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`No free name for ${name} in ${dir}`);
}

export interface GuestDownloadsDeps {
  /** The host's agent placement (folder + guid); true when it placed the file. */
  readonly placeForPlaywright: (source: WebContents, item: DownloadItem) => boolean;
  readonly tabIdOf: (source: WebContents) => string | undefined;
  /** The tab's downloads folder from its createTab. */
  readonly downloadsDirOf: (tabId: string) => string | undefined;
  readonly emit: (event: DesktopBrowserEvent) => void;
}

let sequence = 0;

/** The `will-download` handler of a native partition's session. */
export function handleGuestDownload(deps: GuestDownloadsDeps, item: DownloadItem, source: WebContents): void {
  if (deps.placeForPlaywright(source, item)) return;
  const tabId = deps.tabIdOf(source);
  const dir = tabId === undefined ? undefined : deps.downloadsDirOf(tabId);
  if (tabId === undefined || dir === undefined) return;
  const id = `desktop-download-${++sequence}`;
  let path: string;
  try {
    path = reserveDownloadPath(dir, item.getFilename());
  } catch {
    item.cancel();
    return;
  }
  item.setSavePath(path);
  const report = (state: "progressing" | "completed" | "cancelled" | "interrupted") =>
    deps.emit({ type: "download", tabId, id, state, receivedBytes: item.getReceivedBytes(), totalBytes: Math.max(0, item.getTotalBytes()), path });
  item.on("updated", (_event, state) => report(state === "interrupted" ? "interrupted" : "progressing"));
  item.once("done", (_event, state) => report(state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted"));
  report("progressing");
}
