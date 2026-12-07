/**
 * PAN-6050 (P14): IPC channels between a native tab's guest preload and desktop main, and the
 * guest argument for the Linux primary-paste setting. No Electron import: the preload bundles it.
 */
/** Guest → main: a shortcut the page left unhandled (the page-first ones: find, zoom). */
export const PAGE_UNHANDLED_SHORTCUT_CHANNEL = "overdeck:page-unhandled-shortcut";
/** Main → guest: replay a thumb-button press the window intercepted. */
export const THUMB_PRESS_CHANNEL = "overdeck:thumb-press";
/** Guest argument: Linux primary paste is off, so a middle click must not paste. */
export const PRIMARY_PASTE_DISABLED_ARGUMENT = "--overdeck-primary-paste-disabled";
