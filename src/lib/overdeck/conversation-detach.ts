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
  origin: 'local' | 'vault';
  vault_owner_label: string | null;
  released_to: string | null;
}
interface DetachResult {
  status: number;
  body: { success: true; changedNames: string[]; count: number } | { error: string };
}

export function detachConversation(key: string, body: Record<string, unknown>): DetachResult {
  if ((body.operation !== 'detach' && body.operation !== 'detach-successors') || Object.keys(body).some((key) => key !== 'operation')) {
    return { status: 400, body: { error: 'Expected only operation: detach or detach-successors' } };
  }
  const db = getOverdeckDatabase();
  const result = db.transaction((): DetachResult => {
    const conversation = resolveConversationKey(key);
    if (!conversation) return { status: 404, body: { error: 'Conversation not found' } };
    const refusal = conversationWriteRefusalBody(conversation);
    if (refusal) return { status: 409, body: refusal };
    const target = db.prepare('SELECT * FROM conversations WHERE rowid = ?').get<RelationshipRow>(conversation.id)!;
    if (body.operation === 'detach' && target.lane_key !== null) return { status: 409, body: { error: 'Lane conversations cannot be moved to the main list' } };
    const candidates = body.operation === 'detach-successors'
      ? db.prepare('SELECT * FROM conversations WHERE parent_conversation_id = ? AND lane_key IS NULL ORDER BY rowid').all<RelationshipRow>(target.id)
      : target.parent_conversation_id === null ? [] : [target];
    const read = db.prepare('SELECT * FROM conversations WHERE id = ?');
    const labels = new Map<string, string>();
    for (const candidate of candidates) {
      const refusal = conversationWriteRefusalBody({ name: candidate.name, origin: candidate.origin,
        vaultOwnerLabel: candidate.vault_owner_label, releasedTo: candidate.released_to });
      if (refusal) return { status: 409, body: refusal };
      const visited = new Set<string>([candidate.id]);
      let parentId: string | null = candidate.parent_conversation_id;
      while (parentId !== null) {
        const parent: RelationshipRow | undefined = read.get<RelationshipRow>(parentId);
        if (!parent || visited.has(parentId)) return { status: 409, body: { error: 'Conversation ancestry unavailable: source missing or cyclic' } };
        if (!labels.has(candidate.id)) labels.set(candidate.id, parent.title || parent.name);
        visited.add(parentId);
        parentId = parent.parent_conversation_id ?? parent.original_parent_conversation_id;
      }
    }
    const update = db.prepare(`UPDATE conversations SET
      original_parent_conversation_id = COALESCE(original_parent_conversation_id, parent_conversation_id),
      original_parent_label = CASE WHEN original_parent_conversation_id IS NULL THEN ? ELSE original_parent_label END,
      parent_conversation_id = NULL
      WHERE id = ? AND parent_conversation_id IS NOT NULL AND lane_key IS NULL`);
    for (const candidate of candidates) update.run(labels.get(candidate.id)!, candidate.id);
    return { status: 200, body: { success: true, changedNames: candidates.map(c => c.name), count: candidates.length } };
  })();
  if (result.status === 200) invalidateConversationListEnrichmentCache();
  return result;
}
