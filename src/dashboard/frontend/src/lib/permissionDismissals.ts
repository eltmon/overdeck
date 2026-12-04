/**
 * PAN-6014 — prompts the operator dismissed in this browser session.
 *
 * Only a hook-only permission (`answerable: false`: the hook saw a request but
 * no prompt is on screen) can be dismissed. It is the escape from a stale hook
 * entry, which would otherwise hold its card and that conversation's question
 * and plan dialogs until a later hook clears it. Keyed by
 * `terminalPermissionKey`, so a new prompt is never hidden.
 */
import { create } from 'zustand';

interface PermissionDismissalsState {
  keys: ReadonlySet<string>;
  dismiss: (key: string) => void;
}

export const usePermissionDismissals = create<PermissionDismissalsState>((set) => ({
  keys: new Set<string>(),
  dismiss: (key) => set((state) => ({ keys: new Set(state.keys).add(key) })),
}));
