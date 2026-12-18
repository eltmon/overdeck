/**
 * composerHeight — PAN-6670: the composer's set-height limits and the shared
 * `localStorage` store (`ComposerResizeFrame` is the only subscriber).
 */

import { useSyncExternalStore } from 'react';

export const COMPOSER_HEIGHT_KEY = 'overdeck.ui.composerEditorHeight';
/** The `.composerEditor` min-height in command-deck.module.css. */
export const COMPOSER_MIN_HEIGHT = 60;
/** The transcript keeps at least this share of the conversation view. */
export const TRANSCRIPT_MIN_SHARE = 0.3;
export const COMPOSER_STEP = 16;

/** null means auto-size. */
export function clampComposerHeight(px: number, max: number): number | null {
  if (!Number.isFinite(px) || px <= 0) return null;
  return Math.round(Math.max(COMPOSER_MIN_HEIGHT, Math.min(max, px)));
}

/** Largest editor height that leaves the transcript TRANSCRIPT_MIN_SHARE of the view. Infinity until measured. */
export function composerMaxHeight(viewHeight: number, chromeHeight: number): number {
  if (!(viewHeight > 0)) return Number.POSITIVE_INFINITY;
  return Math.max(COMPOSER_MIN_HEIGHT, Math.floor((1 - TRANSCRIPT_MIN_SHARE) * viewHeight - chromeHeight));
}

let preview: number | null | undefined = undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function readStoredComposerHeight(): number | null {
  try {
    const raw = localStorage.getItem(COMPOSER_HEIGHT_KEY);
    if (raw === null) return null;
    return clampComposerHeight(Number(raw), Number.POSITIVE_INFINITY);
  } catch {
    return null;
  }
}

/** The value to render: a pending preview, else the stored value. */
export function getComposerHeight(): number | null {
  return preview !== undefined ? preview : readStoredComposerHeight();
}

/** Drag/step preview: re-render only, no storage write. */
export function previewComposerHeight(value: number | null): void {
  preview = value;
  notify();
}

/** Persist the chosen height (or null to go back to auto-size). */
export function commitComposerHeight(value: number | null): void {
  preview = undefined;
  try {
    if (value === null) localStorage.removeItem(COMPOSER_HEIGHT_KEY);
    else localStorage.setItem(COMPOSER_HEIGHT_KEY, String(value));
  } catch {
    // storage unavailable
  }
  notify();
}

export function subscribeComposerHeight(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useComposerHeight(): number | null {
  return useSyncExternalStore(subscribeComposerHeight, getComposerHeight, () => null);
}
