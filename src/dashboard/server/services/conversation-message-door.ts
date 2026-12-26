/**
 * The one door for a message a client sends to a conversation (PAN-7164).
 *
 * `POST /api/conversations/:name/message` and the `/ws/rpc` method
 * `pan.deliverConversationMessage` both call `sendConversationMessageAs`, so the
 * two ways cannot differ: the same sender (PAN-6286), who also decides which
 * composer commands run (PAN-6231), the same validation in
 * `handleConversationMessage`, and the same receipt per `clientMessageId`. Two
 * sends with one id, one on each way, share one delivery.
 */
import { lookupConversation } from '../../../lib/overdeck/conversation-diffs.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { handleConversationMessage } from '../../../lib/overdeck/conversation-message.js';
import { generateAiTitle, resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { shouldReportUnresolvedLiveSession, tmuxSessionExists } from '../../../lib/overdeck/conversation-runtime.js';
import { composerCommandAuthorizer } from '../composer-command-authorization.js';
import { jsonResponse } from '../http-helpers.js';
import { messageCallerFromCredential } from '../message-caller.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { resurfaceIdleSettleAfterMessage } from './conversation-idle-resurface.js';
import { withConversationMessageReceipt } from './conversation-message-receipts.js';

export const conversationReadDependencies = {
  resolveSessionFile,
  tmuxSessionExists,
  listSessionNames: async () => {
    const live = await listLiveConversationSessions();
    return live === null ? null : [...live];
  },
  shouldReportUnresolvedLiveSession,
};

/** A route's `:name` is the conversation's name or its numeric id. */
export function conversationNameFromKey(key: string): string {
  return lookupConversation(key)?.name ?? key;
}

/** Sends `body` to the conversation `key` names, as the sender `credential` speaks for. Never rejects. */
export async function sendConversationMessageAs(
  credential: DashboardCredential | null,
  key: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const from = messageCallerFromCredential(credential);
    if (!from.ok) return jsonResponse(from.body, { status: from.status });
    const name = conversationNameFromKey(key);
    return await withConversationMessageReceipt(name, body, async (deliveryGate) => {
      const response = await handleConversationMessage(name, body, {
        resolveSessionFile,
        generateAiTitle: (title: string, message: string) => generateAiTitle(title, message, conversationReadDependencies),
        deliveryGate,
        // PAN-6231: composer commands run only for the sender this credential permits.
        authorizeComposerCommand: composerCommandAuthorizer(credential),
        sender: from.caller.sender,
      });
      resurfaceIdleSettleAfterMessage(name, response.status); // PAN-5611 FR-1
      return response;
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    // Include the stack so failures are diagnosable after the fact (PAN-1552).
    console.error('[conversations] send message failed:', error instanceof Error ? (error.stack ?? msg) : msg);
    if (error instanceof Error && error.name === 'MessageDeliveryFailed') {
      return jsonResponse({
        error: 'Delivery could not be confirmed. Check the conversation before sending again.',
        deliveryUnknown: true,
        details: msg,
      }, { status: 504 });
    }
    return jsonResponse({ error: 'Delivery could not be confirmed', deliveryUnknown: true }, { status: 500 });
  }
}
