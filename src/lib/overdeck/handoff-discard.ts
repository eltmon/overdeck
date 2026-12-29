/**
 * PAN-7121 (FR-6, D9, NFR-1): remove the conversation row a failed handoff
 * created, when nothing was ever started or written for it.
 *
 * Called only from handleConversationSummaryFork for `forkMode: 'handoff'`, on
 * the request that created the row. Restart recovery and other fork modes keep
 * marking rows failed (handleForkPipelineFailure). No file is deleted: the
 * handoff document and the launch folder stay on disk.
 */
import { existsSync, statSync } from 'node:fs';
import { emitActivityEntry } from '../activity-logger.js';
import { getEventStore } from '../../dashboard/server/event-store.js';
import { conversationSessionAlive } from './conversation-liveness.js';
import { stopConversationRuntime } from './conversation-runtime.js';
import { getConversationByName, type LegacyConversation as Conversation } from './conversations.js';
import { resolveForkSourceSessionFile } from './fork-source-session.js';
import { getOverdeckDatabase } from './infra.js';
import { rememberRemovedHandoff } from './removed-handoffs.js';

/** How a handoff failure names the document that stays on disk. */
export function keptDocumentNote(docPath: string | null | undefined): string {
  return docPath ? ` The handoff document was kept: ${docPath}` : '';
}

/** Is anything running for the row, or has it written a transcript? */
async function hasRuntimeOrTranscript(conv: Conversation): Promise<boolean> {
  // An unreachable Herdr reads as alive, so the row is kept.
  if (await conversationSessionAlive(conv.tmuxSession)) return true;
  const transcript = await resolveForkSourceSessionFile(conv);
  return !!transcript && existsSync(transcript) && statSync(transcript).size > 0;
}

/** Delete the row in one transaction, or keep it when anything still points at it. */
function deleteEmptyHandoffRow(name: string, source: Conversation): boolean {
  const db = getOverdeckDatabase();
  return db.transaction(() => {
    const row = db.prepare('SELECT id, held_kickoff FROM conversations WHERE name = ?').get(name) as { id: string; held_kickoff: string | null } | undefined;
    if (!row || row.held_kickoff !== null) return false;
    const linked = db.prepare(`SELECT 1 FROM conversations WHERE parent_conversation_id = ? OR critic_of_conversation_id = ?
      OR original_parent_conversation_id = ? OR cleared_to_conv_id = ? LIMIT 1`).get(row.id, row.id, row.id, row.id);
    const scheduled = db.prepare(`SELECT 1 FROM conversation_scheduled_messages WHERE conversation_id = ?
      UNION ALL SELECT 1 FROM conversation_schedules WHERE conversation_id = ? LIMIT 1`).get(row.id, row.id);
    if (linked || scheduled) return false;
    // recordConversationHandoff already pointed the source here; give it back its earlier link.
    db.prepare('UPDATE conversations SET handoff_target_conv_id = (SELECT p.id FROM conversations p WHERE p.rowid = ?) WHERE handoff_target_conv_id = ?')
      .run(source.handoffTargetConvId, row.id);
    db.prepare('DELETE FROM conversation_files WHERE conversation_id = ?').run(row.id);
    db.prepare('DELETE FROM favorites WHERE type = ? AND item_id = ?').run('conversation', name);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(row.id);
    return true;
  }, 'immediate')();
}

/** Returns true only when it removed the row. Never throws: any error keeps the row. */
export async function discardFailedHandoff(input: { name: string; source: Conversation; error: unknown }): Promise<boolean> {
  try {
    const conv = getConversationByName(input.name);
    if (!conv) return false;
    if (await hasRuntimeOrTranscript(conv)) return false;
    // Ends a process that is still starting and revokes the conversation's MCP token.
    await stopConversationRuntime(conv, conv.name);
    if (await hasRuntimeOrTranscript(conv)) return false;
    if (!deleteEmptyHandoffRow(conv.name, input.source)) return false;

    const reason = input.error instanceof Error ? input.error.message : String(input.error);
    const message = `${reason}${keptDocumentNote(conv.handoffDocPath)}`;
    rememberRemovedHandoff({ id: conv.id, name: conv.name, error: message });
    try {
      getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: conv.name } });
    } catch (emitError) {
      console.warn(`[conversations] list refresh after removing handoff ${conv.name} failed:`, emitError);
    }
    emitActivityEntry({
      source: 'dashboard',
      level: 'error',
      audience: 'feed',
      message: `Handoff from "${input.source.title || input.source.name}" failed: ${message}`,
    });
    return true;
  } catch (error) {
    console.warn(`[conversations] kept failed handoff ${input.name}: removal check failed:`, error);
    return false;
  }
}
