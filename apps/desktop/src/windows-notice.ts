/**
 * The dialog of the first start on Windows (PAN-8129): agents can't start there yet.
 *
 * It imports no value from electron; main.ts hands in the dialog, the setting and the connect window.
 */

import type { MessageBoxOptions, MessageBoxReturnValue } from "electron";

const OPTIONS: MessageBoxOptions = {
  type: "info",
  title: "Overdeck on Windows",
  message: "Overdeck can't start agents on Windows yet.",
  detail: [
    "What works: this app can show the dashboard of another computer that runs Overdeck on Linux or macOS. " +
      "You work with that computer's agents from here.",
    "What doesn't work yet: starting agents and conversations on this Windows computer.",
    "When agents can start on Windows, these stay out at first: the sandbox for agents, Docker stacks and tmux.",
    "You can connect later, too: choose Connect to a Machine… in the Overdeck menu.",
  ].join("\n\n"),
  buttons: ["Connect to a Machine…", "Continue"],
  defaultId: 0,
  cancelId: 1,
  // Without it Windows draws the buttons as large command links.
  noLink: true,
};

/** `readSeen` is called only on Windows. */
export function windowsNoticeDue(platform: NodeJS.Platform, readSeen: () => boolean): boolean {
  return platform === "win32" && !readSeen();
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
