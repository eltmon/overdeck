/**
 * Conversation list writes with no React or list dependencies, so
 * useConversationMutations can call them without importing ConversationList
 * (which would close an import cycle through ConversationRow).
 * ConversationList re-exports them for its existing importers.
 */
export async function updateConversationTitle(name: string, title: string): Promise<void> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error('Failed to update conversation title');
}
