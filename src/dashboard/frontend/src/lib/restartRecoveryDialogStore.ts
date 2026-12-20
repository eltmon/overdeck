/**
 * The restart-recovery dialog's open state, the incident it last showed, and
 * the operator's unchecked items (PAN-5803, D-9; PAN-6011).
 *
 * An incident is one offer instance, `${cause}:${lostAt}`: a new loss gives a
 * new `lostAt`, so a new incident. The dialog opens by itself once per unseen
 * incident; closing it (Later, X, Escape, the scrim) or acting on it marks the
 * incident seen in localStorage, so a reload does not reopen it. The top
 * bar's Resume control (PAN-6011) and the Needs-you card's Review… button
 * always open it.
 *
 * PAN-6011: the dialog keeps the operator's unchecked items across close and
 * reopen for the same incident; a different incident reads as nothing
 * unchecked. The selection is in memory only, so a page reload starts fully
 * checked. PAN-6884: idle conversations start unchecked, so the store keeps
 * the ones the operator checked instead.
 *
 * Holds no query result, so it imports neither useDecisions nor needsYou
 * (`lint:circular`).
 */
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { create } from 'zustand';

export const SEEN_INCIDENT_STORAGE_KEY = 'overdeck.restartRecovery.seenIncident';

const NO_KEYS: ReadonlySet<string> = new Set();

interface RestartRecoveryDialogState {
  open: boolean;
  /** The incident `deselected` and `idleSelected` belong to (PAN-6011); null when nothing is kept. */
  selectionIncident: string | null;
  /** Item keys the operator unchecked. Survives closing the dialog. */
  deselected: ReadonlySet<string>;
  /** Keys of the idle conversations the operator checked (PAN-6884). */
  idleSelected: ReadonlySet<string>;
  openDialog: () => void;
  close: () => void;
  setDeselected: (incident: string, deselected: ReadonlySet<string>) => void;
  setIdleSelected: (incident: string, idleSelected: ReadonlySet<string>) => void;
  clearSelection: () => void;
}

export const useRestartRecoveryDialogStore = create<RestartRecoveryDialogState>((set) => ({
  open: false,
  selectionIncident: null,
  deselected: NO_KEYS,
  idleSelected: NO_KEYS,
  openDialog: () => set({ open: true }),
  close: () => set({ open: false }),
  setDeselected: (incident, deselected) => set((state) => ({ selectionIncident: incident, deselected, idleSelected: idleSelectedFor(state, incident) })),
  setIdleSelected: (incident, idleSelected) => set((state) => ({ selectionIncident: incident, idleSelected, deselected: deselectedFor(state, incident) })),
  clearSelection: () => set({ selectionIncident: null, deselected: NO_KEYS, idleSelected: NO_KEYS }),
}));

/** The unchecked keys kept for `incident`; another incident's keys read as none. */
export function deselectedFor(
  state: Pick<RestartRecoveryDialogState, 'selectionIncident' | 'deselected'>,
  incident: string,
): ReadonlySet<string> {
  return state.selectionIncident === incident ? state.deselected : NO_KEYS;
}

/** The checked idle keys kept for `incident`; another incident's keys read as none. */
export function idleSelectedFor(
  state: Pick<RestartRecoveryDialogState, 'selectionIncident' | 'idleSelected'>,
  incident: string,
): ReadonlySet<string> {
  return state.selectionIncident === incident ? state.idleSelected : NO_KEYS;
}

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
