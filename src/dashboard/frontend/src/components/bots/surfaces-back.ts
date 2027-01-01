/**
 * PAN-8200: what the Back button of the browser brings back on the pages of Bots: the place in a list, the rows that were open and the words
 * that were searched for. Each entry of the history has an id of its own in `history.state`, so a page that is opened anew starts anew.
 * Texts that are not sent yet belong to their chat or item and not to a visit (`surfaces-drafts.ts`).
 */
import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef, useState, useSyncExternalStore } from 'react';

const VISITS_KEPT = 50;
/** As long as a list can take to load after Back. */
const RESTORE_MS = 2000;
const kept = new Map<string, Map<string, unknown>>();

/** On a phone the place has a name already (`phoneHistory.ts`), which its tab finds again too. */
const currentVisit = (): string | null => {
  const state = window.history.state as { botsVisit?: unknown; phone?: { key?: unknown } } | null;
  const id = state?.phone?.key ?? state?.botsVisit;
  return typeof id === 'string' ? id : null;
};

/** The state for an entry of the history. An entry that is replaced stays the same visit. */
export const stateForVisit = (isReplaced: boolean): object => ({ tab: 'bots', botsVisit: (isReplaced ? currentVisit() : null) ?? crypto.randomUUID() });

/** A page that was opened by its address gets its id with the first thing it keeps. */
function visitToKeep(): string {
  const id = currentVisit();
  if (id !== null) return id;
  const state = { ...(window.history.state as object | null), botsVisit: crypto.randomUUID() };
  window.history.replaceState(state, '');
  return state.botsVisit;
}

export const recall = (name: string): unknown => kept.get(currentVisit() ?? '')?.get(name);

export function keep(name: string, value: unknown): void {
  const visit = visitToKeep();
  const values = kept.get(visit) ?? new Map<string, unknown>();
  values.set(name, value);
  kept.delete(visit);
  kept.set(visit, values);
  const [oldest] = kept.keys();
  if (kept.size > VISITS_KEPT && oldest !== undefined) kept.delete(oldest);
}

/** As `useState`, and Back finds the value again. */
export function useKept<T>(name: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => (recall(name) as T | undefined) ?? initial);
  useEffect(() => { if (value !== initial || recall(name) !== undefined) keep(name, value); }, [name, value, initial]);
  return [value, setValue];
}

/** Brings `box` back to `top` while its rows still come in. Ends at once when the person does something in it. */
export function restoreScroll(box: HTMLElement, top: number, onEnd: () => void): () => void {
  const go = () => { if (Math.abs(box.scrollTop - top) > 1) box.scrollTop = top; };
  const observer = new MutationObserver(go);
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
  const end = () => {
    clearTimeout(timer);
    observer.disconnect();
    box.removeEventListener('scroll', go);
    for (const input of inputs) box.removeEventListener(input, end);
    onEnd();
  };
  const timer = setTimeout(end, RESTORE_MS);
  observer.observe(box, { childList: true, subtree: true });
  // A heading that takes the keyboard moves the page too.
  box.addEventListener('scroll', go);
  for (const input of inputs) box.addEventListener(input, end, { passive: true });
  go();
  return end;
}

const subscribe = (changed: () => void): (() => void) => {
  window.addEventListener('popstate', changed);
  return () => window.removeEventListener('popstate', changed);
};

/** Keeps the place in the scroller of the page, for each visit. Gives its `onScroll`. */
export function useKeptScroll(box: RefObject<HTMLElement | null>): () => void {
  const visit = useSyncExternalStore(subscribe, currentVisit);
  const isRestoring = useRef(false);
  useEffect(() => {
    const top = recall('page');
    if (typeof top !== 'number' || !box.current) return;
    isRestoring.current = true;
    return restoreScroll(box.current, top, () => { isRestoring.current = false; });
  }, [box, visit]);
  return () => { if (!isRestoring.current && box.current) keep('page', box.current.scrollTop); };
}
