/**
 * Tickets for the files of a Google Chat message (PAN-7891 D-4). Web APIs only.
 *
 * The app's token reads the files of every customer's spaces, so a machine must not be able to name
 * one. The connection encrypts Google's name for a file, bound to itself and to the space, and the
 * machine sends the ticket back when it wants the file. Nothing is stored, and a ticket does not
 * expire: whoever holds it was given the message.
 *
 * A file that a machine uploads (PAN-8329) works the same way: the id and the key of the shared file travel as a
 * ticket, first for the next piece and then for the post, so the machine never has the link in the clear. The purpose
 * is bound too, so that a ticket for one step never opens as another.
 *
 * Nothing here logs, and no failure carries a name or a ticket.
 */
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import type { ChatFileRef } from '../../../../packages/contracts/src/chat-files.ts';
import { googleChatForwardBody, readGoogleChatEvent } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps, Env } from '../env.ts';
import { decryptToken, encryptToken, parseTokenKeys } from './token-crypto.ts';

/** The one connection and space a ticket is good for. */
interface TicketPlace {
  readonly workspaceId: string;
  readonly space: string;
}

/** What a ticket holds: the name of a message's file, a file that is still being uploaded, or a finished one. */
type TicketPurpose = 'google-chat-file' | 'google-chat-upload' | 'google-chat-attachment';

const placeText = (purpose: TicketPurpose, place: TicketPlace): string => `${purpose}:${place.workspaceId}:${place.space}`;
const keysOf = (env: Env) => parseTokenKeys(env.INTEGRATION_TOKEN_KEYS ?? '');

/**
 * The event body with a ticket in the place of each of Google's names. Without a key the names are
 * left out, and the machine then says that these files could not be loaded.
 */
export async function sealFiles(env: Env, deps: Deps, body: string, workspaceId: string): Promise<string> {
  const event: unknown = JSON.parse(body);
  const inbound = readGoogleChatEvent(event);
  if (inbound === null || inbound.files === 0) return body;
  const place = { workspaceId, space: inbound.space };
  const sealed = await Promise.all(inbound.fileRefs.map(async (file): Promise<ChatFileRef> => (
    { ...file, ref: file.ref === null ? null : await sealTicket(env, deps, 'google-chat-file', file.ref, place) }
  )));
  return googleChatForwardBody(event, sealed) ?? body;
}

/** The ticket for `secret`; null without a key, and when it would be longer than a machine may send back. */
export async function sealTicket(env: Env, deps: Deps, purpose: TicketPurpose, secret: string, place: TicketPlace): Promise<string | null> {
  const keys = keysOf(env);
  if (keys === null) return null;
  const ticket = await encryptToken(keys, secret, placeText(purpose, place), deps.randomBytes);
  return ticket.length <= CHAT_FILE_LIMITS.refChars ? ticket : null;
}

/** What the ticket holds; null for a changed ticket and for one of another purpose, connection or space. */
export async function openTicket(env: Env, purpose: TicketPurpose, ticket: string, place: TicketPlace): Promise<string | null> {
  const keys = keysOf(env);
  if (keys === null) return null;
  try {
    return (await decryptToken(keys, ticket, placeText(purpose, place))).plaintext;
  } catch {
    return null;
  }
}
