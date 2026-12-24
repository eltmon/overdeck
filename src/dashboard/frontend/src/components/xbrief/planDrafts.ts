/**
 * Unsaved plan edits (PAN-7058), keyed like the code drafts, so they survive a
 * tab switch and the Plan / JSON toggle. Nothing is persisted.
 *
 * A code pane's file therefore has two draft stores. Every place that asks
 * whether a file has unsaved edits, or that moves or drops a file's drafts,
 * must handle both.
 *
 * This module must not import from components/Stage/ (PaneBar imports it).
 */
import { create } from 'zustand';
import type { PlanCopy } from './document/DocumentViewer.jsx';
import { planText } from './planText';

export interface PlanDraft {
  /** The edited document, and the saved one it started from. */
  doc: unknown;
  base: unknown;
  /** The disk text and signature `base` was read from; a save is refused when disk moved on. */
  text: string;
  signature: string;
  /** `doc` edits this other file, opened over the plan. It must never be saved to the plan's path. */
  copy?: PlanCopy;
}

interface PlanDraftsState {
  drafts: Record<string, PlanDraft>;
  keep(key: string, draft: PlanDraft): void;
  drop(key: string): void;
  /** Move a draft with its file. False, and nothing moves, when the target has a draft of its own. */
  rekey(fromKey: string, toKey: string): boolean;
  /** A save of `doc` ended: drop its draft and return it. A draft edited since then stays. */
  dropSaved(key: string, doc: unknown): PlanDraft | undefined;
  /** This page wrote `signature` over the version the draft started from, so the draft now saves against it. */
  rebase(key: string, signature: string): void;
  /** Like `rebase`, but also moves `base` (and `text`) to `doc`: for a viewer with no live follow-the-file fallback. */
  advance(key: string, doc: unknown, signature: string): void;
  /** Rises whenever `key`'s draft is dropped, so a save in flight can tell whether a reset started a new lineage while it waited. */
  epoch(key: string): number;
}

const epochs: Record<string, number> = {};

export const usePlanDrafts = create<PlanDraftsState>((set, get) => ({
  drafts: {},
  // The viewer reports its draft on every render, so an unchanged one must not update the store.
  keep: (key, draft) =>
    set((s) => {
      const was = s.drafts[key];
      if (was && was.doc === draft.doc && was.base === draft.base && was.signature === draft.signature && was.copy?.base === draft.copy?.base) return s;
      return { drafts: { ...s.drafts, [key]: draft } };
    }),
  drop: (key) =>
    set((s) => {
      if (!(key in s.drafts)) return s;
      epochs[key] = (epochs[key] ?? 0) + 1;
      const { [key]: _dropped, ...rest } = s.drafts;
      return { drafts: rest };
    }),
  dropSaved: (key, doc) => {
    const draft = get().drafts[key];
    if (draft?.doc !== doc) return undefined;
    get().drop(key);
    return draft;
  },
  rebase: (key, signature) => {
    const draft = get().drafts[key];
    if (draft) get().keep(key, { ...draft, signature });
  },
  advance: (key, doc, signature) => {
    const draft = get().drafts[key];
    if (draft) get().keep(key, { ...draft, base: doc, text: planText(doc), signature });
  },
  epoch: (key) => epochs[key] ?? 0,
  rekey: (fromKey, toKey) => {
    const draft = get().drafts[fromKey];
    if (!draft || fromKey === toKey) return true;
    if (get().drafts[toKey]) return false;
    set((s) => {
      const { [fromKey]: _moved, ...rest } = s.drafts;
      return { drafts: { ...rest, [toKey]: draft } };
    });
    return true;
  },
}));

export const hasPlanDraft = (key: string): boolean => key in usePlanDrafts.getState().drafts;

/** The draft key of a plan open by absolute path, which has no explorer root. */
export const pathDraftKey = (path: string): string => `path\u0000${path}`;

/** The draft key of an issue's own plan (PAN-7198). The Plan tab and the full-screen viewer share it. */
export const issueDraftKey = (issueId: string): string => `issue\u0000${issueId.toUpperCase()}`;

/** Paths with a plan draft on `rootId`, copies included. */
export function planPathsIn(drafts: Record<string, PlanDraft>, rootId: string): string[] {
  const prefix = `${rootId}\u0000`;
  return Object.keys(drafts)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

/** Paths whose own file has unsaved plan edits. An edited copy does not change the file. */
export function unsavedPlanPathsIn(drafts: Record<string, PlanDraft>, rootId: string): string[] {
  return planPathsIn(drafts, rootId).filter((path) => !drafts[`${rootId}\u0000${path}`]!.copy);
}

// A draft can outlive its tab's viewer, so the page warns for as long as one exists.
function warnBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}
usePlanDrafts.subscribe(({ drafts }) => {
  if (Object.keys(drafts).length > 0) window.addEventListener('beforeunload', warnBeforeLeaving);
  else window.removeEventListener('beforeunload', warnBeforeLeaving);
});
