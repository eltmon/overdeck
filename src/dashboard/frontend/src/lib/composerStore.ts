/**
 * composerStore — per-conversation ephemeral composer state that must survive a
 * pane unmount.
 *
 * PAN-1591's side-by-side splits render only the *active* pane (Stage/index.tsx
 * renders `activePane` + an optional secondary; every other pane is unmounted,
 * not hidden). Switching conversations therefore destroys ComposerFooter and
 * ConversationView entirely. Anything those components kept in React
 * `useState` — the "Sending…" indicator, pasted attachments, the optimistic sent
 * message, and the failed-send retry outbox — was silently discarded on every
 * switch and recreated empty on return.
 *
 * Drafts already survive a switch because they live in `localStorage`. This
 * store is the in-memory equivalent for the state that *can't* be serialized:
 * blob preview URLs, `File` handles, and in-flight sends. It is module-level, so
 * it outlives any component, and keyed by conversation name (the same key drafts
 * use) so each conversation keeps its own state.
 *
 * Scope: in-memory survival across switches within a single page session. This
 * is deliberately NOT reload-durable — making pasted attachments survive a full
 * reload is tracked separately in #1592.
 *
 * Empty slices are pruned so the map only ever holds conversations that have
 * live ephemeral state.
 */
import type { ComposerCommandResult } from '@overdeck/contracts';
import {
  MessageSendError,
  requestConversationMessageCancel,
  sendConversationMessage,
  sendFailureDetails,
  type SendFailureDetails,
} from './composerSend';
import { reconcileComposerEchoes, type SendIdentity } from './composerEchoes';
import { enqueueConversationSend, resetConversationSendQueues } from './composerSendQueue';
import { heldRowId } from './heldMessages';
import { create } from 'zustand';
import { announce } from './announcer';
import type { ChatMessage, FailedMessage, SubagentSummary } from '../components/chat/chat-types';
import { ATTACHMENT_ACCEPT, classifyAttachmentKind } from './attachmentTypes';
import { cancelUpload, deleteUpload, enqueueUploads, resetUploads, type AttachmentPatch, type PendingAttachment } from './composerUploads';

export type { FailedMessage } from '../components/chat/chat-types';
export type { PendingAttachment } from './composerUploads';

/** A file that a stored draft brings back (PAN-7493); the store adds the preview and the owner. */
export type RestoredAttachment = Omit<PendingAttachment, 'conversationName' | 'previewUrl'>;

// ─── Per-conversation slice ────────────────────────────────────────────────────

interface ComposerSlice {
  /** A send (or model/harness switch) is in flight for this conversation. */
  sending: boolean;
  /** Send was pressed and waits for this slice's uploads (PAN-7160). */
  waitingForUploads: boolean;
  /** Pending images/files awaiting (or finished) upload. */
  attachments: PendingAttachment[];
  /** Optimistically-rendered user message(s) shown before the server echoes them. */
  optimistic: ChatMessage[];
  /** Server message count captured when the optimistic message was added, so the
   *  view can tell when the real message has arrived and drop the optimistic copy. */
  optimisticBaseCount: number;
  consumedEchoIds: string[];
  /** Rejected or unconfirmed sends, with recovery actions in the timeline. */
  failed: FailedMessage[];
  /** Structured results from dashboard-intercepted `/pan` commands. */
  commandResults: ChatMessage[];
}

// Stable empty fallbacks so selectors return a referentially-stable value when a
// conversation has no slice (avoids re-render churn). Never mutated — consumers
// only read/map/filter/spread them.
const EMPTY_ATTACHMENTS: PendingAttachment[] = [];
const EMPTY_OPTIMISTIC: ChatMessage[] = [];
const EMPTY_FAILED: FailedMessage[] = [];
const EMPTY_COMMAND_RESULTS: ChatMessage[] = [];

function emptySlice(): ComposerSlice {
  return {
    sending: false,
    waitingForUploads: false,
    attachments: [],
    optimistic: [],
    optimisticBaseCount: 0,
    consumedEchoIds: [],
    failed: [],
    commandResults: [],
  };
}

function isEmptySlice(s: ComposerSlice): boolean {
  return (
    !s.sending &&
    !s.waitingForUploads &&
    s.attachments.length === 0 &&
    s.optimistic.length === 0 &&
    s.failed.length === 0 &&
    s.commandResults.length === 0
  );
}

// ─── Message send (shared by the composer and the retry outbox) ─────────────────

export { isComposerCommandResult, MessageSendError, sendConversationMessage, sendFailureDetails } from './composerSend';
export type { ComposerCommandConfirmation, SendFailureDetails } from './composerSend';

// ─── Cancel (PAN-5237) ──────────────────────────────────────────────────────────

/** clientMessageIds cancelled before (or while) their POST ran; consumed by the send that owns them. */
const cancelledSendIds = new Set<string>();

/** A mounted composer that can take a cancelled message's text back. */
export interface ComposerRestoreTarget {
  isEmpty(): boolean;
  setText(text: string): void;
  /** PAN-5852: the editor text, one line per paragraph (the inverse of setText). */
  getText(): string;
  /** PAN-5852: focus the editor with the cursor at the end. */
  focusEnd(): void;
  /** PAN-7493: empty the editor now, without focusing it. */
  clear(): void;
}

const restoreTargets = new Map<string, ComposerRestoreTarget>();

/** Register the conversation's mounted composer; the returned function unregisters it. */
export function registerComposerRestoreTarget(conversationName: string, target: ComposerRestoreTarget): () => void {
  restoreTargets.set(conversationName, target);
  return () => {
    if (restoreTargets.get(conversationName) === target) restoreTargets.delete(conversationName);
  };
}

/** PAN-5852: the conversation's mounted composer, if any (Edit from here appends to it). */
export function getComposerRestoreTarget(conversationName: string): ComposerRestoreTarget | null {
  return restoreTargets.get(conversationName) ?? null;
}

/** True once, when the send with this id was cancelled. */
export function consumeCancelledSend(clientMessageId: string): boolean {
  return cancelledSendIds.delete(clientMessageId);
}

/** The outbox entry for a cancelled message (D8): Resend mints a fresh clientMessageId. */
function cancelledEntry(
  base: Pick<FailedMessage, 'text' | 'createdAt' | 'clientMessageId' | 'echoBaselineIds'> & { id?: string },
): FailedMessage {
  return {
    id: base.id ?? `failed-${crypto.randomUUID()}`,
    text: base.text,
    createdAt: base.createdAt,
    kind: 'prompt',
    code: 'cancelled',
    retryable: true,
    deliveryUnknown: false,
    ...(base.clientMessageId ? { clientMessageId: base.clientMessageId } : {}),
    ...(base.echoBaselineIds ? { echoBaselineIds: base.echoBaselineIds } : {}),
  };
}

/**
 * Run one cancellable POST. A send cancelled while queued never starts; a send
 * whose cancel was confirmed (or that the server answered 409 code 'cancelled')
 * settles as cancelled instead of failing. Any other error is rethrown.
 * `restartClock: false` keeps the bubble's createdAt: a `retry: true` resend
 * must still match an echo of the original send.
 */
export async function runCancellableSend<T>(
  conversationName: string,
  clientMessageId: string,
  route: 'conversation' | 'agent',
  send: () => Promise<T>,
  restartClock = true,
): Promise<{ cancelled: true } | { cancelled: false; result: T }> {
  const store = useComposerStore.getState();
  if (consumeCancelledSend(clientMessageId)) {
    store.settleCancelled(conversationName, clientMessageId);
    return { cancelled: true };
  }
  store.markSendStarted(conversationName, clientMessageId, route, restartClock);
  try {
    return { cancelled: false, result: await send() };
  } catch (err) {
    // consumeCancelledSend also clears an id a server-confirmed cancel added.
    if (consumeCancelledSend(clientMessageId) || (err instanceof MessageSendError && err.code === 'cancelled')) {
      useComposerStore.getState().settleCancelled(conversationName, clientMessageId);
      return { cancelled: true };
    }
    throw err;
  }
}

export function revokePreviewUrl(previewUrl: string | null): void {
  if (previewUrl && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(previewUrl);
  }
}

// ─── Store ──────────────────────────────────────────────────────────────────────

interface ComposerStore {
  byConversation: Record<string, ComposerSlice>;

  setSending(conversationName: string, value: boolean): void;
  setWaitingForUploads(conversationName: string, value: boolean): void;

  /**
   * Enqueue allowed files for upload. Rejected files are returned so the UI can
   * surface a "N files not supported" hint. Files are classified by MIME type and
   * extension against the server allowlist; any unsupported file is rejected.
   */
  enqueueAttachments(conversationName: string, files: File[]): { rejected: File[] };
  /** Patch a single pending attachment (used by the upload pump). */
  updateAttachment(conversationName: string, id: string, patch: Partial<PendingAttachment>): void;
  /** PAN-7493: add stored files in front of the slice's own, without an upload. Ids it already has are skipped. */
  restoreAttachments(conversationName: string, attachments: RestoredAttachment[]): void;
  /** Retry on a failed card: upload the same file again. */
  retryAttachment(conversationName: string, id: string): void;
  /** Remove one attachment (the ✕ button): revokes its preview and deletes its server upload. */
  removeAttachment(conversationName: string, id: string): void;
  /** Drop all of a conversation's attachments after a successful send: revokes previews
   *  but does NOT delete the server uploads — the sent message references them. */
  consumeAttachments(conversationName: string): void;

  addOptimistic(conversationName: string, text: string, serverBaseCount: number, identity?: SendIdentity): void;
  acknowledgeOptimistic(conversationName: string, text: string, clientMessageId?: string): void;
  reconcileEchoes(conversationName: string, messages: ChatMessage[], subagents?: SubagentSummary[]): void;
  markDeliveryUnknown(conversationName: string, id: string): void;
  /**
   * PAN-5184: reset a bubble's send clock when its POST actually starts, so time
   * spent waiting in the send queue never counts toward TURN_STALL_MS.
   */
  markSendStarted(
    conversationName: string,
    clientMessageId: string,
    route?: 'conversation' | 'agent',
    restartClock?: boolean,
  ): void;
  /** PAN-7275: the server has this message; its delivery is not settled yet. */
  markReceived(conversationName: string, clientMessageId: string): void;
  /** An accepted bubble stayed unmatched too long while not streaming: move it
   * to the outbox as a 'Not found in transcript' entry (PAN-4247). */
  markNotFoundInTranscript(conversationName: string, id: string): void;
  clearOptimistic(conversationName: string): void;

  /** PAN-5665: a conversation name now names a new run. Drop the old run's echoes and /pan results, and stop its held prompts from auto-sending. */
  resetForNewRun(conversationName: string): void;

  /**
   * PAN-4278: the server refused to paste because a permission prompt is up
   * (409 permission-pending). Keep the bubble as 'held' until the prompt clears.
   */
  hold(conversationName: string, clientMessageId: string): void;
  /**
   * PAN-5184: when a message is queued behind one already held, hold it too
   * instead of letting it overtake. Returns true when it held the bubble.
   */
  holdBehindHeld(conversationName: string, clientMessageId: string): boolean;
  /**
   * Resend every held message of a conversation, in order, each with a fresh
   * clientMessageId (the receipts cache replays the 409 for the old one). A
   * second permission-pending re-holds; any other failure goes to the outbox.
   */
  releaseHeld(conversationName: string): Promise<void>;
  /**
   * PAN-5237: a send was cancelled. Remove its bubble and give the text back to
   * the empty mounted composer, else keep it in the outbox as Cancelled. Idempotent.
   */
  settleCancelled(conversationName: string, clientMessageId: string): void;
  /**
   * PAN-5237: Cancel on a Sending… or held bubble (found by id in any
   * conversation). Queued and held sends cancel locally; an in-flight send asks
   * the server and never aborts its POST.
   */
  cancelSend(messageId: string): Promise<void>;
  /** PAN-5237: Cancel on an offline-held outbox entry, so the reconnect flush skips it. */
  cancelHeldOffline(failedId: string): void;

  /** A send POST failed: preserve it in the retry outbox with its original lane. */
  failSend(conversationName: string, text: string, kind?: FailedMessage['kind'], details?: SendFailureDetails): void;
  /** A prompt submitted while the server is unreachable: hold it, unsent, until reconnect (PAN-4279). */
  holdSend(
    conversationName: string,
    text: string,
    identity: { clientMessageId: string; deliverAs?: FailedMessage['deliverAs'] },
  ): void;
  removeFailed(conversationName: string, id: string): void;

  addCommandResult(
    conversationName: string,
    commandText: string,
    result: ComposerCommandResult,
  ): void;
  replaceCommandResult(
    conversationName: string,
    messageId: string,
    result: ComposerCommandResult,
  ): void;
  removeCommandResult(conversationName: string, messageId: string): void;

  /**
   * Re-send a message from the retry outbox through its original lane. Prompts
   * retain the existing optimistic-bubble and compaction recovery behavior.
   * Commands never become prompt bubbles; their structured result is appended
   * to the command timeline instead.
   */
  retryFailed(
    conversationName: string,
    failedId: string,
    text: string,
    serverBaseCount: number,
    agentId?: string,
    serverMessageIds?: string[],
  ): Promise<ComposerCommandResult | null>;
}

/** Immutably update one conversation's slice, pruning it when it becomes empty. */
function mutateSlice(
  byConversation: Record<string, ComposerSlice>,
  conversationName: string,
  fn: (slice: ComposerSlice) => ComposerSlice,
): Record<string, ComposerSlice> {
  const current = byConversation[conversationName] ?? emptySlice();
  const next = fn(current);
  const result = { ...byConversation };
  if (isEmptySlice(next)) {
    delete result[conversationName];
  } else {
    result[conversationName] = next;
  }
  return result;
}

/** Conversations with a held-message release in flight (PAN-4278). */
const releasingConversations = new Set<string>();

async function releaseHeldMessages(conversationName: string): Promise<void> {
  const { getState, setState } = useComposerStore;
  for (;;) {
    // PAN-5184: each resend waits its turn behind in-flight composer sends.
    const outcome = await enqueueConversationSend(conversationName, async (): Promise<'next' | 'stop' | 'done'> => {
      // Re-read each time: a discard or a new hold may have changed the list.
      const message = getState().byConversation[conversationName]?.optimistic.find((m) => m.deliveryState === 'held');
      if (!message) return 'done';
      const clientMessageId = crypto.randomUUID();
      // Back to a fresh pending send before the await; the stall timer starts from now.
      setState((state) => ({
        byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
          ...s,
          optimistic: s.optimistic.map((m) => m.id === message.id
            ? { ...m, clientMessageId, deliveryState: 'pending' as const, heldAt: undefined, cancelState: undefined, received: undefined, createdAt: new Date().toISOString() }
            : m),
        })),
      }));
      try {
        const sent = await runCancellableSend(conversationName, clientMessageId, 'conversation', () =>
          sendConversationMessage(conversationName, message.text, undefined, undefined, undefined, {
            clientMessageId, onReceived: () => getState().markReceived(conversationName, clientMessageId),
          }));
        if (sent.cancelled) return 'next';
        getState().acknowledgeOptimistic(conversationName, message.text, clientMessageId);
        return 'next';
      } catch (err) {
        if (err instanceof MessageSendError && err.code === 'permission-pending') {
          // The prompt is up again: re-hold and leave the rest held behind it.
          getState().hold(conversationName, clientMessageId);
          return 'stop';
        }
        getState().failSend(conversationName, message.text, 'prompt', { ...sendFailureDetails(err), clientMessageId });
        return 'next';
      }
    });
    if (outcome !== 'next') return;
  }
}

/** PAN-8432: a screen reader hears that Enter did not send the message yet. */
const announceHeld = (clientMessageId: string): void =>
  announce('Message waits until you answer the permission prompt.', `held:${clientMessageId}`);

/** The upload queue reports every change here. */
function applyUploadPatch(attachment: PendingAttachment, patch: AttachmentPatch): void {
  useComposerStore.getState().updateAttachment(attachment.conversationName, attachment.id, patch);
}

export const useComposerStore = create<ComposerStore>((set, get) => ({
  byConversation: {},

  setSending: (conversationName, value) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) =>
        s.sending === value ? s : { ...s, sending: value },
      ),
    })),

  setWaitingForUploads: (conversationName, value) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({ ...s, waitingForUploads: value })),
    })),

  enqueueAttachments: (conversationName, files) => {
    const accepted: PendingAttachment[] = [];
    const rejected: File[] = [];
    for (const file of files) {
      const kind = classifyAttachmentKind(file);
      if (!kind) {
        rejected.push(file);
        continue;
      }
      accepted.push({
        id: crypto.randomUUID(),
        conversationName,
        kind,
        file,
        previewUrl: kind === 'image' ? URL.createObjectURL(file) : null,
        serverPath: null,
        error: null,
        upload: { phase: 'queued', percent: null },
      });
    }
    if (accepted.length === 0) return { rejected };
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        attachments: [...s.attachments, ...accepted],
      })),
    }));
    enqueueUploads(accepted, applyUploadPatch);
    return { rejected };
  },

  updateAttachment: (conversationName, id, patch) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        attachments: s.attachments.map((attachment) => (attachment.id === id ? { ...attachment, ...patch } : attachment)),
      })),
    })),

  restoreAttachments: (conversationName, attachments) => {
    const shown = getConversationAttachments(conversationName);
    const restored = attachments
      .filter(({ id }) => !shown.some((attachment) => attachment.id === id))
      .map((attachment): PendingAttachment => ({
        ...attachment,
        conversationName,
        previewUrl: attachment.kind === 'image' && attachment.serverPath ? URL.createObjectURL(attachment.file) : null,
      }));
    if (restored.length === 0) return;
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        attachments: [...restored, ...s.attachments],
      })),
    }));
  },

  retryAttachment: (conversationName, id) => {
    const attachment = getConversationAttachments(conversationName).find((candidate) => candidate.id === id);
    if (!attachment?.error || attachment.retryable === false) return;
    get().updateAttachment(conversationName, id, { error: null, upload: { phase: 'queued', percent: null } });
    enqueueUploads([attachment], applyUploadPatch);
  },

  removeAttachment: (conversationName, id) => {
    const slice = get().byConversation[conversationName];
    const attachment = slice?.attachments.find((candidate) => candidate.id === id);
    if (attachment) {
      revokePreviewUrl(attachment.previewUrl);
      if (attachment.serverPath) {
        // Upload finished — delete the server copy directly.
        deleteUpload(conversationName, attachment.serverPath);
      } else {
        // Still uploading or queued.
        cancelUpload(id);
      }
    }
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        attachments: s.attachments.filter((candidate) => candidate.id !== id),
      })),
    }));
  },

  consumeAttachments: (conversationName) => {
    const slice = get().byConversation[conversationName];
    if (!slice) return;
    for (const attachment of slice.attachments) {
      revokePreviewUrl(attachment.previewUrl);
    }
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        attachments: [],
      })),
    }));
  },

  addOptimistic: (conversationName, text, serverBaseCount, identity) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        // Only anchor the baseline when starting a fresh optimistic batch. A
        // second send while the first is still in flight must APPEND, not
        // replace — otherwise the first "Sending…" bubble vanishes (PAN-1591).
        optimisticBaseCount: s.optimistic.length === 0 ? serverBaseCount : s.optimisticBaseCount,
        optimistic: [
          ...s.optimistic,
          {
            id: `optimistic-${identity?.clientMessageId ?? crypto.randomUUID()}`,
            ...identity,
            echoBaselineIds: identity?.echoBaselineIds,
            deliveryState: 'pending',
            role: 'user',
            text,
            createdAt: identity?.createdAt ?? new Date().toISOString(),
          },
        ],
      })),
    })),

  acknowledgeOptimistic: (conversationName, text, clientMessageId) => {
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => {
        let acknowledged = false;
        return {
          ...s,
          optimistic: s.optimistic.map((message) => {
            if (acknowledged || message.acknowledged || (clientMessageId ? message.clientMessageId !== clientMessageId : message.text !== text)) return message;
            acknowledged = true;
            return { ...message, acknowledged: true, deliveryState: 'accepted' as const };
          }),
        };
      }),
    }));
    // PAN-8432: every successful send ends here. Not in markReceived: the server says "received" before it
    // delivers, so a message that fails or waits for a permission prompt would be spoken as sent.
    announce('Message sent.', clientMessageId ? `sent:${clientMessageId}` : undefined);
  },

  clearOptimistic: (conversationName) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) =>
        s.optimistic.length === 0 ? s : { ...s, optimistic: [], optimisticBaseCount: 0 },
      ),
    })),

  resetForNewRun: (conversationName) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        optimistic: [],
        optimisticBaseCount: 0,
        commandResults: [],
        failed: s.failed.map((failed) => failed.heldOffline ? cancelledEntry(failed) : failed),
      })),
    })),

  reconcileEchoes: (conversationName, messages, subagents = []) => {
    const slice = get().byConversation[conversationName];
    if (!slice) return;
    const next = reconcileComposerEchoes(slice, messages, subagents);
    if (next === slice) return;
    set((state) => ({ byConversation: mutateSlice(state.byConversation, conversationName, () => next) }));
  },

  markDeliveryUnknown: (conversationName, id) => set((state) => ({
    byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
      ...s,
      optimistic: s.optimistic.map((message) => message.id === id && !message.acknowledged
        ? { ...message, deliveryState: 'unknown' } : message),
    })),
  })),

  markSendStarted: (conversationName, clientMessageId, route, restartClock = true) => set((state) => ({
    byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
      ...s,
      optimistic: s.optimistic.map((message) => message.clientMessageId === clientMessageId
        ? {
          ...message,
          ...(restartClock ? { createdAt: new Date().toISOString() } : {}),
          deliveryState: message.deliveryState === 'unknown' ? 'pending' as const : message.deliveryState,
          // PAN-5237: only a bubble that opted into Cancel (sendPhase set) becomes cancellable.
          ...(message.sendPhase ? { sendPhase: 'in-flight' as const, sendRoute: route ?? 'conversation' } : {}),
        } : message),
    })),
  })),

  markReceived: (conversationName, clientMessageId) => set((state) => ({
    byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
      ...s,
      optimistic: s.optimistic.map((message) => (message.clientMessageId === clientMessageId ? { ...message, received: true } : message)),
    })),
  })),

  markNotFoundInTranscript: (conversationName, id) => set((state) => ({
    byConversation: mutateSlice(state.byConversation, conversationName, (s) => {
      const entry = s.optimistic.find((message) => message.id === id);
      if (!entry) return s;
      return {
        ...s,
        optimistic: s.optimistic.filter((message) => message.id !== id),
        failed: [...s.failed, {
          ...entry,
          id: `failed-${crypto.randomUUID()}`,
          kind: 'prompt',
          notFoundInTranscript: true,
          deliveryUnknown: true,
          retryable: true,
          error: 'No transcript record after 4 minutes. It may still arrive; resending can duplicate it.',
        }],
      };
    }),
  })),

  hold: (conversationName, clientMessageId) => {
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        optimistic: s.optimistic.map((message) => message.clientMessageId === clientMessageId
          ? { ...message, deliveryState: 'held' as const, heldAt: Date.now(), cancelState: undefined, received: undefined } : message),
      })),
    }));
    announceHeld(clientMessageId);
  },

  holdBehindHeld: (conversationName, clientMessageId) => {
    const optimistic = get().byConversation[conversationName]?.optimistic ?? [];
    const blocked = optimistic.some((message) =>
      message.clientMessageId !== clientMessageId && message.deliveryState === 'held');
    if (!blocked) return false;
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        optimistic: s.optimistic.map((message) => message.clientMessageId === clientMessageId
          ? { ...message, deliveryState: 'held' as const, heldAt: Date.now() } : message),
      })),
    }));
    announceHeld(clientMessageId);
    return true;
  },

  releaseHeld: async (conversationName) => {
    // One release per conversation at a time keeps held messages in order and
    // sent once; the store change after it finishes triggers the next one.
    if (releasingConversations.has(conversationName)) return;
    releasingConversations.add(conversationName);
    try {
      await releaseHeldMessages(conversationName);
    } finally {
      releasingConversations.delete(conversationName);
    }
  },

  settleCancelled: (conversationName, clientMessageId) => {
    const bubble = get().byConversation[conversationName]?.optimistic
      .find((message) => message.clientMessageId === clientMessageId);
    if (!bubble) return;
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        optimistic: s.optimistic.filter((message) => message.id !== bubble.id),
      })),
    }));
    const target = restoreTargets.get(conversationName);
    if (target?.isEmpty()) {
      target.setText(bubble.text);
      return;
    }
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        failed: [...s.failed, cancelledEntry({
          text: bubble.text,
          createdAt: bubble.createdAt ?? new Date().toISOString(),
          clientMessageId,
          echoBaselineIds: bubble.echoBaselineIds,
        })],
      })),
    }));
  },

  cancelSend: async (messageId) => {
    const find = () => {
      const byConversation = get().byConversation;
      for (const name of Object.keys(byConversation)) {
        const message = byConversation[name]!.optimistic.find((candidate) => candidate.id === messageId);
        if (message) return { name, message };
      }
      return null;
    };
    const found = find();
    if (!found) {
      // PAN-8450: a waiting row has the id of the bubble it becomes, and its entry is still in the outbox.
      const held = Object.values(get().byConversation).flatMap((slice) => slice.failed)
        .find((entry) => entry.heldOffline && heldRowId(entry) === messageId);
      if (held) get().cancelHeldOffline(held.id);
      return;
    }
    const { name, message } = found;
    const id = message.clientMessageId;
    const held = message.deliveryState === 'held';
    if (message.acknowledged || !id || (!held && !message.sendPhase)) return;
    if (held || message.sendPhase !== 'in-flight') {
      // Never POSTed (queued), or the server refused to paste (held): cancel locally.
      cancelledSendIds.add(id);
      get().settleCancelled(name, id);
      return;
    }
    if (message.sendRoute === 'agent' || message.cancelState === 'cancelling') return;
    const setCancelState = (cancelState: ChatMessage['cancelState']) => set((state) => ({
      byConversation: mutateSlice(state.byConversation, name, (s) => ({
        ...s,
        optimistic: s.optimistic.map((candidate) => candidate.id === messageId ? { ...candidate, cancelState } : candidate),
      })),
    }));
    setCancelState('cancelling');
    let outcome: 'cancelled' | 'delivered' | 'unknown';
    try {
      outcome = await requestConversationMessageCancel(name, id);
    } catch {
      outcome = 'unknown';
    }
    // The POST may have settled meanwhile (409 cancelled, success, failure): nothing left to do.
    const current = find()?.message;
    if (!current || current.clientMessageId !== id) return;
    if (outcome === 'cancelled') {
      // D3: the POST stays open; runCancellableSend consumes this id when it answers.
      cancelledSendIds.add(id);
      get().settleCancelled(name, id);
    } else {
      setCancelState(outcome === 'delivered' ? 'too-late' : 'unconfirmed');
    }
  },

  cancelHeldOffline: (failedId) => {
    const byConversation = get().byConversation;
    const name = Object.keys(byConversation).find((candidate) =>
      byConversation[candidate]!.failed.some((failed) => failed.id === failedId && failed.heldOffline));
    if (!name) return;
    const entry = byConversation[name]!.failed.find((failed) => failed.id === failedId)!;
    const target = restoreTargets.get(name);
    if (target?.isEmpty()) {
      target.setText(entry.text);
      get().removeFailed(name, failedId);
      return;
    }
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, name, (s) => ({
        ...s,
        failed: s.failed.map((failed) => failed.id === failedId ? cancelledEntry(entry) : failed),
      })),
    }));
  },

  failSend: (conversationName, text, kind = 'prompt', details) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => {
        const pending = kind === 'prompt' ? s.optimistic.find((message) => details?.clientMessageId
          ? message.clientMessageId === details.clientMessageId : message.text === text) : undefined;
        // An echo may settle the send before the HTTP request finishes.
        if (kind === 'prompt' && details?.clientMessageId && !pending) return s;
        return {
          ...s,
          optimistic: s.optimistic.filter((message) => message !== pending),
          failed: [...s.failed, {
            ...pending,
            id: `failed-${crypto.randomUUID()}`,
            clientMessageId: details?.clientMessageId ?? pending?.clientMessageId ?? crypto.randomUUID(),
            text, kind,
            createdAt: pending?.createdAt ?? new Date().toISOString(),
            ...details,
          }],
        };
      }),
    })),

  holdSend: (conversationName, text, { clientMessageId, deliverAs }) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        failed: [...s.failed, {
          id: `failed-${crypto.randomUUID()}`,
          text,
          kind: 'prompt',
          createdAt: new Date().toISOString(),
          clientMessageId,
          deliverAs,
          retryable: true,
          heldOffline: true,
        }],
      })),
    })),

  removeFailed: (conversationName, id) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        failed: s.failed.filter((failed) => failed.id !== id),
      })),
    })),

  addCommandResult: (conversationName, commandText, result) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        commandResults: [
          ...s.commandResults,
          {
            id: `command-result-${Date.now()}-${s.commandResults.length}`,
            role: 'system',
            text: commandText,
            commandText,
            commandResult: result,
            createdAt: new Date().toISOString(),
          },
        ],
      })),
    })),

  replaceCommandResult: (conversationName, messageId, result) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        commandResults: s.commandResults.map((message) =>
          message.id === messageId ? { ...message, commandResult: result } : message,
        ),
      })),
    })),

  removeCommandResult: (conversationName, messageId) =>
    set((state) => ({
      byConversation: mutateSlice(state.byConversation, conversationName, (s) => ({
        ...s,
        commandResults: s.commandResults.filter((message) => message.id !== messageId),
      })),
    })),

  retryFailed: async (conversationName, failedId, text, serverBaseCount, agentId, serverMessageIds) => {
    const { addOptimistic, addCommandResult, removeFailed, failSend } = get();
    const failed = get().byConversation[conversationName]?.failed.find(
      candidate => candidate.id === failedId,
    );
    if (!failed || failed.retryable === false || text !== failed.text) return null;
    const kind = failed.kind;
    // A not-found-in-transcript resend gets a fresh send identity (new
    // clientMessageId, no inherited createdAt, no retry flag): the original
    // send may still land, so this must read as a distinct message rather
    // than a retry of one the server might already be processing (PAN-4247).
    // Reusing the stale createdAt would also immediately re-trip the same
    // 4-minute stall timer on the new optimistic bubble. A 'not-delivered'
    // failure needs one too: the server cached that 502 under the old
    // clientMessageId, so a retry with it would replay the failure (PAN-4278).
    // PAN-5184: a response with deliveryUnknown: false proved nothing was pasted, and the
    // receipts cache would replay it under the old id, so the retry is a fresh send.
    const isFreshIdentity = failed.notFoundInTranscript === true || failed.code === 'not-delivered'
      || failed.deliveryUnknown === false;
    // A held message was never POSTed (PAN-4279): its first send keeps its
    // clientMessageId but is not a retry, and its bubble starts its clock now.
    const neverSent = failed.heldOffline === true;
    const clientMessageId = isFreshIdentity ? crypto.randomUUID() : (failed.clientMessageId ?? crypto.randomUUID());
    if (kind === 'prompt') {
      // Preserve the ordinary prompt path byte-for-byte: move the text onto a
      // recoverable optimistic surface before clearing the outbox and POSTing.
      addOptimistic(conversationName, text, serverBaseCount, isFreshIdentity || neverSent
        ? { clientMessageId, echoBaselineIds: failed.echoBaselineIds ?? serverMessageIds, sendPhase: 'queued' }
        : { clientMessageId, echoBaselineIds: failed.echoBaselineIds ?? serverMessageIds, createdAt: failed.createdAt, sendPhase: 'queued' });
    }
    removeFailed(conversationName, failedId);
    try {
      const send = () => sendConversationMessage(conversationName, text, agentId, failed.deliverAs, undefined,
        { clientMessageId, ...(isFreshIdentity || neverSent ? {} : { retry: true }), onReceived: () => get().markReceived(conversationName, clientMessageId) });
      // PAN-5184: a retry waits behind in-flight composer sends of this conversation.
      // PAN-5237: a prompt retry is cancellable like a composer send.
      let result: ComposerCommandResult | null;
      if (kind === 'prompt') {
        const sent = await enqueueConversationSend(conversationName, () =>
          runCancellableSend(conversationName, clientMessageId, agentId ? 'agent' : 'conversation', send,
            isFreshIdentity || neverSent));
        if (sent.cancelled) return null;
        result = sent.result;
      } else {
        result = await enqueueConversationSend(conversationName, send);
      }
      if (kind === 'prompt') get().acknowledgeOptimistic(conversationName, text, clientMessageId);
      if (kind === 'command' && result && result.kind !== 'ui') {
        addCommandResult(conversationName, text, result);
      }
      return result;
    } catch (err) {
      failSend(conversationName, text, kind, { ...sendFailureDetails(err), clientMessageId, deliverAs: failed.deliverAs });
      return null;
    }
  },
}));

// ─── Selectors ──────────────────────────────────────────────────────────────────

export function useConversationSending(conversationName: string): boolean {
  return useComposerStore((s) => s.byConversation[conversationName]?.sending ?? false);
}

export function useWaitingForUploads(conversationName: string): boolean {
  return useComposerStore((s) => s.byConversation[conversationName]?.waitingForUploads ?? false);
}

export function useConversationAttachments(conversationName: string): PendingAttachment[] {
  return useComposerStore((s) => s.byConversation[conversationName]?.attachments ?? EMPTY_ATTACHMENTS);
}

export function useConversationOptimistic(conversationName: string): ChatMessage[] {
  return useComposerStore((s) => s.byConversation[conversationName]?.optimistic ?? EMPTY_OPTIMISTIC);
}

export function useConversationOptimisticBaseCount(conversationName: string): number {
  return useComposerStore((s) => s.byConversation[conversationName]?.optimisticBaseCount ?? 0);
}

export function useConversationFailed(conversationName: string): FailedMessage[] {
  return useComposerStore((s) => s.byConversation[conversationName]?.failed ?? EMPTY_FAILED);
}

export function useConversationCommandResults(conversationName: string): ChatMessage[] {
  return useComposerStore(
    (s) => s.byConversation[conversationName]?.commandResults ?? EMPTY_COMMAND_RESULTS,
  );
}

/** Non-hook synchronous read of a conversation's pending attachments (for event handlers). */
export function getConversationAttachments(conversationName: string): PendingAttachment[] {
  return useComposerStore.getState().byConversation[conversationName]?.attachments ?? EMPTY_ATTACHMENTS;
}

/** The `accept` attribute value for the composer's hidden file input. */
export function getAttachmentAccept(): string {
  return ATTACHMENT_ACCEPT;
}

/**
 * Test-only: reset all module-level composer state (the store map AND the
 * upload pump's queue/in-flight counters/removed-id set) between cases. The
 * store is a process singleton, so without this state bleeds across tests.
 */
export function resetComposerStore(): void {
  resetUploads();
  releasingConversations.clear();
  cancelledSendIds.clear();
  restoreTargets.clear();
  resetConversationSendQueues();
  useComposerStore.setState({ byConversation: {} });
}
