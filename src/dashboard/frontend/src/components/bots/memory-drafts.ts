/**
 * PAN-8189: the text somebody writes on the memory page of a bot and has not saved. It is kept here, in memory only, so that a
 * look at another page does not lose it: the form is open again on the way back. The page asks before it drops one, and the
 * browser asks before the window closes.
 */
import type { ManagedBotNote, ManagedBotNoteKind, ManagedBotSuggestion } from '@overdeck/contracts';

/** What is open on the page. The note or suggestion stays with it when it leaves the list meanwhile. */
export interface Opened {
  id: string;
  note?: ManagedBotNote;
  suggestion?: ManagedBotSuggestion;
}

export interface MemoryDraft {
  opened: Opened;
  /** The text the form began with. */
  from: string;
  text: string;
  kind: ManagedBotNoteKind | null;
  project: string;
  /** The version a save replaces. */
  seen: ManagedBotNote | null;
}

const drafts = new Map<string, MemoryDraft>();
const askBeforeUnload = (event: BeforeUnloadEvent): void => event.preventDefault();

export const memoryDraft = (botId: string): MemoryDraft | undefined => drafts.get(botId);

export function setMemoryDraft(botId: string, draft: MemoryDraft | null): void {
  if (draft) drafts.set(botId, draft);
  else drafts.delete(botId);
  if (drafts.size > 0) window.addEventListener('beforeunload', askBeforeUnload);
  else window.removeEventListener('beforeunload', askBeforeUnload);
}
