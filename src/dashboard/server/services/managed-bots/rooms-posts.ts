/**
 * PAN-8198 WI-3: rooms, in which people and bots of several linked computers talk in threads. See docs/managed-bots/rooms.md.
 *
 * The operator makes a room and says who is in it, in person. The computer of the room keeps it and decides everything here. A
 * person of a linked computer reads and writes through their own computer (`host`), and a bot of one is asked through
 * `rooms-handoff.ts`.
 *
 * - Only a bot that a post names works. `managedBotRoomMentions` says whom a text names; a name that two members have is refused
 *   before anything is kept. An answer of a bot names nobody, whatever is in it.
 * - Being in a room gives no right at a bot. Its computer asks for the grant of the person, or of this computer, for every post.
 * - A bot gets the post and, in a thread, the posts before it that it could read. A direct post is for its author and the people
 *   and bots it names, and so are its answers. Not even the operator sees one of others here.
 * - What was due for later is checked when its time comes: who wrote it and whom it is for must still be in.
 * - A stop is asked for what waits and for what runs separately. Each run shows the stop until its computer has confirmed it.
 * - The operator in person deletes a post they can read, and everybody else in the room their own (`rooms-delete.ts`). No agent does.
 *
 * Nobody here reads which step of a bot waits for a yes, or how it was decided: for everybody but the operator, `code` is one of `OPEN_CODES`.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  MANAGED_BOT_HANDOFF_MAX_FILES,
  MANAGED_BOT_INVITED_ROLES,
  MANAGED_BOT_ROOM_ASKED_MAX,
  MANAGED_BOT_ROOM_MEMBERS_MAX,
  MANAGED_BOT_ROOM_NAME_MAX,
  MANAGED_BOT_ROOM_TEXT_MAX,
  type ManagedBotHandoffKind,
  type ManagedBotHandoffStatus,
  type ManagedBotInvitedRole,
  type ManagedBotPrincipal,
  type ManagedBotRole,
  type ManagedBotRoomCandidates,
  managedBotRoomHandle,
  type ManagedBotRoomMember,
  managedBotRoomMentions,
  type ManagedBotRoomOpenRun,
  type ManagedBotRoomPost,
  type ManagedBotRoomRun,
  type ManagedBotRoomSummary,
  type ManagedBotRoomView,
  managedBotQualifiedId,
  type SharedManagedBot,
} from '@overdeck/contracts';

import { listLinks } from '../../../../lib/anywhere/link-store.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { displayRootOf } from '../../../../lib/overdeck/conversation-groups.js';
import { getManagedBotChatFile } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { deleteManagedBotRequest, listOpenManagedBotRoomDeletions } from '../../../../lib/overdeck/managed-bot-delete-records.js';
import { listManagedBotHandoffs, listOpenManagedBotRoomHandoffs, MANAGED_BOT_HANDOFF_OVER, type ManagedBotHandoffRecord } from '../../../../lib/overdeck/managed-bot-handoff-records.js';
import { listManagedBotMembers } from '../../../../lib/overdeck/managed-bot-member-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf, type ManagedBotOperation } from '../../../../lib/overdeck/managed-bot-records.js';
import {
  changeManagedBotRoom,
  getManagedBotRoom,
  getManagedBotRoomPost,
  getManagedBotRoomRun,
  insertManagedBotRoom,
  insertManagedBotRoomPost,
  listDueManagedBotRoomPosts,
  listManagedBotRoomMembers,
  listManagedBotRoomPosts,
  listManagedBotRoomRuns,
  listManagedBotRooms,
  listWaitingManagedBotRoomRuns,
  type ManagedBotRoomChange,
  type ManagedBotRoomMemberRecord,
  type ManagedBotRoomOutcome,
  type ManagedBotRoomPostRecord,
  type ManagedBotRoomRecord,
  type ManagedBotRoomRunRecord,
  moveManagedBotRoomPost,
  type NewManagedBotRoomMember,
  settleManagedBotRoomRun,
  stopManagedBotRoomRun,
} from '../../../../lib/overdeck/managed-bot-room-records.js';
import { findSecretMatches } from '../../../../lib/secret-redaction.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { defaultManagedBotHostRequest, type ManagedBotHostRequest } from './chats-away.js';
import { chatAnswer, isSamePrincipal, MANAGED_BOT_OPERATOR_LABEL } from './chats-binding.js';
import { forgetManagedBotChatFile, keepManagedBotChatFile, readManagedBotChatFile } from './chats-files.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { deletingManagedBotRooms, type ManagedBotDeletions, pauseForLateHooks } from './rooms-delete.js';
import type { ManagedBotHandoffs } from './rooms-handoff.js';

export interface ManagedBotRoomDeps {
  now: () => number;
  self: () => Promise<{ readonly id: string; readonly label: string }>;
  links: () => Promise<ReadonlyArray<{ environmentId: string; label: string; revokedAt: string | null }>>;
  toHost: ManagedBotHostRequest;
  /** Waits, in a deletion, until nothing of a stopped agent is on its way any more (`rooms-delete.ts`). */
  pause: () => Promise<void>;
  /** The bots that linked computers share with the operator of this one (`rooms-membership.ts`). */
  sharedBots: (credential: DashboardCredential | null) => Promise<readonly SharedManagedBot[]>;
}

export interface ManagedBotRooms {
  /** The rooms the caller is in, for the operator also those of linked computers. */
  list(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  candidates(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  create(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  change(credential: DashboardCredential | null, roomId: string, body: unknown): Promise<ManagedBotAnswer>;
  read(credential: DashboardCredential | null, roomId: string, query: URLSearchParams): Promise<ManagedBotAnswer>;
  post(credential: DashboardCredential | null, roomId: string, body: unknown): Promise<ManagedBotAnswer>;
  addFile(credential: DashboardCredential | null, roomId: string, body: unknown): Promise<ManagedBotAnswer>;
  file(credential: DashboardCredential | null, fileId: string, query: URLSearchParams): Promise<{ name: string; type: string; bytes: Buffer } | null>;
  stopWork(credential: DashboardCredential | null, roomId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Deletes one post with the answers to it, or a closed room with everything in it. The copies at bots follow. */
  remove(credential: DashboardCredential | null, roomId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The door for linked computers: a request they sent is deleted here, with its chat and its session. */
  deleteRequest: ManagedBotDeletions['deleteRequest'];
  /** Looks once at everything that is due or waits. */
  pass(): Promise<void>;
  start(): void;
  stop(): void;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const REF = /^([A-Za-z0-9._-]{1,100})\/(mb_[0-9a-f]{32})$/;
const TICK_MS = 2_000;
const SHOWN = 100;
/** Of the posts before it in the thread, what a bot gets. */
const THREAD_CHARS = 8_000;
/** The computer was off: a post this late is not sent any more. */
const LATE_MS = 24 * 3_600_000;
const AHEAD_MS = 366 * 24 * 3_600_000;
/** Codes that say how the way to a bot stands, and nothing of what it does or needs there. */
const OPEN_CODES: ReadonlySet<string> = new Set([
  'host-offline', 'host-not-linked', 'host-too-old', 'no-answer-yet', 'stop-not-confirmed', 'not-connected', 'files-not-approved', 'project-not-allowed', 'holds-a-secret', 'too-long', 'unknown-file',
  'not-allowed', 'no-grant', 'bot-unavailable', 'not-in-room', 'access-ended', 'room-closed', 'stopped', 'not-delivered', 'lost-there', 'missed', 'no-answer',
]);

const UNKNOWN_ROOM = chatAnswer(404, 'unknown-room', 'There is no such room, or you are not in it.');
const CLOSED = chatAnswer(409, 'room-closed', 'This room is closed. You can still read it.');
const HOST_AWAY = chatAnswer(503, 'host-offline', 'The computer of this room cannot be reached now. Try again when it is back.');
const BAD_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');

const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;
const iso = (ms: number): string => new Date(ms).toISOString();

function operationOf(operationId: unknown, request: unknown): ManagedBotOperation | null {
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return null;
  return { id: operationId, fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex') };
}

interface Access {
  readonly credential: DashboardCredential | null;
  readonly caller: ManagedBotCaller;
  readonly room: ManagedBotRoomRecord;
  readonly me: ManagedBotRoomMemberRecord;
  readonly role: ManagedBotRole;
  readonly members: readonly ManagedBotRoomMemberRecord[];
}

const isIn = ({ removedAtMs }: ManagedBotRoomMemberRecord): boolean => removedAtMs === null;
const roleOf = (member: ManagedBotRoomMemberRecord): ManagedBotRole => member.role ?? 'owner';
const mayWrite = (member: ManagedBotRoomMemberRecord | undefined): boolean => member !== undefined && isIn(member) && roleOf(member) !== 'viewer';
/** Whether the post is for the eyes of this member. */
const mayRead = (me: ManagedBotRoomMemberRecord, post: ManagedBotRoomPostRecord): boolean => {
  const isAuthor = me.principal !== null && isSamePrincipal(me.principal, post.author);
  return post.seq > me.afterSeq && (isAuthor || !post.isDirect || post.to.includes(me.id));
};

/** What was never posted is only its author's, and nobody's when it was deleted. */
const sees = (me: ManagedBotRoomMemberRecord, post: ManagedBotRoomPostRecord): boolean =>
  mayRead(me, post) && (post.state === 'posted' || (post.state === 'deleted' ? post.code !== 'not-posted' : isSamePrincipal(post.author, me.principal!)));

/** Somebody at a screen, or the operator of a linked computer. Nobody can tell a person from a program behind the other ones. */
const mayDeleteSomething = (credential: DashboardCredential | null): boolean =>
  isPersonCredential(credential) || credential?.kind === 'member' || (credential?.kind === 'machine' && credential.actor === 'operator');

/** How a run stands: as its request does, and before there is one as its own code says. */
function standing(run: ManagedBotRoomRunRecord, handoff: ManagedBotHandoffRecord | undefined): { readonly status: ManagedBotHandoffStatus; readonly code: string | null; readonly cancel: 'asked' | 'confirmed' | null } {
  if (handoff) return { status: handoff.status, code: handoff.code, cancel: handoff.cancel ?? (run.isStopped && !MANAGED_BOT_HANDOFF_OVER.has(handoff.status) ? 'asked' : null) };
  if (run.code === 'stopped') return { status: 'cancelled', code: null, cancel: 'confirmed' };
  return { status: run.code === null ? 'sending' : 'refused', code: run.code, cancel: run.isStopped ? 'asked' : null };
}

export function postsManagedBotRooms(admission: Pick<ManagedBotAdmission, 'identify'>, handoffs: Pick<ManagedBotHandoffs, 'askFromRoom' | 'cancelFromRoom' | 'inTurn' | 'endChat' | 'deletionFrom'>, deps: ManagedBotRoomDeps): ManagedBotRooms {
  const callerOf = (credential: DashboardCredential | null) => admission.identify({ via: 'credential', credential });
  const mayAdminister = async (credential: DashboardCredential | null): Promise<boolean> => isPersonCredential(credential) && (await callerOf(credential))?.own?.includes('administer') === true;
  const deletions = deletingManagedBotRooms(handoffs, deps);
  const liveLinks = async () => (await deps.links()).filter((link) => link.revokedAt === null);

  function accessAt(credential: DashboardCredential | null, caller: ManagedBotCaller | null, roomId: string): Access | null {
    // The session of a bot is nobody here, whoever it works for.
    const room = caller === null || caller.parentJobId !== null ? null : getManagedBotRoom(roomId);
    if (caller === null || room === null) return null;
    const members = listManagedBotRoomMembers(roomId);
    const me = members.find((member) => isIn(member) && member.principal !== null && (caller.own === null ? isSamePrincipal(member.principal, caller.principal) : member.principal.kind === 'operator'));
    return me ? { credential, caller, room, me, role: roleOf(me), members } : null;
  }

  /** Asks the computer of the room. Only the operator of this one is known there. Null: the room is here. */
  async function away(credential: DashboardCredential | null, hostId: unknown, method: 'GET' | 'POST', path: string, body?: unknown): Promise<ManagedBotAnswer | null> {
    if (hostId === undefined || hostId === null || hostId === (await deps.self()).id) return null;
    const caller = await callerOf(credential);
    if (caller === null || caller.own === null || !(await liveLinks()).some((link) => link.environmentId === hostId)) return UNKNOWN_ROOM;
    const answer = await deps.toHost(hostId as string, method, path, body).catch((): 'away' => 'away');
    if (answer === 'away' || answer.status >= 500) return HOST_AWAY;
    return answer.json !== null && typeof answer.json === 'object' ? { status: answer.status, body: answer.json } : chatAnswer(502, 'host-too-old', 'The Overdeck on that computer cannot do this. Update it first.');
  }

  function handoffsOf(roomId: string): Map<string, ManagedBotHandoffRecord> {
    return new Map(listManagedBotHandoffs({ roomId }).filter(({ direction }) => direction === 'out').map((handoff) => [handoff.id, handoff]));
  }

  const countOf = (posts: readonly ManagedBotRoomPostRecord[]): number => posts.filter(({ state }) => state !== 'deleted').length;

  async function summaryOf({ room, role, me }: Access, posts = listManagedBotRoomPosts(room.id)): Promise<ManagedBotRoomSummary> {
    const { id, label } = await deps.self();
    const last = posts.filter((post) => post.state === 'posted' && mayRead(me, post)).at(-1);
    return {
      id: room.id, hostId: id, hostLabel: label, name: room.name, projectKey: room.projectKey, isClosed: room.closedAtMs !== null, role, lastPostAt: last ? iso(last.dueAtMs) : null,
      postCount: role === 'owner' ? countOf(posts) : null,
    };
  }

  async function viewOf(access: Access, before: number | null): Promise<ManagedBotRoomView> {
    const { caller, room, me, role, members } = access;
    const self = await deps.self();
    const all = listManagedBotRoomPosts(room.id);
    const readable = all.filter((post) => sees(me, post));
    const older = before === null ? readable : readable.filter((post) => post.seq < before);
    const shown = older.slice(-SHOWN);
    const memberOf = (id: string): ManagedBotRoomMemberRecord | undefined => members.find((member) => member.id === id);
    const isRemote = ({ ref, principal }: ManagedBotRoomMemberRecord): boolean => (ref === null ? principal!.kind === 'machine' : !ref.startsWith(`${self.id}/`));

    // A thread is as deep as the reader can see it: an answer to something they cannot read starts one for them.
    const seqOf = new Map(all.map((post) => [post.id, post.seq]));
    const rows = new Map(readable.map((post) => [post.seq, { id: post.seq, parentConversationId: post.parentId === null ? null : seqOf.get(post.parentId) ?? null, criticOfConversationId: null, post }]));

    const requests = handoffsOf(room.id);
    const runs = new Map<string, ManagedBotRoomRunRecord[]>();
    for (const run of listManagedBotRoomRuns(room.id)) runs.set(run.postId, [...runs.get(run.postId) ?? [], run]);
    const runsOf = (post: ManagedBotRoomPostRecord): readonly ManagedBotRoomRunRecord[] => runs.get(post.id) ?? [];
    const runView = (run: ManagedBotRoomRunRecord): ManagedBotRoomRun => {
      const handoff = run.handoffId === null ? undefined : requests.get(run.handoffId);
      const member = memberOf(run.memberId)!;
      const { status, code, cancel } = standing(run, handoff);
      return {
        id: run.id, member: member.id, name: member.name, computer: member.computer, isRemote: isRemote(member), status, code: code !== null && (role === 'owner' || OPEN_CODES.has(code)) ? code : null, cancel,
        reply: handoff?.reply ?? null, correlationId: handoff?.correlationId ?? null, updatedAt: iso(handoff?.updatedAtMs ?? run.updatedAtMs),
      };
    };
    const open = listOpenManagedBotRoomDeletions(room.id);
    const links = open.length === 0 ? [] : await deps.links();
    /** Who still has a copy of a deleted post, each computer once. */
    const copiesOf = (post: ManagedBotRoomPostRecord): ManagedBotRoomPost['copies'] => {
      const copies = new Map<string, ManagedBotRoomPost['copies'][number]>();
      for (const { peerHost, ref, postId, state, code } of open) {
        if (state === 'done' || (postId !== post.id && requests.get(ref)?.postId !== post.id) || copies.get(peerHost)?.state === 'asked') continue;
        const name = peerHost === self.id ? self.label : links.find((link) => link.environmentId === peerHost)?.label ?? members.find((member) => member.ref?.startsWith(`${peerHost}/`))?.computer;
        copies.set(peerHost, { computer: name ?? peerHost, state, code });
      }
      return [...copies.values()];
    };
    const posts = shown.map((post): ManagedBotRoomPost => {
      const root = displayRootOf(rows.get(post.seq)!, rows).post;
      const files = post.files.flatMap((id) => getManagedBotChatFile(id) ?? []).map(({ id, name, size }) => ({ id, name, size }));
      const mine = isSamePrincipal(post.author, me.principal!);
      return {
        id: post.id, seq: post.seq, thread: root.id === post.id ? null : root.id, author: nameOf(post.author, members), mine, text: post.text, files, kind: post.kind, direct: post.isDirect,
        to: post.to.flatMap((id) => memberOf(id)?.name ?? []), state: post.state, code: post.code, at: iso(post.dueAtMs), runs: post.state === 'deleted' ? [] : runsOf(post).map(runView),
        mayDelete: post.state !== 'deleted' && mayDelete(access, post), copies: post.state === 'deleted' && (role === 'owner' || mine) ? copiesOf(post) : [],
      };
    });
    const work = all.filter((post) => post.state === 'posted').flatMap((post) => runsOf(post).flatMap((run): ManagedBotRoomOpenRun[] => {
      const mayStop = mayStopWork(access, post);
      const { id, name, computer, isRemote: isAway, status, cancel } = runView(run);
      if (MANAGED_BOT_HANDOFF_OVER.has(status) || !(mayStop || mayRead(me, post))) return [];
      return [{ id, name, computer, isRemote: isAway, state: phaseOf(status), isStopping: cancel === 'asked', mayStop }];
    }));
    return {
      ...await summaryOf(access, all), revision: room.revision, posts, hasMore: older.length > shown.length, open: work,
      members: members.filter(isIn).map((member): ManagedBotRoomMember => ({
        id: member.id, kind: member.ref === null ? 'person' : 'bot', name: member.name, handle: member.handle, address: member.address, computer: member.computer, isRemote: isRemote(member),
        role: member.ref === null ? roleOf(member) : null, mine: member.principal !== null && isSamePrincipal(member.principal, caller.own === null ? caller.principal : me.principal!),
      })),
    };
  }

  const phaseOf = (status: ManagedBotHandoffStatus): 'waiting' | 'running' => (status === 'sending' || status === 'acknowledged' ? 'waiting' : 'running');
  /** The operator stops everything in the room, everybody else what their own posts started. */
  const mayStopWork = ({ role, me }: Access, post: ManagedBotRoomPostRecord): boolean => role === 'owner' || (mayWrite(me) && isSamePrincipal(post.author, me.principal!));
  /** The operator in person every post they can read, everybody else what they wrote. */
  const mayDelete = ({ credential, caller, me }: Access, post: ManagedBotRoomPostRecord): boolean =>
    mayDeleteSomething(credential) && (isPersonCredential(credential) ? caller.own?.includes('administer') === true && sees(me, post) : isSamePrincipal(post.author, me.principal!));
  const nameOf = (who: ManagedBotPrincipal, members: readonly ManagedBotRoomMemberRecord[]): string => members.find(({ principal }) => principal !== null && isSamePrincipal(principal, who))?.name ?? who.label;

  // Who can be in a room.

  async function candidatesFor(credential: DashboardCredential | null): Promise<ManagedBotRoomCandidates> {
    const self = await deps.self();
    const here = listManagedBots().filter((bot) => bot.status !== 'archived' && managedBotMirrorOf(bot.id) === null);
    const links = await liveLinks();
    const shared = (await deps.sharedBots(credential)).filter((bot) => bot.hostId !== self.id && links.some((link) => link.environmentId === bot.hostId));
    const people = new Map<string, ManagedBotPrincipal>();
    for (const { principal, status } of here.flatMap((bot) => listManagedBotMembers(bot.id, deps.now()))) if (status === 'active' && principal.kind === 'member') people.set(principal.id, principal);
    return {
      bots: [
        ...here.map((bot) => ({ ref: managedBotQualifiedId({ hostId: self.id, id: bot.id }), name: bot.name, computer: self.label, isRemote: false })),
        ...shared.map((bot) => ({ ref: managedBotQualifiedId(bot), name: bot.name, computer: links.find((link) => link.environmentId === bot.hostId)!.label, isRemote: true })),
      ],
      people: [...people.values(), ...links.map(({ environmentId, label }): ManagedBotPrincipal => ({ kind: 'machine', id: environmentId, label }))],
      projects: [...new Set(here.flatMap((bot) => bot.projects))].sort(),
    };
  }

  /** What was written for a member, as one of the candidates; a text says why not. */
  function memberFrom(input: unknown, { bots, people }: ManagedBotRoomCandidates, handles: ReadonlyMap<string, string>): NewManagedBotRoomMember | string {
    const wanted = objectWith(input, ['bot', 'person', 'role']);
    const named = objectWith(wanted?.['person'], ['kind', 'id']);
    const base = { id: newId('mbrm_'), principal: null, role: null };
    if (wanted && typeof wanted['bot'] === 'string' && !named && REF.test(wanted['bot'])) {
      const bot = bots.find(({ ref }) => ref === wanted['bot']);
      return bot ? { ...base, ref: bot.ref, name: bot.name, handle: handles.get(bot.ref) ?? 'bot', computer: bot.computer } : 'This bot is not here, and no linked computer shares it.';
    }
    const person = named && wanted?.['bot'] === undefined ? people.find(({ kind, id }) => kind === named['kind'] && id === named['id']) : undefined;
    if (!person) return 'This person is in none of your bots, and their computer is not linked. Share a bot with them first.';
    if (!(MANAGED_BOT_INVITED_ROLES as readonly unknown[]).includes(wanted!['role'])) return `role must be one of: ${MANAGED_BOT_INVITED_ROLES.join(', ')}`;
    const isMachine = person.kind === 'machine';
    return {
      ...base, ref: null, principal: person, role: wanted!['role'] as ManagedBotInvitedRole, name: isMachine ? `The operator of ${person.label}` : person.label,
      handle: isMachine ? 'operator' : managedBotRoomHandle(person.label) || 'person', computer: isMachine ? person.label : 'team',
    };
  }

  async function handlesOf(credential: DashboardCredential | null): Promise<Map<string, string>> {
    const self = await deps.self();
    return new Map([...listManagedBots().map((bot) => [managedBotQualifiedId({ hostId: self.id, id: bot.id }), bot.handle] as const), ...(await deps.sharedBots(credential)).map((bot) => [managedBotQualifiedId(bot), managedBotRoomHandle(bot.handle) || 'bot'] as const)]);
  }

  function changed(outcome: ManagedBotRoomOutcome): ManagedBotAnswer | null {
    switch (outcome.kind) {
      case 'changed': return null;
      case 'unknown': return UNKNOWN_ROOM;
      case 'closed': return CLOSED;
      case 'operation-reused': return refusals.operationReused;
      case 'unknown-member': return chatAnswer(404, 'unknown-member', 'Nobody like that is in the room. You cannot take yourself out.');
      case 'already-in': return chatAnswer(409, 'already-in', 'They are in the room already.');
      case 'stale': return { status: 409, body: { error: 'The room was changed since you looked. Look again.', code: 'stale-revision', revision: outcome.revision } };
    }
  }

  // The work.

  /** What the bot reads: the post, and in a thread what came before it that this bot could read. */
  function requestText(post: ManagedBotRoomPostRecord, member: ManagedBotRoomMemberRecord, members: readonly ManagedBotRoomMemberRecord[]): string {
    const all = listManagedBotRoomPosts(post.roomId).filter((other) => other.seq <= post.seq && (other.state === 'posted' || (other.state === 'deleted' && other.code !== 'not-posted')));
    const rows = new Map(all.map((other) => [other.seq, { id: other.seq, parentConversationId: all.find(({ id }) => id === other.parentId)?.seq ?? null, criticOfConversationId: null, post: other }]));
    const rootOf = (other: ManagedBotRoomPostRecord): string => displayRootOf(rows.get(other.seq)!, rows).post.id;
    // What was direct stays out of everything that others read. Another direct post to this bot belongs only to a direct one.
    // A deleted one says nothing any more, and still holds its thread together.
    const earlier = all.filter((other) => other.id !== post.id && other.state === 'posted' && rootOf(other) === rootOf(post) && other.seq > member.afterSeq && (!other.isDirect || (post.isDirect && other.to.includes(member.id))));
    const requests = handoffsOf(post.roomId);
    const runs = listManagedBotRoomRuns(post.roomId);
    const lines = earlier.flatMap((other) => [
      `${nameOf(other.author, members)}: ${other.text}`,
      ...runs.filter((run) => run.postId === other.id && run.handoffId !== null).flatMap((run) => {
        const reply = requests.get(run.handoffId!)?.reply;
        // Of a direct post, each bot knows only its own answer.
        const name = members.find(({ id }) => id === run.memberId)?.name;
        return reply && (!other.isDirect || run.memberId === member.id) ? [`${name} answered: ${reply}`] : [];
      }),
    ]);
    if (lines.length === 0) return post.text;
    const before = lines.join('\n\n');
    return `Earlier in this thread:\n\n${before.length > THREAD_CHARS ? `(…) ${before.slice(-THREAD_CHARS)}` : before}\n\nWhat you are asked now:\n\n${post.text}`;
  }

  const starting = new Set<string>();

  async function startRun(run: ManagedBotRoomRunRecord): Promise<void> {
    const settle = (code: string): void => settleManagedBotRoomRun(run.id, { code }, deps.now());
    const post = getManagedBotRoomPost(run.postId);
    const room = post && getManagedBotRoom(post.roomId);
    if (!room || post.state === 'deleted') return settle('post-deleted');
    const members = listManagedBotRoomMembers(room.id);
    const member = members.find(({ id }) => id === run.memberId)!;
    // The server went down after the request was kept. It counts, also when the thread says more by now.
    const kept = listManagedBotHandoffs({ postIds: [post.id] }).find(({ direction, to }) => direction === 'out' && to === member.ref);
    if (kept) return bind(run, kept.id);
    if (run.isStopped) return settle('stopped');
    if (room.closedAtMs !== null) return settle('room-closed');
    if (!isIn(member)) return settle('not-in-room');
    if (!isWriter(post, members)) return settle('access-ended');
    const asked = await handoffs.askFromRoom({
      to: member.ref!, kind: post.kind, files: post.files, projectKey: room.projectKey, actor: post.author, roomId: room.id, postId: post.id, operationId: run.id,
      text: () => (getManagedBotRoomPost(post.id)?.state === 'posted' ? requestText(post, member, members) : null),
    });
    if (!asked.ok) return settle(asked.code);
    await bind(run, asked.id);
  }

  async function bind(run: ManagedBotRoomRunRecord, handoffId: string): Promise<void> {
    settleManagedBotRoomRun(run.id, { handoffId }, deps.now());
    if (getManagedBotRoomRun({ id: run.id })?.isStopped) await handoffs.cancelFromRoom(handoffId);
  }

  const isWriter = (post: ManagedBotRoomPostRecord, members: readonly ManagedBotRoomMemberRecord[]): boolean =>
    members.some((member) => member.principal !== null && isSamePrincipal(member.principal, post.author) && mayWrite(member));

  /** Sends what its time has come for, when who wrote it is still in. For each bot `startRun` asks the same. */
  function fire(post: ManagedBotRoomPostRecord): void {
    const isGone = !isWriter(post, listManagedBotRoomMembers(post.roomId));
    const code = getManagedBotRoom(post.roomId)!.closedAtMs !== null ? 'room-closed' : isGone ? 'access-ended' : deps.now() - post.dueAtMs > LATE_MS ? 'missed' : null;
    moveManagedBotRoomPost(post.id, { state: code === null ? 'posted' : 'cancelled', code }, deps.now());
  }

  /** What works for a bot or a person who is out now, or what somebody stopped while this server went down. */
  function hasToEnd({ id, roomId, postId }: ManagedBotHandoffRecord): boolean {
    const run = getManagedBotRoomRun({ handoffId: id });
    const post = getManagedBotRoomPost(postId!);
    if (!run || !post) return false;
    const members = listManagedBotRoomMembers(roomId!);
    return run.isStopped || getManagedBotRoom(roomId!)?.closedAtMs !== null || !isIn(members.find((member) => member.id === run.memberId)!) || !isWriter(post, members);
  }

  async function pass(): Promise<void> {
    // The server went down between the request and the deletion of its post.
    for (const handoff of listOpenManagedBotRoomHandoffs()) {
      if ((getManagedBotRoomPost(handoff.postId!)?.state ?? 'deleted') === 'deleted') deleteManagedBotRequest(handoff, handoff, deps.now());
    }
    for (const post of listDueManagedBotRoomPosts(deps.now())) fire(post);
    const waiting = listWaitingManagedBotRoomRuns().filter(({ id }) => !starting.has(id));
    for (const { id } of waiting) starting.add(id);
    await Promise.all([
      ...waiting.map((run) => startRun(run).catch((error: unknown) => console.error(`[managed-bot-rooms] run ${run.id}: ${error instanceof Error ? error.message : String(error)}`)).finally(() => starting.delete(run.id))),
      ...listOpenManagedBotRoomHandoffs().filter(hasToEnd).map(({ id }) => handoffs.cancelFromRoom(id)),
      deletions.pass(),
    ]);
  }

  async function removeRoom(credential: DashboardCredential | null, roomId: string): Promise<ManagedBotAnswer> {
    if (!await mayAdminister(credential)) return refusals.operatorInPerson;
    const room = getManagedBotRoom(roomId);
    if (!room) return UNKNOWN_ROOM;
    if (room.closedAtMs === null) return chatAnswer(409, 'room-open', 'Close the room first.');
    const deleted = countOf(listManagedBotRoomPosts(roomId));
    const hosts = await deletions.deleteRoom(roomId);
    wake();
    const asked = (await liveLinks()).filter(({ environmentId }) => hosts.includes(environmentId)).map(({ label }) => label);
    return { status: 200, body: { deleted, asked } };
  }

  let timer: NodeJS.Timeout | null = null;
  const passNow = (): void => void pass().catch((error: unknown) => console.error(`[managed-bot-rooms] ${error instanceof Error ? error.message : String(error)}`));
  /** A second dashboard asks no bots. The one that does takes it over within one tick. */
  const wake = (): void => { if (timer !== null) passNow(); };

  return {
    async list(credential) {
      const caller = await callerOf(credential);
      if (caller === null || caller.parentJobId !== null) return refusals.notAllowed;
      const here = await Promise.all(listManagedBotRooms(caller.own === null ? caller.principal : null).flatMap((room) => accessAt(credential, caller, room.id) ?? []).map((access) => summaryOf(access)));
      const hosts = caller.own === null ? [] : await liveLinks();
      const unreachable: string[] = [];
      const there = await Promise.all(hosts.map(async ({ environmentId, label }): Promise<ManagedBotRoomSummary[]> => {
        const answer = await deps.toHost(environmentId, 'GET', '/api/managed-bots/rooms').catch((): 'away' => 'away');
        if (answer === 'away') unreachable.push(label);
        const rooms = answer !== 'away' && answer.status === 200 ? (answer.json as { rooms?: unknown } | null)?.rooms : null;
        return Array.isArray(rooms) ? (rooms as ManagedBotRoomSummary[]).filter((room) => room?.hostId === environmentId && typeof room.id === 'string' && typeof room.name === 'string').map((room) => ({ ...room, hostLabel: label })) : [];
      }));
      return { status: 200, body: { rooms: [...here, ...there.flat()], unreachable, mayCreate: isPersonCredential(credential) && caller.own?.includes('administer') === true } };
    },

    async candidates(credential) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      return { status: 200, body: await candidatesFor(credential) };
    },

    async create(credential, body) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['name', 'project', 'members', 'operationId']);
      if (!input) return refusals.badRequest('a room has only these fields: name, project, members, operationId');
      const { name, project = null, members = [], operationId } = input;
      if (typeof name !== 'string' || name.trim() === '' || name.length > MANAGED_BOT_ROOM_NAME_MAX || /[\p{Cc}\p{Cf}]/u.test(name)) return refusals.badRequest(`name must be 1 to ${MANAGED_BOT_ROOM_NAME_MAX} characters on one line`);
      if (!Array.isArray(members) || members.length >= MANAGED_BOT_ROOM_MEMBERS_MAX) return refusals.badRequest(`members must be a list of fewer than ${MANAGED_BOT_ROOM_MEMBERS_MAX}`);
      const operation = operationOf(operationId, ['create', name, project, members]);
      if (!operation) return BAD_OPERATION;
      const [candidates, handles, self] = [await candidatesFor(credential), await handlesOf(credential), await deps.self()];
      if (project !== null && !candidates.projects.includes(project as string)) return refusals.badRequest('project must be a project of one of your bots');
      const who: NewManagedBotRoomMember[] = [{ id: newId('mbrm_'), ref: null, principal: { kind: 'operator', id: self.id, label: MANAGED_BOT_OPERATOR_LABEL }, role: null, name: MANAGED_BOT_OPERATOR_LABEL, handle: 'operator', computer: self.label }];
      for (const entry of members) {
        const member = memberFrom(entry, candidates, handles);
        if (typeof member === 'string') return refusals.badRequest(member);
        who.push(member);
      }
      const outcome = insertManagedBotRoom({ id: newId('mbr_'), name: name.trim(), projectKey: project as string | null }, who, operation, deps.now());
      const failure = changed(outcome);
      if (failure || outcome.kind !== 'changed') return failure!;
      return { status: outcome.replayed ? 200 : 201, body: { room: await viewOf(accessAt(credential, await callerOf(credential), outcome.room.id)!, null) } };
    },

    async change(credential, roomId, body) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      const room = getManagedBotRoom(roomId);
      if (!room) return UNKNOWN_ROOM;
      const input = objectWith(body, ['action', 'member', 'role', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: action, member, role, revision, operationId');
      const { action, member, role, revision, operationId } = input;
      let change: ManagedBotRoomChange;
      if (action === 'add') {
        if (listManagedBotRoomMembers(roomId).filter(isIn).length >= MANAGED_BOT_ROOM_MEMBERS_MAX) return chatAnswer(409, 'room-full', `A room has at most ${MANAGED_BOT_ROOM_MEMBERS_MAX} members.`);
        const made = memberFrom(member, await candidatesFor(credential), await handlesOf(credential));
        if (typeof made === 'string') return refusals.badRequest(made);
        change = { action, member: made };
      } else if (action === 'remove' && typeof member === 'string') change = { action, memberId: member };
      else if (action === 'role' && typeof member === 'string' && (MANAGED_BOT_INVITED_ROLES as readonly unknown[]).includes(role)) change = { action, memberId: member, role: role as ManagedBotInvitedRole };
      else if (action === 'close') change = { action };
      else return refusals.badRequest('action must be add, remove, role or close, with the member it is for');
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision you looked at');
      const operation = operationOf(operationId, [roomId, action, member, role, revision]);
      if (!operation) return BAD_OPERATION;
      const failure = changed(changeManagedBotRoom(roomId, revision as number, change, operation, deps.now()));
      if (failure) return failure;
      wake();
      return { status: 200, body: { room: await viewOf(accessAt(credential, await callerOf(credential), roomId)!, null) } };
    },

    async read(credential, roomId, query) {
      const before = Number(query.get('before') ?? NaN);
      const there = await away(credential, query.get('host'), 'GET', `/api/managed-bots/rooms/${encodeURIComponent(roomId)}${Number.isSafeInteger(before) ? `?before=${before}` : ''}`);
      if (there) return there;
      const access = accessAt(credential, await callerOf(credential), roomId);
      return access ? { status: 200, body: { room: await viewOf(access, Number.isSafeInteger(before) ? before : null) } } : UNKNOWN_ROOM;
    },

    async post(credential, roomId, body) {
      const input = objectWith(body, ['text', 'parent', 'direct', 'kind', 'files', 'at', 'operationId', 'host']);
      if (!input) return refusals.badRequest('a post has only these fields: text, parent, direct, kind, files, at, operationId, host');
      const { host, ...request } = input;
      const there = await away(credential, host, 'POST', `/api/managed-bots/rooms/${encodeURIComponent(roomId)}/posts`, request);
      if (there) return there;
      const access = accessAt(credential, await callerOf(credential), roomId);
      if (!access) return UNKNOWN_ROOM;
      const { room, me } = access;
      if (!mayWrite(me)) return refusals.notAllowed;
      if (room.closedAtMs !== null) return CLOSED;
      const { text, parent = null, direct = false, kind = 'question', files = [], at = null, operationId } = request;
      if (typeof text !== 'string' || text.trim() === '' || text.length > MANAGED_BOT_ROOM_TEXT_MAX) return refusals.badRequest(`text must be 1 to ${MANAGED_BOT_ROOM_TEXT_MAX} characters`);
      if (kind !== 'question' && kind !== 'handoff') return refusals.badRequest('kind must be question or handoff');
      if (typeof direct !== 'boolean') return refusals.badRequest('direct must be true or false');
      if (!Array.isArray(files) || files.length > MANAGED_BOT_HANDOFF_MAX_FILES || !files.every((id) => typeof id === 'string')) return refusals.badRequest(`files must name at most ${MANAGED_BOT_HANDOFF_MAX_FILES} files of this room`);
      const operation = operationOf(operationId, [text, parent, direct, kind, files, at]);
      if (!operation) return BAD_OPERATION;
      const answered = typeof parent === 'string' ? getManagedBotRoomPost(parent) : null;
      if (parent !== null && (!answered || answered.roomId !== roomId || answered.state !== 'posted' || !mayRead(me, answered))) return chatAnswer(404, 'unknown-post', 'The post you answer is not here.');
      if (answered?.isDirect && !direct) return chatAnswer(409, 'direct-thread', 'This thread is only for the people in it, so your answer has to be direct as well.');
      const dueAtMs = at === null ? deps.now() : typeof at === 'string' ? Date.parse(at) : NaN;
      const isPlanned = at !== null;
      // The same request may come again when its time is over.
      if (Number.isNaN(dueAtMs) || dueAtMs > deps.now() + AHEAD_MS) return refusals.badRequest('The time of a post must be within a year from now.');

      const members = access.members.filter(isIn);
      const { named, ambiguous, unknown } = managedBotRoomMentions(text, members);
      if (ambiguous.length > 0) {
        return { status: 409, body: {
          error: `More than one member is called @${ambiguous[0]!.name}. Write the whole address of the one you mean.`, code: 'ambiguous-name',
          names: ambiguous.map(({ name, members: meant }) => ({ name, members: meant.map(({ id, name: full, address, computer }) => ({ id, name: full, address, computer })) })),
        } };
      }
      const bots = named.filter(({ ref }) => ref !== null);
      if (bots.length > MANAGED_BOT_ROOM_ASKED_MAX) return refusals.badRequest(`a post can ask at most ${MANAGED_BOT_ROOM_ASKED_MAX} bots`);
      if (direct && named.length === 0 && !answered?.isDirect) return chatAnswer(400, 'nobody-named', 'A direct post needs the name of somebody, with @ before it.');
      if (findSecretMatches(text).length > 0) return chatAnswer(409, 'holds-a-secret', 'The text looks like it holds a password, token or key, so it was not posted.');
      const readers = answered?.isDirect ? access.members.filter((member) => member.principal !== null && member.id !== me.id && (answered.to.includes(member.id) || isSamePrincipal(member.principal, answered.author))) : [];
      const outcome = insertManagedBotRoomPost({
        id: newId('mbrp_'), roomId, parentId: answered?.id ?? null, author: me.principal!, text, files: files as string[], kind: kind as ManagedBotHandoffKind, isDirect: direct,
        to: [...new Set([...named, ...readers].map(({ id }) => id))], state: isPlanned ? 'scheduled' : 'posted', dueAtMs,
      }, bots.map(({ id }) => ({ id: newId('mbru_'), memberId: id })), operation, deps.now());
      if (outcome.kind !== 'kept') return outcome.kind === 'operation-reused' ? refusals.operationReused : chatAnswer(409, 'unknown-file', 'A file is not there any more. Add it again.');
      wake();
      const view = await viewOf(access, null);
      return { status: outcome.replayed ? 200 : 201, body: { post: view.posts.find(({ id }) => id === outcome.post.id) ?? { id: outcome.post.id }, unknown, replayed: outcome.replayed } };
    },

    async addFile(credential, roomId, body) {
      const input = objectWith(body, ['name', 'type', 'contentBase64', 'host']);
      if (!input) return refusals.badRequest('a file has only these fields: name, type, contentBase64, host');
      const { host, name, type, contentBase64 } = input;
      const there = await away(credential, host, 'POST', `/api/managed-bots/rooms/${encodeURIComponent(roomId)}/files`, { name, type, contentBase64 });
      if (there) return there;
      const access = accessAt(credential, await callerOf(credential), roomId);
      if (!access) return UNKNOWN_ROOM;
      if (!mayWrite(access.me)) return refusals.notAllowed;
      if (access.room.closedAtMs !== null) return CLOSED;
      const kept = await keepManagedBotChatFile(roomId, access.me.principal!, { name, type, contentBase64 }, deps.now());
      if ('error' in kept) return chatAnswer(400, 'file-refused', kept.error);
      if (getManagedBotRoom(roomId)) return { status: 201, body: kept };
      // The room was closed and deleted while the file was stored.
      await forgetManagedBotChatFile(kept.file.id);
      return UNKNOWN_ROOM;
    },

    async file(credential, fileId, query) {
      const there = await away(credential, query.get('host'), 'GET', `/api/managed-bots/rooms/files/${encodeURIComponent(fileId)}`);
      if (there) {
        const { name, type, contentBase64 } = there.body as Record<string, unknown>;
        return there.status === 200 && typeof name === 'string' && typeof type === 'string' && typeof contentBase64 === 'string' ? { name, type, bytes: Buffer.from(contentBase64, 'base64') } : null;
      }
      const post = getManagedBotRoomPost(getManagedBotChatFile(fileId)?.messageId ?? '');
      const access = post && accessAt(credential, await callerOf(credential), post.roomId);
      const isTheirs = access && sees(access.me, post);
      return isTheirs ? readManagedBotChatFile(fileId) : null;
    },

    async stopWork(credential, roomId, body) {
      const input = objectWith(body, ['what', 'post', 'host']);
      const { what, post: postId = null, host } = input ?? {};
      if (what !== 'waiting' && what !== 'running' && what !== 'scheduled') return refusals.badRequest('what must be waiting, running or scheduled, and post can name one post');
      const there = await away(credential, host, 'POST', `/api/managed-bots/rooms/${encodeURIComponent(roomId)}/stop`, { what, ...(postId === null ? {} : { post: postId }) });
      if (there) return there;
      const access = accessAt(credential, await callerOf(credential), roomId);
      if (!access) return UNKNOWN_ROOM;
      const posts = listManagedBotRoomPosts(roomId).filter((post) => (postId === null || post.id === postId) && mayStopWork(access, post));
      if (posts.length === 0) return postId === null ? { status: 200, body: { stopped: 0, room: await viewOf(access, null) } } : refusals.notAllowed;
      let stopped = 0;
      if (what === 'scheduled') {
        stopped = posts.filter((post) => moveManagedBotRoomPost(post.id, { state: 'cancelled', code: 'stopped' }, deps.now())).length;
      } else {
        const requests = handoffsOf(roomId);
        const runs = listManagedBotRoomRuns(roomId).filter((run) => posts.some((post) => post.id === run.postId && post.state === 'posted') && !run.isStopped);
        for (const run of runs) {
          const { status } = standing(run, run.handoffId === null ? undefined : requests.get(run.handoffId));
          if (MANAGED_BOT_HANDOFF_OVER.has(status) || phaseOf(status) !== what) continue;
          stopped++;
          stopManagedBotRoomRun(run.id, deps.now());
          // Kept first. The other computer may take a minute to answer, and the room shows that it is open until then.
          if (run.handoffId !== null) void handoffs.cancelFromRoom(run.handoffId).catch((error: unknown) => console.error(`[managed-bot-rooms] stop ${run.id}: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
      wake();
      return { status: 200, body: { stopped, room: await viewOf(accessAt(credential, access.caller, roomId)!, null) } };
    },

    async remove(credential, roomId, body) {
      // Before anything goes to another computer: there, an agent of this one would look like its operator.
      if (!mayDeleteSomething(credential)) return refusals.notAllowed;
      const input = objectWith(body, ['what', 'post', 'host']);
      const { what, post: postId, host } = input ?? {};
      const isHere = host === undefined || host === null || host === (await deps.self()).id;
      if (what === 'room' && postId === undefined) {
        // Only at its own computer, so this is never passed on.
        if (!isHere) return refusals.notAllowed;
        return removeRoom(credential, roomId);
      }
      if (what !== 'post' || typeof postId !== 'string') return refusals.badRequest('what must be post, and post must name it, or what must be room');
      if (!isHere && !await mayAdminister(credential)) return refusals.notAllowed;
      const there = await away(credential, host, 'POST', `/api/managed-bots/rooms/${encodeURIComponent(roomId)}/delete`, { what, post: postId });
      if (there) return there;
      const access = accessAt(credential, await callerOf(credential), roomId);
      if (!access) return UNKNOWN_ROOM;
      const post = getManagedBotRoomPost(postId);
      const isTheirs = post !== null && post.roomId === roomId && isSamePrincipal(post.author, access.me.principal!);
      if (!post || post.roomId !== roomId || !(isTheirs || sees(access.me, post))) return chatAnswer(404, 'unknown-post', 'This post is not here.');
      if (!mayDelete(access, post)) return refusals.notAllowed;
      await deletions.deletePost(post);
      wake();
      return { status: 200, body: { deleted: 1, room: await viewOf(access, null) } };
    },

    deleteRequest: deletions.deleteRequest,
    pass,
    start() {
      if (timer !== null) return;
      timer = setInterval(passNow, TICK_MS);
      timer.unref?.();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}

export function defaultManagedBotRoomDeps(sharedBots: ManagedBotRoomDeps['sharedBots']): ManagedBotRoomDeps {
  return {
    now: () => Date.now(), links: listLinks, toHost: defaultManagedBotHostRequest, sharedBots, pause: pauseForLateHooks,
    self: async () => {
      const { environmentId, label } = await ensureEnvironmentIdentity();
      return { id: environmentId, label };
    },
  };
}
