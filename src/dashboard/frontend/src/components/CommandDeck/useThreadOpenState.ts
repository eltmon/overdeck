/**
 * PAN-7110 WI-5: which conversation groups and thread members are open
 * (D-4, D-5, D-8). One hook for the list's open and closed state.
 *
 * Closed names persist in `commandDeck.groups.collapsed`, the key the list
 * has always used (PAN-4223 D18), so names stored there keep their meaning; a
 * nested member's name joins the same list. Names the viewer opened against
 * the default are session-only. Archived lines are session-only too: they are
 * closed after a reload, so a reload never sends the archived read.
 */
import { useState } from 'react';

/** PAN-4223 D18: localStorage key holding the names the viewer closed. */
export const GROUPS_COLLAPSED_STORAGE_KEY = 'commandDeck.groups.collapsed';

function readClosedNames(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUPS_COLLAPSED_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeClosedNames(names: ReadonlySet<string>): void {
  try {
    localStorage.setItem(GROUPS_COLLAPSED_STORAGE_KEY, JSON.stringify([...names]));
  } catch {
    // Storage unavailable (private window, blocked site data): closing still works for this view.
  }
}

export interface ThreadOpenState {
  /** False if the viewer closed it, true if the viewer opened it, else `startsOpen`. */
  isOpen: (name: string, startsOpen: boolean) => boolean;
  /** Close `name` when it is open now, else open it. Closed names persist. */
  toggle: (name: string, isOpenNow: boolean) => void;
  /** Parent names whose archived line is open (session only). */
  archivedOpen: ReadonlySet<string>;
  toggleArchived: (name: string) => void;
}

export function useThreadOpenState(): ThreadOpenState {
  const [closed, setClosed] = useState<Set<string>>(readClosedNames);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [archivedOpen, setArchivedOpen] = useState<ReadonlySet<string>>(() => new Set());

  const isOpen = (name: string, startsOpen: boolean) => (closed.has(name) ? false : opened.has(name) ? true : startsOpen);
  const toggle = (name: string, isOpenNow: boolean) => {
    setClosed((previous) => {
      const next = new Set(previous);
      if (isOpenNow) next.add(name);
      else next.delete(name);
      writeClosedNames(next);
      return next;
    });
    setOpened((previous) => {
      const next = new Set(previous);
      if (isOpenNow) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  const toggleArchived = (name: string) => {
    setArchivedOpen((previous) => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  return { isOpen, toggle, archivedOpen, toggleArchived };
}
