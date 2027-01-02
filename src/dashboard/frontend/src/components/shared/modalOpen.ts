/**
 * How many shared dialogs (`Modal`) are open (PAN-8531). A counter, because dialogs nest.
 * `PageToaster` reads it to keep a toast off the buttons of a dialog on a narrow screen.
 */
import { useSyncExternalStore } from 'react';

let openCount = 0;
const listeners = new Set<() => void>();

function change(by: number): void {
  openCount += by;
  for (const listener of listeners) listener();
}

/** Counts one open dialog. The returned function takes it away; call it once. */
export function noteModalOpen(): () => void {
  change(1);
  return () => change(-1);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const anyOpen = () => openCount > 0;

export function useModalOpen(): boolean {
  return useSyncExternalStore(subscribe, anyOpen);
}
