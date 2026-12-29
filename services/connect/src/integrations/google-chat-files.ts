/**
 * Tickets for the files of a Google Chat message (PAN-7891 D-4). Web APIs only.
 *
 * The app's token reads the files of every customer's spaces, so a machine must not be able to name
 * one. The connection encrypts Google's name for a file, bound to itself and to the space, and the
 * machine sends the ticket back when it wants the file. Nothing is stored, and a ticket does not
 * expire: whoever holds it was given the message.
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

const placeText = (place: TicketPlace): string => `google-chat-file:${place.workspaceId}:${place.space}`;
const keysOf = (env: Env) => parseTokenKeys(env.INTEGRATION_TOKEN_KEYS ?? '');

/**
 * The event body with a ticket in the place of each of Google's names. Without a key the names are
 * left out, and the machine then says that these files could not be loaded.
 */
export async function sealFiles(env: Env, deps: Deps, body: string, workspaceId: string): Promise<string> {
  const event: unknown = JSON.parse(body);
  const inbound = readGoogleChatEvent(event);
  if (inbound === null || inbound.files === 0) return body;
  const keys = keysOf(env);
  const sealed = await Promise.all(inbound.fileRefs.map(async (file): Promise<ChatFileRef> => {
    if (file.ref === null || keys === null) return { ...file, ref: null };
    const ticket = await encryptToken(keys, file.ref, placeText({ workspaceId, space: inbound.space }), deps.randomBytes);
    return { ...file, ref: ticket.length <= CHAT_FILE_LIMITS.refChars ? ticket : null };
  }));
  return googleChatForwardBody(event, sealed) ?? body;
}

/** Google's name for the file; null for a changed ticket and for one of another connection or space. */
export async function openTicket(env: Env, ticket: string, place: TicketPlace): Promise<string | null> {
  const keys = keysOf(env);
  if (keys === null) return null;
  try {
    return (await decryptToken(keys, ticket, placeText(place))).plaintext;
  } catch {
    return null;
  }
}
