/**
 * The message that the first screen shows until it has gone out (PAN-8316): the one of the newest
 * live conversation that began in the simple view and has not started.
 *
 * It does not stand in `home-view.ts`, because `kept-start.ts` imports that.
 */
import { attachmentMentionPaths, type WaitingStart, type WaitingStartState } from '@overdeck/contracts';

import { listStartMessages } from './conversation-scheduled-messages.js';
import { getConversationByName } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';
import { canChangeStartAccount, KEPT_MESSAGE_SEPARATOR } from './kept-start.js';
import { accountOfProgram } from './start-account.js';
import { readStartWait } from './start-wait-registry.js';

function newestWaitingName(): string | null {
  return getOverdeckDatabase(undefined, { readOnly: true })
    .prepare(`
      SELECT c.name FROM conversations c
      WHERE c.began_in_simple_view = 1 AND c.awaiting_start IS NOT NULL AND c.status = 'active' AND c.archived_at IS NULL
        AND EXISTS (
          SELECT 1 FROM conversation_scheduled_messages m
          WHERE m.conversation_id = c.id AND m.reset_source = 'start' AND m.status IN ('pending', 'sending')
        )
      ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1
    `)
    .get<{ name: string }>()?.name ?? null;
}

function readWaiting(name: string): WaitingStart | null {
  const conv = getConversationByName(name);
  const wait = conv && readStartWait(conv);
  if (!conv || !wait) return null;
  const text = listStartMessages(name).map((message) => message.text).join(KEPT_MESSAGE_SEPARATOR);
  return {
    name,
    // The text of a message with files holds their paths on this computer.
    text: attachmentMentionPaths(text).length > 0 ? conv.title ?? '' : text,
    wait,
    account: accountOfProgram(conv.harness, conv.model),
    canChangeAccount: canChangeStartAccount(name),
  };
}

export function readWaitingStart(): WaitingStartState {
  const name = newestWaitingName();
  return { waiting: name === null ? null : readWaiting(name) };
}
