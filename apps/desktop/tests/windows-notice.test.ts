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
  // 0 is also what a user has who saw the first text, which recorded no revision.
  it.each([[0, true], [1, true], [2, true], [3, false], [4, false]])("on win32 with revision %i: %s", (revision, due) => {
    expect(windowsNoticeDue("win32", () => revision)).toBe(due);
  });

  it.each(["linux", "darwin"] as const)("is not due on %s and reads no setting there", (platform) => {
    const readRevision = vi.fn(() => 0);
    expect(windowsNoticeDue(platform, readRevision)).toBe(false);
    expect(readRevision).not.toHaveBeenCalled();
  });
});

describe("showWindowsNotice", () => {
  it("saves the mark before the dialog opens", async () => {
    const { calls } = await show(1);
    expect(calls).toEqual(["markSeen", "showMessageBox"]);
  });

  it("says what works and what is not there yet", async () => {
    const { box } = await show(1);
    expect(box.title).toBe("Overdeck on Windows");
    expect(box.message).toBe("Claude Code, Codex and Google Antigravity run on this Windows computer now.");
    expect(box.detail).toBe(
      "What works: conversations with Claude Code, with Codex for a ChatGPT account, and with Google Antigravity for a Google account. Overdeck installs what they need.\n\n" +
        "Not there yet: other coding agents, the sandbox for agents, Docker stacks and tmux.\n\n" +
        "You can connect later, too: choose Connect to a Machine… in the Overdeck menu.",
    );
  });

  it("offers Connect to a Machine, and Continue for Enter, Escape and the close button", async () => {
    const { box } = await show(1);
    expect(box.type).toBe("info");
    expect(box.buttons).toEqual(["Connect to a Machine…", "Continue"]);
    expect(box.defaultId).toBe(1);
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
