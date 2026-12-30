/**
 * PAN-7978: the text a person typed on an issue's simple page, by issue. It is there again when they return to the issue;
 * a reload drops it.
 */
import { create } from 'zustand';

interface ComposerDrafts {
  byIssue: Record<string, string>;
  setDraft: (issueId: string, text: string) => void;
  /** Empties the box after `text` was sent, unless something else was typed meanwhile. */
  clearSent: (issueId: string, text: string) => void;
}

export const useComposerDrafts = create<ComposerDrafts>((set) => ({
  byIssue: {},
  setDraft: (issueId, text) => set(({ byIssue }) => ({ byIssue: { ...byIssue, [issueId.toUpperCase()]: text } })),
  clearSent: (issueId, text) => set(({ byIssue }) => (byIssue[issueId.toUpperCase()]?.trim() === text
    ? { byIssue: { ...byIssue, [issueId.toUpperCase()]: '' } }
    : { byIssue })),
}));
