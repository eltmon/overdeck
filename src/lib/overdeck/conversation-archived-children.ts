/**
 * PAN-7110 WI-4: the archived direct children of one conversation, for the
 * list's archived line (D-7). The list read leaves archived rows out and
 * carries only their count (`archivedChildCount`); this read runs when the
 * viewer opens the line. One indexed query (`conversations_parent_idx`), with
 * the list's own name and origin filter, oldest first.
 */
import { getConversationLedgerCostsSnapshot } from '../../dashboard/server/services/dashboard-poll-snapshots.js';
import { getCachedFavoritedIds, unenrichedListRow } from './conversation-list.js';
import { LEGACY_CONVERSATION_SELECT, type LegacyConversationRow } from './conversation-select.js';
import { rowToLegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

/** The archived children of `parentName` in the list row shape, or null when no such conversation exists. */
export async function listArchivedChildren(parentName: string): Promise<Record<string, unknown>[] | null> {
  const db = getOverdeckDatabase();
  const parent = db.prepare('SELECT id FROM conversations WHERE name = ?').get(parentName) as { id: string } | undefined;
  if (!parent) return null;
  const rows = db.prepare(`${LEGACY_CONVERSATION_SELECT}
    WHERE c.parent_conversation_id = ?
      AND c.archived_at IS NOT NULL
      AND c.origin <> 'vault'
      AND c.name NOT LIKE 'agent-%'
      AND c.name NOT LIKE 'planning-%'
      AND c.name NOT LIKE 'specialist-%'
    ORDER BY c.created_at ASC, c.rowid ASC`).all(parent.id) as LegacyConversationRow[];
  if (rows.length === 0) return [];
  const ledgerCosts = new Map(await getConversationLedgerCostsSnapshot());
  const favorites = getCachedFavoritedIds();
  return rows.map(rowToLegacyConversation).map((conv) => {
    const ledger = ledgerCosts.get(String(conv.id));
    return {
      ...unenrichedListRow(conv, favorites.has(conv.name)),
      lastActivityAt: conv.endedAt ?? conv.archivedAt,
      totalCost: ledger ? ledger.cost : conv.totalCost,
      totalTokens: ledger ? ledger.tokens : conv.totalTokens,
    };
  });
}
