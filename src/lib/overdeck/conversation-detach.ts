/** Move a successor in the list while retaining immutable operational ancestry. */
import { getOverdeckDatabase } from './infra.js';
import { resolveConversationKey } from './conversation-reads.js';
import { conversationWriteRefusalBody } from './conversation-release.js';
import { invalidateConversationListEnrichmentCache } from './conversation-list.js';

interface RelationshipRow {
  id: string;
  name: string;
  title: string | null;
  parent_conversation_id: string | null;
  original_parent_conversation_id: string | null;
  lane_key: string | null;
  origin: string;
  vault_owner_label: string | null;
  released_to: string | null;
}
interface DetachResult {
  status: number;
  body: { success: true; changedNames: string[]; count: number } | { error: string };
}

export function detachConversation(key: string, body: Record<string, unknown>): DetachResult {
  if (body.operation !== 'detach' || Object.keys(body).some((key) => key !== 'operation')) {
    return { status: 400, body: { error: 'Expected only operation: detach' } };
  }
  const db = getOverdeckDatabase();
  const result = db.transaction((): DetachResult => {
    const conversation = resolveConversationKey(key);
    if (!conversation) return { status: 404, body: { error: 'Conversation not found' } };
    const refusal = conversationWriteRefusalBody(conversation);
    if (refusal) return { status: 409, body: refusal };
    const target = db.prepare('SELECT * FROM conversations WHERE rowid = ?').get<RelationshipRow>(conversation.id)!;
    if (target.lane_key !== null) return { status: 409, body: { error: 'Lane conversations cannot be moved to the main list' } };
    if (target.parent_conversation_id === null) return { status: 200, body: { success: true, changedNames: [], count: 0 } };
    const read = db.prepare('SELECT * FROM conversations WHERE id = ?');
    const visited = new Set<string>([target.id]);
    let parentId: string | null = target.parent_conversation_id;
    let label: string | null = null;
    while (parentId !== null) {
      const parent: RelationshipRow | undefined = read.get<RelationshipRow>(parentId);
      if (!parent || visited.has(parentId)) return { status: 409, body: { error: 'Conversation ancestry unavailable: source missing or cyclic' } };
      label ??= parent.title || parent.name;
      visited.add(parentId);
      parentId = parent.parent_conversation_id ?? parent.original_parent_conversation_id;
    }
    db.prepare(`UPDATE conversations SET
      original_parent_conversation_id = COALESCE(original_parent_conversation_id, parent_conversation_id),
      original_parent_label = CASE WHEN original_parent_conversation_id IS NULL THEN ? ELSE original_parent_label END,
      parent_conversation_id = NULL
      WHERE id = ? AND parent_conversation_id IS NOT NULL AND lane_key IS NULL`).run(label, target.id);
    return { status: 200, body: { success: true, changedNames: [target.name], count: 1 } };
  })();
  if (result.status === 200) invalidateConversationListEnrichmentCache();
  return result;
}
