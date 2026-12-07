/**
 * PAN-6050 WI-13 (D-11): where a native tab's downloads go.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DesktopBrowserEvent } from "@overdeck/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { handleGuestDownload, reserveDownloadPath } from "../src/browser/guest-downloads.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "overdeck-downloads-"));
  dirs.push(dir);
  return dir;
};

function item(fileName: string) {
  return Object.assign(new EventEmitter(), {
    getFilename: () => fileName,
    setSavePath: vi.fn(),
    getReceivedBytes: () => 10,
    getTotalBytes: () => 10,
    cancel: vi.fn(),
  });
}

describe("guest downloads (D-11)", () => {
  it("saves a person's download as name (1).ext when name.ext exists and reports it (ac4)", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "report.csv"), "old");
    const events: DesktopBrowserEvent[] = [];
    const download = item("report.csv");
    handleGuestDownload(
      { placeForPlaywright: () => false, tabIdOf: () => "t1", downloadsDirOf: () => dir, emit: (event) => events.push(event) },
      download as never,
      {} as never,
    );
    const saved = join(dir, "report (1).csv");
    expect(download.setSavePath).toHaveBeenCalledWith(saved);
    expect(existsSync(saved)).toBe(true);
    download.emit("done", {}, "completed");
    expect(events.at(-1)).toMatchObject({ type: "download", tabId: "t1", state: "completed", receivedBytes: 10, path: saved });
  });

  it("leaves a download Playwright asked for to Playwright's folder", () => {
    const events: DesktopBrowserEvent[] = [];
    const download = item("a.bin");
    handleGuestDownload(
      { placeForPlaywright: () => true, tabIdOf: () => "t1", downloadsDirOf: () => tempDir(), emit: (event) => events.push(event) },
      download as never,
      {} as never,
    );
    expect(download.setSavePath).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("never overwrites a file and cleans unsafe names", () => {
    const dir = tempDir();
    expect(reserveDownloadPath(dir, "../evil.sh")).toBe(join(dir, "_evil.sh"));
    expect(reserveDownloadPath(dir, "../evil.sh")).toBe(join(dir, "_evil (1).sh"));
  });
});
