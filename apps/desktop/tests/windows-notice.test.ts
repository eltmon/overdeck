/**
 * The dialog of the first start on Windows (PAN-8129 WI-1).
 */

import type { MessageBoxOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import { showWindowsNotice, windowsNoticeDue } from "../src/windows-notice.js";

async function show(response: number) {
  const calls: string[] = [];
  const boxes: MessageBoxOptions[] = [];
  const openConnect = vi.fn(() => calls.push("openConnect"));
  await showWindowsNotice({
    markSeen: () => calls.push("markSeen"),
    showMessageBox: (options) => {
      calls.push("showMessageBox");
      boxes.push(options);
      return Promise.resolve({ response });
    },
    openConnect,
  });
  return { calls, box: boxes[0]!, openConnect };
}

describe("windowsNoticeDue", () => {
  it("is due on win32 without the mark", () => {
    expect(windowsNoticeDue("win32", () => false)).toBe(true);
  });

  it("is not due on win32 with the mark", () => {
    expect(windowsNoticeDue("win32", () => true)).toBe(false);
  });

  it.each(["linux", "darwin"] as const)("is not due on %s and reads no setting there", (platform) => {
    const readSeen = vi.fn(() => false);
    expect(windowsNoticeDue(platform, readSeen)).toBe(false);
    expect(readSeen).not.toHaveBeenCalled();
  });
});

describe("showWindowsNotice", () => {
  it("saves the mark before the dialog opens", async () => {
    const { calls } = await show(1);
    expect(calls).toEqual(["markSeen", "showMessageBox"]);
  });

  it("says what works, what does not work yet and what stays out", async () => {
    const { box } = await show(1);
    expect(box.title).toBe("Overdeck on Windows");
    expect(box.message).toBe("Overdeck can't start agents on Windows yet.");
    expect(box.detail).toBe(
      "What works: this app can show the dashboard of another computer that runs Overdeck on Linux or macOS. " +
        "You work with that computer's agents from here.\n\n" +
        "What doesn't work yet: starting agents and conversations on this Windows computer.\n\n" +
        "When agents can start on Windows, these stay out at first: the sandbox for agents, Docker stacks and tmux.\n\n" +
        "You can connect later, too: choose Connect to a Machine… in the Overdeck menu.",
    );
  });

  it("offers Connect to a Machine first, and Continue for Escape and the close button", async () => {
    const { box } = await show(1);
    expect(box.type).toBe("info");
    expect(box.buttons).toEqual(["Connect to a Machine…", "Continue"]);
    expect(box.defaultId).toBe(0);
    expect(box.cancelId).toBe(1);
    expect(box.noLink).toBe(true);
  });

  it("opens the connect window for the first button", async () => {
    const { openConnect, calls } = await show(0);
    expect(openConnect).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["markSeen", "showMessageBox", "openConnect"]);
  });

  // Electron answers cancelId (1) for Escape and for the close button, too.
  it("opens no connect window for Continue, Escape or close", async () => {
    const { openConnect } = await show(1);
    expect(openConnect).not.toHaveBeenCalled();
  });
});
