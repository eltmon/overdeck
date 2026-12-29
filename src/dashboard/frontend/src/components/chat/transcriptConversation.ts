/**
 * The conversation whose transcript a component is drawn in. An import leaf: the links inside the
 * settings texts of many dialogs use it (PAN-7826).
 */
import { createContext, useContext } from 'react';

/** PAN-6445: the name alone, so a pull-request link change does not re-render every ChatMarkdown. */
export const ConversationNameContext = createContext<string | null>(null);

/** PAN-5339 D4: the viewed conversation's name, or null outside a transcript. */
export function useTranscriptConversation(): { conversationName: string } | null {
  const conversationName = useContext(ConversationNameContext);
  return conversationName === null ? null : { conversationName };
}
