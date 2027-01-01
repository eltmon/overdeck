/**
 * PAN-8198: what ends with a link between two computers. See docs/managed-bots/rooms.md.
 *
 * It imports only records and the open streams, so that the machine routes can call it without the services of the bots.
 */
import type { ManagedBotPrincipal } from '@overdeck/contracts';

import { endManagedBotDeletionsAt } from '../../../../lib/overdeck/managed-bot-delete-records.js';
import { endManagedBotMembersOf } from '../../../../lib/overdeck/managed-bot-member-records.js';
import { endManagedBotRoomMembersOf } from '../../../../lib/overdeck/managed-bot-room-records.js';
import { closeDeviceConnections } from '../../device-connections.js';

/** The streams of one person at one bot. */
export const managedBotMemberStreams = (botId: string, { kind, id }: Pick<ManagedBotPrincipal, 'kind' | 'id'>): string => `managed-bot-member:${botId}/${kind}/${id}`;

/** A linked computer is not linked any more. Its operator is out of every bot and room here, its bots are out of the rooms, nobody asks it to delete a copy any more, and linking it again brings nothing back. */
export function endManagedBotSharingWith(environmentId: string, nowMs: number = Date.now()): string[] {
  const principal = { kind: 'machine', id: environmentId } as const;
  const bots = endManagedBotMembersOf(principal, nowMs);
  endManagedBotRoomMembersOf(environmentId, nowMs);
  endManagedBotDeletionsAt(environmentId);
  for (const botId of bots) closeDeviceConnections(managedBotMemberStreams(botId, principal));
  return bots;
}
