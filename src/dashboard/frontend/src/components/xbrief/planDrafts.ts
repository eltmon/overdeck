/**
 * Unsaved plan edits of the code panes (PAN-7058), keyed like the code drafts, so
 * they survive a tab switch and the Plan / JSON toggle. Nothing is persisted.
 */
import { create } from 'zustand';

export interface PlanDraft {
  /** The edited document, and the saved one it started from. */
  doc: unknown;
  base: unknown;
  /** The disk text and signature `base` was read from; a save is refused when disk moved on. */
  text: string;
  signature: string;
}

interface PlanDraftsState {
  drafts: Record<string, PlanDraft>;
  keep(key: string, draft: PlanDraft): void;
  drop(key: string): void;
}

export const usePlanDrafts = create<PlanDraftsState>((set) => ({
  drafts: {},
  // The viewer reports its draft on every render, so an unchanged one must not update the store.
  keep: (key, draft) =>
    set((s) => {
      const was = s.drafts[key];
      if (was && was.doc === draft.doc && was.base === draft.base && was.signature === draft.signature) return s;
      return { drafts: { ...s.drafts, [key]: draft } };
    }),
  drop: (key) =>
    set((s) => {
      if (!(key in s.drafts)) return s;
      const { [key]: _dropped, ...rest } = s.drafts;
      return { drafts: rest };
    }),
}));
