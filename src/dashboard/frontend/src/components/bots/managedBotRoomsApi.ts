/** PAN-8198: the Bots page's client for rooms, for the people of a bot, and for which bots may ask each other. */
import type {
  ManagedBotChatFile,
  ManagedBotHandoffKind,
  ManagedBotInvite,
  ManagedBotInvitedRole,
  ManagedBotMember,
  ManagedBotMembers,
  ManagedBotPeer,
  ManagedBotPrincipal,
  ManagedBotRoomCandidates,
  ManagedBotRoomMember,
  ManagedBotRoomMemberInput,
  ManagedBotRoomPost,
  ManagedBotRoomSummary,
  ManagedBotRoomView,
  SharedManagedBot,
} from '@overdeck/contracts';

import { fileContent, post, postOnce, read } from './managedBotChatsApi';
import { type ManagedBotAnswer } from './managedBotsApi';

export const MANAGED_BOT_ROOMS_QUERY_KEY = ['managed-bot-rooms'] as const;
export const roomKey = (roomId: string) => [...MANAGED_BOT_ROOMS_QUERY_KEY, roomId] as const;
export const ROOM_CANDIDATES_QUERY_KEY = ['managed-bot-room-candidates'] as const;
export const peopleKey = (botId: string) => ['managed-bot-people', botId] as const;

/** A room is on the computer that made it. `host` is null for this one. */
export interface RoomAddress { readonly id: string; readonly host: string | null }
const at = ({ id }: RoomAddress, part = ''): string => `/api/managed-bots/rooms/${encodeURIComponent(id)}${part}`;
const from = ({ host }: RoomAddress): { host?: string } => (host === null ? {} : { host });

export interface RoomList { rooms: ManagedBotRoomSummary[]; unreachable: string[]; mayCreate: boolean }
export const loadRooms = (): Promise<RoomList> => read('/api/managed-bots/rooms');
export const loadSharedBots = async (): Promise<SharedManagedBot[]> => (await read<{ bots: SharedManagedBot[] }>('/api/managed-bots/shared')).bots;
export const loadRoomCandidates = (): Promise<ManagedBotRoomCandidates> => read('/api/managed-bots/rooms/candidates');

export async function loadRoom(room: RoomAddress, before: number | null): Promise<ManagedBotRoomView> {
  const query = new URLSearchParams({ ...from(room), ...(before === null ? {} : { before: String(before) }) }).toString();
  return (await read<{ room: ManagedBotRoomView }>(`${at(room)}${query === '' ? '' : `?${query}`}`)).room;
}

export const roomFileUrl = (room: RoomAddress, fileId: string): string => `/api/managed-bots/rooms/files/${encodeURIComponent(fileId)}${room.host === null ? '' : `?host=${encodeURIComponent(room.host)}`}`;

export const createRoom = (room: { name: string; project: string | null; members: ManagedBotRoomMemberInput[] }) => postOnce<ManagedBotRoomView>('/api/managed-bots/rooms', 'room', room);

export type RoomChange =
  | { action: 'add'; member: ManagedBotRoomMemberInput }
  | { action: 'remove'; member: string }
  | { action: 'role'; member: string; role: ManagedBotInvitedRole }
  | { action: 'close' };
export const changeRoom = (roomId: string, revision: number, change: RoomChange) => postOnce<ManagedBotRoomView>(`/api/managed-bots/rooms/${roomId}/change`, 'room', { ...change, revision });

export interface NewRoomPost { text: string; parent: string | null; direct: boolean; kind: ManagedBotHandoffKind; files: string[]; at: string | null }
/** The names that fit more than one member, when the server refuses a post for that. */
export type AmbiguousNames = readonly { name: string; members: readonly Pick<ManagedBotRoomMember, 'id' | 'name' | 'address' | 'computer'>[] }[];
export const postToRoom = (room: RoomAddress, content: NewRoomPost) => postOnce<ManagedBotRoomPost>(at(room, '/posts'), 'post', { ...content, ...from(room) });

export async function addRoomFile(room: RoomAddress, file: File): Promise<ManagedBotAnswer<ManagedBotChatFile>> {
  const content = await fileContent(file);
  return content.ok ? post(at(room, '/files'), 'file', { ...content.value, ...from(room) }) : content;
}

/** Every kind of work is stopped on its own, so that nobody ends what runs while they only meant what waits. */
export const stopRoomWork = (room: RoomAddress, what: 'waiting' | 'running' | 'scheduled', postId: string | null) =>
  post<ManagedBotRoomView>(at(room, '/stop'), 'room', { what, ...(postId === null ? {} : { post: postId }), ...from(room) });

export const deleteRoomPost = (room: RoomAddress, postId: string) => post<ManagedBotRoomView>(at(room, '/delete'), 'room', { what: 'post', post: postId, ...from(room) });

/** Answers the names of the linked computers that were asked to delete their copies. Only for a room of this computer. */
export const deleteRoom = (roomId: string) => post<string[]>(at({ id: roomId, host: null }, '/delete'), 'asked', { what: 'room' });

export const loadPeople = (botId: string): Promise<ManagedBotMembers> => read(`/api/managed-bots/${botId}/members`);

/** Answers the code of the invitation, which the server tells once. */
export function invitePerson(botId: string, invite: { principal: ManagedBotPrincipal; role: ManagedBotInvitedRole; projects: string[] | null; expiresInHours: number }): Promise<ManagedBotAnswer<string>> {
  return postOnce<string>(`/api/managed-bots/${botId}/invites`, 'code', invite);
}
export const withdrawInvite = (invite: ManagedBotInvite) => post<boolean>(`/api/managed-bots/invites/${invite.id}/withdraw`, 'ok', {});
export const acceptInvite = (code: string) => post<SharedManagedBot>('/api/managed-bots/invites/accept', 'bot', { code });
export const changePerson = (person: ManagedBotMember, change: { action: 'pause' | 'resume' | 'revoke' } | { action: 'role'; role: ManagedBotInvitedRole }) =>
  postOnce<ManagedBotMember>(`/api/managed-bots/members/${person.id}/change`, 'member', { ...change, revision: person.revision });

export const loadPeers = async (botId: string): Promise<ManagedBotPeer[]> => (await read<{ peers: ManagedBotPeer[] }>(`/api/managed-bots/${botId}/peers`)).peers;
export const savePeer = (botId: string, peer: ManagedBotPeer) => postOnce<ManagedBotPeer>(`/api/managed-bots/${botId}/peers`, 'peer', peer);
