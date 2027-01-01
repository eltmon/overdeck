/**
 * Context chips (PAN-6041, T3-22 "Attach", PRD §5.6, D-6, D-7): notes attached to a conversation
 * composer. A chip stands for browser notes (with the copies of their screenshots and images the
 * prepare route put in the conversation's attachment folder) or diff review notes. Nothing is sent
 * until the operator presses Send; the composer then appends the chips' context envelope and calls
 * `deliverContextChips`, which consumes the chips and removes the delivered notes.
 *
 * In memory only (D-7): a dashboard reload drops chips, and their notes are still in the tray
 * because attaching never deletes them. Copied files left behind are removed by the server's
 * unreferenced-attachment cleanup.
 */
import {
  appendContextEnvelope,
  attachmentMention,
  browserNotesContext,
  type BrowserNote,
  type ContextEntry,
  formatContextEnvelope,
  type ReviewNote,
  reviewNotesContext,
} from '@overdeck/contracts';
import { create } from 'zustand';

import { attachmentEndpoint } from './attachmentEndpoint';
import { deleteBrowserNote } from './browserNotes';
import { removeReviewNotes } from './diffReviewNotes';
import { dashboardMutationJsonHeaders } from './wsTransport';

export type ContextChip =
  | {
      readonly id: string;
      readonly kind: 'browser-notes';
      readonly tabId: string;
      readonly noteIds: readonly string[];
      readonly notes: readonly BrowserNote[];
      readonly includePageDetails: boolean;
      /** Copies in the conversation's attachment folder, sent as `@<path>` lines. */
      readonly files: readonly string[];
    }
  | {
      readonly id: string;
      readonly kind: 'review-notes';
      readonly scopeKey: string;
      readonly scopeLabel: string;
      readonly noteIds: readonly string[];
      readonly notes: readonly ReviewNote[];
    };

interface ContextChipStore {
  byConversation: Record<string, readonly ContextChip[]>;
  setChips(conversationName: string, chips: readonly ContextChip[]): void;
}

export const useContextChipStore = create<ContextChipStore>((set) => ({
  byConversation: {},
  setChips: (conversationName, chips) =>
    set((state) => {
      const byConversation = { ...state.byConversation };
      if (chips.length === 0) delete byConversation[conversationName];
      else byConversation[conversationName] = chips;
      return { byConversation };
    }),
}));

const EMPTY: readonly ContextChip[] = [];

/** The files a chip sends as `@<path>` lines (review chips carry none). */
export const chipFiles = (chip: ContextChip): readonly string[] => (chip.kind === 'browser-notes' ? chip.files : []);

/** The envelope entry a chip contributes; the preview and the send both use it. */
export function chipEntry(chip: ContextChip): ContextEntry {
  return chip.kind === 'browser-notes'
    ? browserNotesContext(chip.notes, { includePageDetails: chip.includePageDetails })
    : reviewNotesContext(chip.notes, chip.scopeLabel);
}

/** The conversation message route refuses longer messages (`MAX_MESSAGE_LENGTH`, src/lib/overdeck/conversation-message.ts). */
export const CHIP_MESSAGE_MAX_LENGTH = 50_000;

export const chipMessageTooLongText = (length: number) =>
  `This message is too long (${length.toLocaleString('en-US')} characters; the limit is 50,000). Remove some notes and send again.`;

/**
 * The composed message (D-4): `@` lines for uploads and chip files first, then the typed text
 * with its citations, then the chips' envelope last.
 */
export function composeChipMessage(uploadedPaths: readonly string[], prompt: string, chips: readonly ContextChip[]): string {
  const prefix = [...uploadedPaths, ...chips.flatMap(chipFiles)].map(attachmentMention).join('\n');
  return [prefix, appendContextEnvelope(prompt, formatContextEnvelope(chips.map(chipEntry)))].filter(Boolean).join('\n');
}

export function getContextChips(conversationName: string): readonly ContextChip[] {
  return useContextChipStore.getState().byConversation[conversationName] ?? EMPTY;
}

export function useContextChips(conversationName: string): readonly ContextChip[] {
  return useContextChipStore((state) => state.byConversation[conversationName] ?? EMPTY);
}

/** The ids of a tab's notes that sit in some composer as a chip (the tray marks them "Attached"). */
export function useAttachedNoteIds(tabId: string): ReadonlySet<string> {
  const byConversation = useContextChipStore((state) => state.byConversation);
  const ids = new Set<string>();
  for (const chips of Object.values(byConversation)) {
    for (const chip of chips) if (chip.kind === 'browser-notes' && chip.tabId === tabId) for (const id of chip.noteIds) ids.add(id);
  }
  return ids;
}

/** The ids of a review scope's notes that sit in some composer as a chip; Send (n) leaves them out. */
export function useAttachedReviewNoteIds(scopeKey: string): ReadonlySet<string> {
  const byConversation = useContextChipStore((state) => state.byConversation);
  const ids = new Set<string>();
  for (const chips of Object.values(byConversation)) {
    for (const chip of chips) if (chip.kind === 'review-notes' && chip.scopeKey === scopeKey) for (const id of chip.noteIds) ids.add(id);
  }
  return ids;
}

export function addContextChip(conversationName: string, chip: ContextChip): void {
  useContextChipStore.getState().setChips(conversationName, [...getContextChips(conversationName), chip]);
}

/** Deletes one copied file from the conversation's attachment folder; a failure is only logged. */
async function deleteChipFile(conversationName: string, path: string): Promise<void> {
  try {
    const response = await fetch(`${attachmentEndpoint(conversationName)}/delete-image`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      credentials: 'include',
      body: JSON.stringify({ path }),
    });
    if (!response.ok) console.warn(`[context-chips] delete-image answered ${response.status} for ${path}`);
  } catch (error) {
    console.warn('[context-chips] delete-image failed', error);
  }
}

/** Removes a chip and deletes its copied files; its notes stay in the tray. */
export function removeContextChip(conversationName: string, chipId: string): void {
  const chips = getContextChips(conversationName);
  const chip = chips.find((entry) => entry.id === chipId);
  if (!chip) return;
  useContextChipStore.getState().setChips(conversationName, chips.filter((entry) => entry.id !== chipId));
  for (const path of chipFiles(chip)) void deleteChipFile(conversationName, path);
}

/** Drops one file from a browser chip: its `@` line, and the note's screenshot or image that named it. */
export function removeChipFile(conversationName: string, chipId: string, path: string): void {
  const chips = getContextChips(conversationName);
  const next = chips.map((chip) => {
    if (chip.id !== chipId || chip.kind !== 'browser-notes') return chip;
    return {
      ...chip,
      files: chip.files.filter((file) => file !== path),
      notes: chip.notes.map((note) => ({
        ...note,
        screenshot: note.screenshot?.path === path ? null : note.screenshot,
        images: note.images.filter((image) => image.path !== path),
      })),
    };
  });
  useContextChipStore.getState().setChips(conversationName, next);
  void deleteChipFile(conversationName, path);
}

/**
 * The composer handed off a message carrying the chips (D-6): consume them and remove their notes,
 * browser notes from the tab (a note already gone is fine) and review notes from their scope.
 */
export async function deliverContextChips(conversationName: string): Promise<void> {
  const chips = getContextChips(conversationName);
  if (chips.length === 0) return;
  useContextChipStore.getState().setChips(conversationName, []);
  await Promise.all(
    chips.map(async (chip) => {
      if (chip.kind === 'review-notes') {
        removeReviewNotes(chip.scopeKey, chip.noteIds);
        return;
      }
      await Promise.all(
        chip.noteIds.map((noteId) =>
          deleteBrowserNote(chip.tabId, noteId).catch((error: unknown) => console.warn(`[context-chips] could not remove delivered note ${noteId}`, error)),
        ),
      );
    }),
  );
}
