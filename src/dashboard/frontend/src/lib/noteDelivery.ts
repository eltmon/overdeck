/**
 * Delivering notes (PAN-6041, ORCA-2 send, T3-22 Send and Attach, PRD §5.5, D-2, D-6, NFR-2).
 *
 * The dashboard sends; the server only prepares (D-2). `sendNotes` copies a browser note source's
 * files to the target's folder (`prepareBrowserNotes`), builds one context envelope entry, and
 * delivers it the way a composer message goes: through the conversation send queue, the agent
 * message route, or a new conversation's first message. Notes leave the tray only after the
 * target confirmed the send; every failure keeps them and says so (NFR-2). `attachNotes` puts the
 * notes into a conversation composer as a context chip instead.
 *
 * While a send runs its notes are "in flight": the tray leaves them out of the next send.
 */
import {
  attachmentMention,
  type BrowserNote,
  browserNotesContext,
  type ContextEntry,
  formatContextEnvelope,
  reviewNotesContext,
} from '@overdeck/contracts';
import { toast } from 'sonner';
import { create } from 'zustand';

import { NO_PROJECT_KEY } from '../components/CommandDeck/projectsData';
import { openConversationBeside } from '../components/Stage/openConversationInDeck';
import { BrowserNotesApiError, deleteBrowserNote, prepareBrowserNotes } from './browserNotes';
import { addContextChip } from './composerContextChips';
import { MessageSendError, sendConversationMessage } from './composerSend';
import { enqueueConversationSend } from './composerSendQueue';
import { useComposerStore } from './composerStore';
import { getReviewNotes, removeReviewNotes } from './diffReviewNotes';
import { newConversationProjectKey } from './lastProject';

export type NoteSource =
  | { readonly kind: 'browser'; readonly tabId: string; readonly noteIds: readonly string[]; readonly includePageDetails: boolean; readonly pageUrl: string }
  | { readonly kind: 'review'; readonly scopeKey: string; readonly scopeLabel: string; readonly noteIds: readonly string[] };

export type SendTarget =
  | { readonly kind: 'conversation'; readonly name: string; readonly title: string }
  | { readonly kind: 'agent'; readonly agentId: string; readonly label: string }
  | { readonly kind: 'new-conversation'; readonly deckKey: string | null; readonly issueId: string | null };

export type SendOutcome = { readonly sent: true } | { readonly sent: false; readonly reason: string };

export interface NoteDeliveryContext {
  readonly deckKey: string | null;
  /** `create` from `useCreateConversation(deckKey)`; the popover calls the hook and passes it in. */
  readonly createConversation: (
    projectKey: string | undefined,
    message: string,
    extras: { attachments: readonly string[]; draftId: string; issueId: string | null },
  ) => Promise<{ name: string } | { error: string }>;
}

/** The conversation message route refuses longer messages (`MAX_MESSAGE_LENGTH`, src/lib/overdeck/conversation-message.ts:73). */
export const MESSAGE_MAX_LENGTH = 50_000;

/** An attached chip leaves this much room for the text the operator types around it. */
export const ATTACH_ENVELOPE_BUDGET = 45_000;

const KEPT = 'Your notes are kept.';

const tooLongText = (length: number) =>
  `These notes are too long for one message (${length.toLocaleString('en-US')} characters; the limit is 50,000). Send fewer notes at a time. ${KEPT}`;

// ─── In flight ──────────────────────────────────────────────────────────────

const useInFlightStore = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set<string>() }));

function holdInFlight(ids: readonly string[]): () => void {
  useInFlightStore.setState((state) => ({ ids: new Set([...state.ids, ...ids]) }));
  return () =>
    useInFlightStore.setState((state) => {
      const next = new Set(state.ids);
      for (const id of ids) next.delete(id);
      return { ids: next };
    });
}

/** Note ids whose send has started and not finished; the next send leaves them out. */
export function useNotesInFlight(): ReadonlySet<string> {
  return useInFlightStore((state) => state.ids);
}

export function getNotesInFlight(): ReadonlySet<string> {
  return useInFlightStore.getState().ids;
}

// ─── Building the entry ─────────────────────────────────────────────────────

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const hostAndPath = (url: string) => url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');

/** D-4: the plain first sentence of a new conversation, so its title seed reads well. */
export function leadSentence(source: NoteSource, count: number): string {
  if (source.kind === 'browser') {
    return `Apply ${plural(count, 'this note', `these ${count} notes`)} from the browser on ${hostAndPath(source.pageUrl)}.`;
  }
  return `Apply ${plural(count, 'this review note', `these ${count} review notes`)} on ${source.scopeLabel}.`;
}

/** The browser entry, without page details when the message would be too long (and a toast saying so). */
function fitBrowserEntry(
  notes: readonly BrowserNote[],
  includePageDetails: boolean,
  render: (entry: ContextEntry) => string,
  budget: number,
): { entry: ContextEntry; text: string; includePageDetails: boolean } | { tooLong: number } {
  let entry = browserNotesContext(notes, { includePageDetails });
  let text = render(entry);
  if (text.length > budget && includePageDetails) {
    entry = browserNotesContext(notes, { includePageDetails: false });
    text = render(entry);
    if (text.length > budget) return { tooLong: text.length };
    toast('Page details were left out so the notes fit in one message.');
    return { entry, text, includePageDetails: false };
  }
  return text.length > budget ? { tooLong: text.length } : { entry, text, includePageDetails };
}

function targetName(target: SendTarget): string {
  if (target.kind === 'conversation') return target.title;
  if (target.kind === 'agent') return target.label;
  return 'the new conversation';
}

function failureText(error: unknown, target: SendTarget): string {
  const name = targetName(target);
  if (error instanceof MessageSendError) {
    if (error.code === 'permission-pending') return `Not sent: ${name} is waiting on a permission answer. ${KEPT}`;
    if (error.deliveryUnknown) return `Delivery to ${name} could not be confirmed. Check it before sending again. ${KEPT}`;
  }
  if (error instanceof BrowserNotesApiError) return `${error.message} ${KEPT}`;
  return `Couldn't send the notes: ${error instanceof Error ? error.message : String(error)}. ${KEPT}`;
}

export function hasHeldMessage(conversationName: string): boolean {
  return useComposerStore.getState().byConversation[conversationName]?.optimistic.some((message) => message.deliveryState === 'held') ?? false;
}

/** Removes delivered notes: browser notes from the tab (one already gone is fine), review notes from their scope. */
async function removeDeliveredNotes(source: NoteSource): Promise<void> {
  if (source.kind === 'review') {
    removeReviewNotes(source.scopeKey, source.noteIds);
    return;
  }
  await Promise.all(
    source.noteIds.map((noteId) =>
      deleteBrowserNote(source.tabId, noteId).catch((error: unknown) => {
        if (error instanceof BrowserNotesApiError && error.status === 404) return;
        console.warn(`[note-delivery] could not remove delivered note ${noteId}`, error);
      }),
    ),
  );
}

function refuse(reason: string): SendOutcome {
  toast.error(reason);
  return { sent: false, reason };
}

// ─── Send ───────────────────────────────────────────────────────────────────

/** Sends the notes to the target at once; removes them from the tray only after the target confirmed. */
export async function sendNotes(source: NoteSource, target: SendTarget, context: NoteDeliveryContext): Promise<SendOutcome> {
  const release = holdInFlight(source.noteIds);
  try {
    if (target.kind === 'conversation' && hasHeldMessage(target.name)) {
      return refuse(`Not sent: ${target.title} has a message waiting on a permission answer. ${KEPT}`);
    }

    const draftId = target.kind === 'new-conversation' ? crypto.randomUUID() : null;
    let attachmentPaths: readonly string[] = [];
    let warnings: readonly string[] = [];
    let browserNotes: readonly BrowserNote[] = [];
    let count = source.noteIds.length;
    if (source.kind === 'browser') {
      const prepared = await prepareBrowserNotes(source.tabId, {
        noteIds: source.noteIds,
        target:
          target.kind === 'conversation'
            ? { kind: 'conversation', name: target.name }
            : target.kind === 'agent'
              ? { kind: 'agent', agentId: target.agentId }
              : { kind: 'draft', draftId: draftId! },
      });
      attachmentPaths = prepared.attachmentPaths;
      warnings = prepared.warnings;
      browserNotes = prepared.notes;
      count = prepared.notes.length;
    }

    const prefix = attachmentPaths.map(attachmentMention).join('\n');
    const lead = leadSentence(source, count);
    const messageOf = (entry: ContextEntry) => {
      const envelope = formatContextEnvelope([entry]);
      if (target.kind === 'new-conversation') return `${lead}\n\n${envelope}`;
      // An agent reads files by the absolute paths in the envelope; only conversations take `@` attachments.
      return target.kind === 'agent' ? envelope : [prefix, envelope].filter(Boolean).join('\n');
    };

    let message: string;
    if (source.kind === 'browser') {
      const fitted = fitBrowserEntry(browserNotes, source.includePageDetails, messageOf, MESSAGE_MAX_LENGTH);
      if ('tooLong' in fitted) return refuse(tooLongText(fitted.tooLong));
      message = fitted.text;
    } else {
      const notes = getReviewNotes(source.scopeKey, source.noteIds);
      count = notes.length;
      message = messageOf(reviewNotesContext(notes, source.scopeLabel));
      if (message.length > MESSAGE_MAX_LENGTH) return refuse(tooLongText(message.length));
    }

    let success: string;
    if (target.kind === 'conversation') {
      await enqueueConversationSend(target.name, () =>
        sendConversationMessage(target.name, message, undefined, undefined, undefined, { clientMessageId: crypto.randomUUID() }),
      );
      success = `Sent to ${target.title}`;
    } else if (target.kind === 'agent') {
      await sendConversationMessage(target.agentId, message, target.agentId);
      success = `Sent to ${target.label}`;
    } else {
      const created = await context.createConversation(newConversationProjectKey(target.deckKey), message, {
        attachments: attachmentPaths,
        draftId: draftId!,
        issueId: target.issueId,
      });
      if ('error' in created) return refuse(`Couldn't start the conversation: ${created.error}. ${KEPT}`);
      success = `Started ${created.name} with ${count} ${plural(count, 'note', 'notes')}`;
    }

    await removeDeliveredNotes(source);
    toast.success(success);
    for (const warning of warnings) toast.warning(warning);
    return { sent: true };
  } catch (error) {
    return refuse(failureText(error, target));
  } finally {
    release();
  }
}

// ─── Attach ─────────────────────────────────────────────────────────────────

/** Puts the notes into the conversation's composer as a chip and opens it; nothing is sent. */
export async function attachNotes(
  source: NoteSource,
  target: { readonly name: string; readonly title: string },
  context: NoteDeliveryContext,
): Promise<SendOutcome> {
  const release = holdInFlight(source.noteIds);
  try {
    let count: number;
    if (source.kind === 'browser') {
      const prepared = await prepareBrowserNotes(source.tabId, { noteIds: source.noteIds, target: { kind: 'conversation', name: target.name } });
      const fitted = fitBrowserEntry(prepared.notes, source.includePageDetails, (entry) => formatContextEnvelope([entry]), ATTACH_ENVELOPE_BUDGET);
      if ('tooLong' in fitted) return refuse(tooLongText(fitted.tooLong));
      count = prepared.notes.length;
      addContextChip(target.name, {
        id: crypto.randomUUID(),
        kind: 'browser-notes',
        tabId: source.tabId,
        noteIds: prepared.notes.map((note) => note.id),
        notes: prepared.notes,
        includePageDetails: fitted.includePageDetails,
        files: prepared.attachmentPaths,
      });
      for (const warning of prepared.warnings) toast.warning(warning);
    } else {
      const notes = getReviewNotes(source.scopeKey, source.noteIds);
      const envelope = formatContextEnvelope([reviewNotesContext(notes, source.scopeLabel)]);
      if (envelope.length > ATTACH_ENVELOPE_BUDGET) return refuse(tooLongText(envelope.length));
      count = notes.length;
      addContextChip(target.name, {
        id: crypto.randomUUID(),
        kind: 'review-notes',
        scopeKey: source.scopeKey,
        scopeLabel: source.scopeLabel,
        noteIds: notes.map((note) => note.id),
        notes,
      });
    }
    openConversationBeside(context.deckKey ?? NO_PROJECT_KEY, target.name, target.title);
    toast.success(`Attached ${count} ${plural(count, 'note', 'notes')} to ${target.title}. Nothing is sent until you press Send.`);
    return { sent: true };
  } catch (error) {
    return refuse(error instanceof BrowserNotesApiError ? `${error.message} ${KEPT}` : `Couldn't attach the notes: ${error instanceof Error ? error.message : String(error)}. ${KEPT}`);
  } finally {
    release();
  }
}
