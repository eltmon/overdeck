/**
 * The dialog of the first start on Windows (PAN-8129): what works there and what does not yet (PAN-8132).
 *
 * It imports no value from electron; main.ts hands in the dialog, the setting and the connect window.
 */

import type { MessageBoxOptions, MessageBoxReturnValue } from "electron";

/** Raise it with a text that everybody has to see once more. Revision 1 said that agents can't start on Windows. */
export const WINDOWS_NOTICE_REVISION = 3;

const OPTIONS: MessageBoxOptions = {
  type: "info",
  title: "Overdeck on Windows",
  message: "Claude Code, Codex and Google Antigravity run on this Windows computer now.",
  detail: [
    "What works: conversations with Claude Code, with Codex for a ChatGPT account, and with Google Antigravity for a Google account. Overdeck installs what they need.",
    "Not there yet: other coding agents, the sandbox for agents, Docker stacks and tmux.",
    "You can connect later, too: choose Connect to a Machine… in the Overdeck menu.",
  ].join("\n\n"),
  buttons: ["Connect to a Machine…", "Continue"],
  defaultId: 1,
  cancelId: 1,
  // Without it Windows draws the buttons as large command links.
  noLink: true,
};

/** `readRevision` is called only on Windows. */
export function windowsNoticeDue(platform: NodeJS.Platform, readRevision: () => number): boolean {
  return platform === "win32" && readRevision() < WINDOWS_NOTICE_REVISION;
}

export interface WindowsNoticeDeps {
  readonly markSeen: () => void;
  readonly showMessageBox: (options: MessageBoxOptions) => Promise<Pick<MessageBoxReturnValue, "response">>;
  readonly openConnect: () => void;
}

/** The mark is saved first, so quitting with the dialog open does not bring it back. */
export async function showWindowsNotice(deps: WindowsNoticeDeps): Promise<void> {
  deps.markSeen();
  const { response } = await deps.showMessageBox(OPTIONS);
  if (response === 0) deps.openConnect();
}
