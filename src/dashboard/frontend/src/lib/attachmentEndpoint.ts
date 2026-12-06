/**
 * PAN-6034 (WI-6): where an attachment slice uploads. The composer store keys
 * attachments by slice key: a conversation name, or Home's draft key
 * `home-draft:<draftId>`. Conversation names match `[a-zA-Z0-9_-]`, so they
 * never contain `:`.
 */
export const HOME_DRAFT_KEY_PREFIX = 'home-draft:';

/** `/api/conversation-drafts/<id>` for a Home draft key, else `/api/conversations/<name>`. */
export function attachmentEndpoint(key: string): string {
  if (key.startsWith(HOME_DRAFT_KEY_PREFIX)) {
    return `/api/conversation-drafts/${encodeURIComponent(key.slice(HOME_DRAFT_KEY_PREFIX.length))}`;
  }
  return `/api/conversations/${encodeURIComponent(key)}`;
}
