/**
 * The restart-recovery dialog's open state and the incident it last showed
 * (PAN-5803, D-9).
 *
 * An incident is one offer instance, `${cause}:${lostAt}`: a new loss gives a
 * new `lostAt`, so a new incident. The dialog opens by itself once per unseen
 * incident; closing it (Later, X, Escape, the scrim) or acting on it marks the
 * incident seen in localStorage, so a reload does not reopen it. The Needs-you
 * card's Review… button always opens it.
 *
 * Holds no query result, so it imports neither useDecisions nor needsYou
 * (`lint:circular`).
 */
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { create } from 'zustand';

export const SEEN_INCIDENT_STORAGE_KEY = 'overdeck.restartRecovery.seenIncident';

interface RestartRecoveryDialogState {
  open: boolean;
  openDialog: () => void;
  close: () => void;
}

export const useRestartRecoveryDialogStore = create<RestartRecoveryDialogState>((set) => ({
  open: false,
  openDialog: () => set({ open: true }),
  close: () => set({ open: false }),
}));

/** The incident id of a snapshot, or null when it offers nothing. */
export function incidentIdOf(snapshot: Pick<BackendRestartRecoverySnapshot, 'cause' | 'lostAt'> | null | undefined): string | null {
  if (!snapshot?.lostAt) return null;
  return `${snapshot.cause}:${snapshot.lostAt}`;
}

/** True when `id` is the incident the operator last saw. Storage errors (private mode) read as unseen. */
export function isIncidentSeen(id: string | null): boolean {
  if (!id) return false;
  try {
    return window.localStorage.getItem(SEEN_INCIDENT_STORAGE_KEY) === id;
  } catch {
    return false;
  }
}

/** Remember `id` as seen, replacing any earlier incident. */
export function markIncidentSeen(id: string | null): void {
  if (!id) return;
  try {
    window.localStorage.setItem(SEEN_INCIDENT_STORAGE_KEY, id);
  } catch {
    // Private mode or a full store: the dialog may open again after a reload.
  }
}
