/**
 * PAN-8428: what a screen reader says for a conversation row, such as
 * "Unread. Choose how long exported files are kept, Working". Without it the
 * row is read by all of its text and the names of its buttons, about 50 words.
 * Cost, model and time are left out; the details card (`i`) has them.
 */
import type { Conversation } from './conversation-types';
import type { ThreadRow } from './conversation-thread';
import type { ConversationStatus } from './conversationStatus';
import { LANE_ROLE_WORD } from './laneBadge';

export const roleAndIteration = (conv: Conversation): string | null =>
  conv.laneRole ? `${LANE_ROLE_WORD[conv.laneRole]} ${conv.laneIteration ?? 1}` : null;

/** The mark that the row shows: a lane has none, and an archived row only the one for news below it. */
function unreadWords({ kind, conv, unreadInside }: ThreadRow<Conversation>): string {
  if (kind === 'lane') return '';
  if (conv.unread === true && kind !== 'archived') return 'Unread. ';
  return unreadInside ? 'Unread conversation inside. ' : '';
}

function stateWords(row: ThreadRow<Conversation>, status: ConversationStatus, leaving: 'archive' | 'stop' | null): string {
  if (leaving) return leaving === 'archive' ? 'Archiving…' : 'Stopping…';
  if (row.kind === 'archived') return 'Archived';
  // While it works, the label is the name of a phase, such as "Running command".
  return status.activityWord === 'Working' ? 'Working' : status.label;
}

export function conversationRowName(row: ThreadRow<Conversation>, status: ConversationStatus, leaving: 'archive' | 'stop' | null = null): string {
  const { conv } = row;
  const title = (row.kind === 'lane' ? conv.laneKey : null) ?? (conv.title?.trim() || conv.name);
  // A builder and its critic share a key, so the role tells them apart.
  const role = roleAndIteration(conv);
  return `${unreadWords(row)}${title}${role ? ` ${role}` : ''}, ${stateWords(row, status, leaving)}`;
}
