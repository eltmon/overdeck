/**
 * PAN-5852 Edit from here: the client side of a conversation rewind.
 *
 * The dialog loads the server's options (eligibility, file-restore availability and
 * the target message split into prompt and attachments), fetches the attachment
 * bytes before anything changes, posts the rewind, then puts the prompt and the
 * attachments back in the composer (D-18). `useConversationRewindStore` marks a
 * conversation while its POST is in flight so the composer cannot send meanwhile;
 * it is in-memory only (D-28).
 */
import { toast } from 'sonner';
import { create } from 'zustand';

import { getComposerRestoreTarget, useComposerStore } from './composerStore';
import { loadDraft, saveDraft } from './composerDraft';

export const REWIND_POST_TIMEOUT_MS = 120_000;

export interface RewindAttachmentRef {
  fileName: string;
  url: string;
}

export interface RewindOptions {
  conversation: { ok: boolean; code?: string; reason?: string };
  files: { available: boolean; reason?: string; headMoved?: boolean };
  restore: { prompt: string; attachments: RewindAttachmentRef[] };
  lastRowId: string | null;
}

export interface RewindRequest {
  messageId: string;
  expectedLastRowId: string | null;
  restoreFiles: boolean;
}

export interface RewindResult {
  filesRestored: boolean;
  safetyRef?: string;
  headMoved?: boolean;
}

/** A refused or failed rewind. A 4xx changed nothing; a 5xx may have changed something. */
export class RewindRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly safetyRef?: string) {
    super(message);
    this.name = 'RewindRequestError';
  }
}

/** The POST did not answer within REWIND_POST_TIMEOUT_MS; the rewind may still have happened. */
export class RewindTimeoutError extends Error {
  constructor() {
    super('The rewind did not finish within 2 minutes. Check the conversation before retrying.');
    this.name = 'RewindTimeoutError';
  }
}

interface ConversationRewindState {
  rewinding: Record<string, boolean>;
  setRewinding: (conversationName: string, value: boolean) => void;
}

export const useConversationRewindStore = create<ConversationRewindState>()((set) => ({
  rewinding: {},
  setRewinding: (conversationName, value) => set((state) => {
    const rewinding = { ...state.rewinding };
    if (value) rewinding[conversationName] = true;
    else delete rewinding[conversationName];
    return { rewinding };
  }),
}));

function conversationPath(conversationName: string): string {
  return `/api/conversations/${encodeURIComponent(conversationName)}`;
}

async function errorBody(response: Response): Promise<{ error?: string; code?: string; reason?: string; safetyRef?: string }> {
  return (await response.json().catch(() => null)) ?? {};
}

export async function fetchRewindOptions(conversationName: string, messageId: string): Promise<RewindOptions> {
  const response = await fetch(`${conversationPath(conversationName)}/rewind/options?messageId=${encodeURIComponent(messageId)}`);
  if (!response.ok) {
    const body = await errorBody(response);
    throw new RewindRequestError(body.error ?? body.reason ?? 'Could not load the rewind options', response.status, body.code);
  }
  return (await response.json()) as RewindOptions;
}

/** Fetches each attachment into a File; one that fails raises a toast and is skipped. */
export async function fetchAttachmentFiles(attachments: readonly RewindAttachmentRef[]): Promise<File[]> {
  const files: File[] = [];
  for (const attachment of attachments) {
    try {
      const response = await fetch(attachment.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      files.push(new File([blob], attachment.fileName, { type: blob.type }));
    } catch {
      toast.error(`Could not restore the attachment ${attachment.fileName}`);
    }
  }
  return files;
}

/** Posts the rewind with a 120 s timeout; the conversation is marked as rewinding until it settles. */
export async function postRewind(conversationName: string, body: RewindRequest): Promise<RewindResult> {
  const store = useConversationRewindStore.getState();
  store.setRewinding(conversationName, true);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REWIND_POST_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(`${conversationPath(conversationName)}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw new RewindTimeoutError();
      throw error;
    }
    if (!response.ok) {
      const data = await errorBody(response);
      throw new RewindRequestError(data.error ?? data.reason ?? 'The rewind failed', response.status, data.code, data.safetyRef);
    }
    return (await response.json()) as RewindResult;
  } finally {
    clearTimeout(timer);
    useConversationRewindStore.getState().setRewinding(conversationName, false);
  }
}

export interface EditFromHereTarget {
  conversationName: string;
  messageId: string;
}

interface EditFromHereState {
  target: EditFromHereTarget | null;
  open: (conversationName: string, messageId: string) => void;
  close: () => void;
}

/** The message whose Edit from here dialog is open; rows open it, the conversation view mounts the dialog. */
export const useEditFromHereStore = create<EditFromHereState>()((set) => ({
  target: null,
  open: (conversationName, messageId) => set({ target: { conversationName, messageId } }),
  close: () => set({ target: null }),
}));

/** Appends `prompt` to the composer draft (one blank line between), adds `files` as new uploads, and focuses the end. */
export function applyRewindToComposer(conversationName: string, prompt: string, files: readonly File[]): void {
  const target = getComposerRestoreTarget(conversationName);
  const existing = target ? target.getText() : loadDraft(conversationName);
  const text = prompt ? (existing.trim() ? `${existing}\n\n${prompt}` : prompt) : existing;
  if (text !== existing) {
    if (target) target.setText(text);
    else saveDraft(conversationName, text);
  }
  if (files.length > 0) {
    const { rejected } = useComposerStore.getState().enqueueAttachments(conversationName, [...files]);
    for (const file of rejected) toast.error(`Could not restore the attachment ${file.name}`);
  }
  target?.focusEnd();
}
