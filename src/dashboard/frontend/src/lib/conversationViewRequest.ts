/**
 * PAN-6195 — a one-shot request to show one conversation in Conversation mode.
 * A permission toast's Answer or a Needs-you click for a prompt the card can
 * show records the conversation here; a ConversationPanel left in Terminal
 * mode for that conversation switches back so the card is visible. Expires
 * after CONVERSATION_VIEW_REQUEST_TTL_MS.
 */
import { create } from 'zustand';

export const CONVERSATION_VIEW_REQUEST_TTL_MS = 10_000;

interface ConversationViewRequestState {
  name: string | null;
  at: number;
  request: (name: string) => void;
  /** True (and clears the request) when a fresh request names `name`. */
  consume: (name: string) => boolean;
}

export const useConversationViewRequest = create<ConversationViewRequestState>((set, get) => ({
  name: null,
  at: 0,
  request: (name) => set({ name, at: Date.now() }),
  consume: (name) => {
    const { name: wanted, at } = get();
    if (wanted !== name) return false;
    set({ name: null });
    return Date.now() - at <= CONVERSATION_VIEW_REQUEST_TTL_MS;
  },
}));
