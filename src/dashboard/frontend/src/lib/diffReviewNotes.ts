/**
 * Diff review notes (PAN-6041, ORCA-4, PRD D-11 and §5.10): comments on line ranges of a diff,
 * kept per review scope (`conversation:<name>` or `issue:<ISSUE-ID>`) until the operator sends,
 * attaches or clears them. Persisted to localStorage under `diff-review-notes:<scopeKey>` as
 * `{ v: 1, notes }`, like `composerCitations.ts`; at most 50 per scope. No agent reads them:
 * they reach an agent only inside a sent context envelope.
 */
import type { BrowserTabOwner, ReviewNote } from '@overdeck/contracts';
import { create } from 'zustand';

const STORAGE_PREFIX = 'diff-review-notes:';

/** The most review notes one scope holds. */
export const MAX_REVIEW_NOTES_PER_SCOPE = 50;

/** The toast when a scope is full. */
export const REVIEW_NOTES_FULL_MESSAGE = 'This diff already has 50 review notes.';

export type ReviewNoteInput = Pick<ReviewNote, 'path' | 'side' | 'startLine' | 'endLine' | 'comment'>;

export interface ReviewScope {
  readonly scopeKey: string;
  readonly owner: Extract<BrowserTabOwner, { kind: 'conversation' | 'issue' }>;
}

function isReviewNote(value: unknown): value is ReviewNote {
  if (!value || typeof value !== 'object') return false;
  const note = value as Record<string, unknown>;
  return (
    typeof note.id === 'string' &&
    typeof note.path === 'string' &&
    (note.side === 'old' || note.side === 'new') &&
    typeof note.startLine === 'number' &&
    typeof note.endLine === 'number' &&
    typeof note.comment === 'string' &&
    typeof note.createdAt === 'string'
  );
}

function readStoredNotes(scopeKey: string): ReviewNote[] {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { v?: unknown; notes?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.notes)) return [];
    return parsed.notes.filter(isReviewNote).slice(0, MAX_REVIEW_NOTES_PER_SCOPE);
  } catch {
    return [];
  }
}

function loadAllFromStorage(): Record<string, ReviewNote[]> {
  const byScope: Record<string, ReviewNote[]> = {};
  let keys: string[];
  try {
    keys = Object.keys(localStorage);
  } catch {
    return byScope;
  }
  for (const key of keys) {
    if (!key.startsWith(STORAGE_PREFIX)) continue;
    const scopeKey = key.slice(STORAGE_PREFIX.length);
    const notes = readStoredNotes(scopeKey);
    if (notes.length > 0) byScope[scopeKey] = notes;
  }
  return byScope;
}

function writeStoredNotes(scopeKey: string, notes: readonly ReviewNote[]): void {
  try {
    if (notes.length === 0) localStorage.removeItem(`${STORAGE_PREFIX}${scopeKey}`);
    else localStorage.setItem(`${STORAGE_PREFIX}${scopeKey}`, JSON.stringify({ v: 1, notes }));
  } catch {
    // Best-effort persistence; the in-memory store stays authoritative for this session.
  }
}

interface DiffReviewNotesStore {
  byScope: Record<string, ReviewNote[]>;
  /** Rebuilds the store from localStorage (tests, and a storage event if one is ever wired). */
  reset(): void;
  setNotes(scopeKey: string, notes: ReviewNote[]): void;
}

export const useDiffReviewNotesStore = create<DiffReviewNotesStore>((set) => ({
  byScope: loadAllFromStorage(),
  reset: () => set({ byScope: loadAllFromStorage() }),
  setNotes: (scopeKey, notes) =>
    set((state) => {
      writeStoredNotes(scopeKey, notes);
      const byScope = { ...state.byScope };
      if (notes.length === 0) delete byScope[scopeKey];
      else byScope[scopeKey] = notes;
      return { byScope };
    }),
}));

const EMPTY: ReviewNote[] = [];

/** The scope's notes, oldest first; only the named ones when `ids` is given. */
export function getReviewNotes(scopeKey: string, ids?: readonly string[]): ReviewNote[] {
  const notes = useDiffReviewNotesStore.getState().byScope[scopeKey] ?? EMPTY;
  if (!ids) return notes;
  const wanted = new Set(ids);
  return notes.filter((note) => wanted.has(note.id));
}

/** Adds a note; `null` when the scope already holds {@link MAX_REVIEW_NOTES_PER_SCOPE}. */
export function addReviewNote(scopeKey: string, input: ReviewNoteInput): ReviewNote | null {
  const notes = getReviewNotes(scopeKey);
  if (notes.length >= MAX_REVIEW_NOTES_PER_SCOPE) return null;
  const note: ReviewNote = {
    id: crypto.randomUUID(),
    path: input.path,
    side: input.side,
    startLine: Math.min(input.startLine, input.endLine),
    endLine: Math.max(input.startLine, input.endLine),
    comment: input.comment,
    createdAt: new Date().toISOString(),
  };
  useDiffReviewNotesStore.getState().setNotes(scopeKey, [...notes, note]);
  return note;
}

export function removeReviewNotes(scopeKey: string, ids: readonly string[]): void {
  const gone = new Set(ids);
  useDiffReviewNotesStore.getState().setNotes(scopeKey, getReviewNotes(scopeKey).filter((note) => !gone.has(note.id)));
}

export function clearReviewNotes(scopeKey: string): void {
  useDiffReviewNotesStore.getState().setNotes(scopeKey, []);
}

export function useReviewNotes(scopeKey: string): ReviewNote[] {
  return useDiffReviewNotesStore((state) => state.byScope[scopeKey] ?? EMPTY);
}

/** The review scope of a diff opened from an agent id: `conv-<name>` or `agent-<issue>`; else null. */
export function reviewScopeFor(agentId: string): ReviewScope | null {
  if (agentId.startsWith('conv-') && agentId.length > 'conv-'.length) {
    const name = agentId.slice('conv-'.length);
    return { scopeKey: `conversation:${name}`, owner: { kind: 'conversation', name } };
  }
  if (agentId.startsWith('agent-') && agentId.length > 'agent-'.length) {
    const issueId = agentId.slice('agent-'.length).toUpperCase();
    return { scopeKey: `issue:${issueId}`, owner: { kind: 'issue', issueId } };
  }
  return null;
}
