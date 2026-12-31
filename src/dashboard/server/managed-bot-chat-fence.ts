/**
 * PAN-8188: the conversation behind a chat with a managed bot belongs to that chat. Its people read the chat
 * (`services/managed-bots/chats-binding.ts`), and only the operator can open the conversation itself.
 *
 * The scope `read:conversations` opens every conversation, and a connected bot or an access token can hold it. So
 * the request gate asks here about each request of such a caller: when a part of the address or a value after the `?`
 * names a conversation of this kind, the answer is the one for a conversation that does not exist. `/ws/rpc` takes the
 * name in a message, so its handler asks `isManagedBotSession` too. Teammates never come here, because no
 * conversation route is theirs (`team-member-fence.ts`).
 */
import { getConversationByClaudeSessionId, getConversationById, getConversationByName, getConversationByTmuxSession, isManagedBotConversationName } from '../../lib/overdeck/conversations.js';
import { managedBotChatOfConversation } from '../../lib/overdeck/managed-bot-chat-records.js';
import { managedBotJobOfSession } from '../../lib/overdeck/managed-bot-runner.js';
import { isPersonCredential } from './person-credential.js';
import { routerRawPath } from './route-scopes.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

/** Whether `ref` (a name, a `conv-` session, a row number or the id of its transcript) is the conversation behind a chat, now or before, or came from one. */
export function isManagedBotSession(ref: string): boolean {
  if (isManagedBotConversationName(ref.replace(/^conv-/, ''))) return true;
  const conversation = /^\d+$/.test(ref) ? getConversationById(Number(ref)) : getConversationByName(ref) ?? getConversationByTmuxSession(ref) ?? getConversationByClaudeSessionId(ref);
  return conversation !== null && (isManagedBotConversationName(conversation.name) || managedBotChatOfConversation(conversation.name) !== null || managedBotJobOfSession('conversation', conversation.name) !== null);
}

/** The operator, also from the CLI and from their other computer. */
export function mayOpenManagedBotSessions(credential: DashboardCredential): boolean {
  return isPersonCredential(credential) || credential.kind === 'internal-token' || (credential.kind === 'machine' && credential.actor === 'operator');
}

/**
 * The rows of a list without the conversations behind a chat, for everybody but the operator. An adopted one keeps its
 * own name. The answer for a request without a credential is that of the operator, as it is at the gate.
 */
export function withoutManagedBotSessions<T>(rows: readonly T[], credential: DashboardCredential | null): readonly T[] {
  if (credential === null || mayOpenManagedBotSessions(credential)) return rows;
  return rows.filter((row) => !isManagedBotSession((row as { name: string }).name));
}

const PREFIX = '/api/conversations/';

/** True refuses. `url` is the address as the client sent it. */
export function managedBotChatFence(credential: DashboardCredential, url: string): boolean {
  if (mayOpenManagedBotSessions(credential)) return false;
  const path = routerRawPath(url);
  if (path === null) return true;
  let values: string[];
  try {
    // The router ends the path at `;` too, and a route handler reads the values after the `?` with a URL parser.
    values = [...new URLSearchParams(url.slice(path.length + 1)).values(), ...new URL(url, 'http://overdeck.invalid').searchParams.values()];
  } catch {
    return true;
  }
  const parts = path.split('/').filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  // A number is a conversation only right after the prefix. Elsewhere it is a page size or an issue.
  const own = path.toLowerCase().startsWith(PREFIX) ? parts[2] : undefined;
  const refs = [...parts, ...values].filter((ref) => ref === own || !/^\d+$/.test(ref));
  return refs.some((ref) => !isOwnSession(credential, ref) && isManagedBotSession(ref));
}

/** The session of a bot reports its own turns under its own name. */
function isOwnSession(credential: DashboardCredential, ref: string): boolean {
  return credential.kind === 'token' && credential.agentKind === 'conversation' && ref.replace(/^conv-/, '') === credential.agentId;
}
