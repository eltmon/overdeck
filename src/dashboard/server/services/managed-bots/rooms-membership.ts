/**
 * PAN-8198 WI-1: shares one managed bot with named people. See docs/managed-bots/rooms.md.
 *
 * The operator invites a teammate, or the operator of a linked computer, as a member or a viewer. The code of an invitation
 * counts once, for that person, that bot and this computer, and ends by itself. Who uses it comes from their own credential.
 *
 * A membership adds no rule of its own to the other doors: it stands on a grant, and `authority-admission.ts` asks for that grant at
 * each message, file, step and list. So a revoke holds at once everywhere, also for a linked computer that was away meanwhile.
 * Nobody approves a step through a membership, and only the operator in person invites, pauses, changes or takes out.
 *
 * Shared work is a side chat that the people of the bot read from its first message. A Home and every other chat stay with those
 * who are in them. A person gets the name, the projects and the shared work of the bot, and nothing else of its computer.
 *
 * For a bot that a linked computer shares with the operator of this one, the calls go there (`host`), and that computer decides.
 * Only the list of such bots is kept here, for the time the computer is away, and its next answer replaces it.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  MANAGED_BOT_INVITE_DEFAULT_HOURS,
  MANAGED_BOT_INVITE_MAX_HOURS,
  MANAGED_BOT_INVITED_ROLES,
  MANAGED_BOT_INVITEE_KINDS,
  MANAGED_BOT_ROLE_RIGHTS,
  type ManagedBotChatView,
  type ManagedBotInvitedRole,
  type ManagedBotInviteeKind,
  type ManagedBotMember,
  type ManagedBotMemberRight,
  type ManagedBotMembers,
  type ManagedBotPrincipal,
  type ManagedBotProfile,
  type ManagedBotRight,
  type ManagedBotRole,
  type SharedManagedBot,
  type SharedManagedBotEvent,
  type SharedManagedBotWork,
} from '@overdeck/contracts';

import { listLinks } from '../../../../lib/anywhere/link-store.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import {
  acceptManagedBotInvite,
  changeManagedBotMember,
  endManagedBotMembersOf,
  getManagedBotMember,
  insertManagedBotInvite,
  listManagedBotMembers,
  listManagedBotMembershipsOf,
  listOpenManagedBotInvites,
  listSharedManagedBotChats,
  liveManagedBotMember,
  type ManagedBotMemberChange,
  type ManagedBotMemberRecord,
  shareManagedBotChat,
  withdrawManagedBotInvite,
} from '../../../../lib/overdeck/managed-bot-member-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf, type ManagedBotOperation } from '../../../../lib/overdeck/managed-bot-records.js';
import { endManagedBotRoomMembersOf } from '../../../../lib/overdeck/managed-bot-room-records.js';
import { closeDeviceConnections, registerDeviceConnection } from '../../device-connections.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { defaultManagedBotHostRequest, type ManagedBotHostRequest } from './chats-away.js';
import { chatAnswer, isSamePrincipal, MANAGED_BOT_OPERATOR_LABEL, managedBotChatFor, type ManagedBotChats, managedBotChatView } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotMembershipDeps {
  now: () => number;
  selfId: () => Promise<string>;
  links: () => Promise<ReadonlyArray<{ environmentId: string; revokedAt: string | null }>>;
  toHost: ManagedBotHostRequest;
}

/** What one caller may do at one bot now. */
export interface ManagedBotSharedAccess {
  readonly caller: ManagedBotCaller;
  readonly bot: ManagedBotProfile;
  readonly role: ManagedBotRole;
  readonly rights: readonly ManagedBotMemberRight[];
  readonly projects: readonly string[];
}

export interface ManagedBotMembership {
  /** Null for everybody who is neither the operator nor in the bot now. */
  accessFor(credential: DashboardCredential | null, botId: string): Promise<ManagedBotSharedAccess | null>;
  /** The bots that the caller shares in, here and on linked computers. */
  listShared(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  invite(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  withdraw(credential: DashboardCredential | null, inviteId: string): Promise<ManagedBotAnswer>;
  accept(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  members(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  change(credential: DashboardCredential | null, memberId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Starts a piece of shared work: a side chat that everybody in the bot reads. */
  start(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  work(credential: DashboardCredential | null, botId: string, query: URLSearchParams): Promise<ManagedBotAnswer>;
  /** One piece of shared work with its messages. */
  read(credential: DashboardCredential | null, chatId: string, query: URLSearchParams): Promise<ManagedBotAnswer>;
  /** Says when the shared work has changed, until the person is out. Null: they are not in. */
  subscribe(credential: DashboardCredential | null, botId: string): Promise<ReadableStream<Uint8Array> | null>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const CODE = /^([0-9a-f-]{36})\.([0-9a-f]{48})$/;
const PRINCIPAL_ID_MAX = 400;
const LABEL_MAX = 120;
const WORK_SHOWN = 50;
const LOOK_MS = 2_000;
const KEEPALIVE_MS = 25_000;

const UNKNOWN_BOT = chatAnswer(404, 'unknown-bot', 'There is no such bot.');
const UNKNOWN_MEMBER = chatAnswer(404, 'unknown-member', 'There is no such person at this bot.');
const UNKNOWN_INVITE = chatAnswer(404, 'unknown-invite', 'This code does not work for you. Ask for a new one.');
const HAS_ACCESS = chatAnswer(409, 'has-access', 'This person can use the bot already. Change or take away that access first.');
const HOST_AWAY = chatAnswer(503, 'host-offline', 'The computer of this bot cannot be reached now. Try again when it is back.');

const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;
const personKey = (botId: string, { kind, id }: Pick<ManagedBotPrincipal, 'kind' | 'id'>): string => `managed-bot-member:${botId}/${kind}/${id}`;
const OWN_RIGHT: Partial<Record<ManagedBotRight, ManagedBotMemberRight>> = { view: 'view', request: 'ask', reply: 'answer', stop: 'stop', administer: 'administer' };

function operationOf(operationId: unknown, request: unknown): ManagedBotOperation | null {
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return null;
  return { id: operationId, fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex') };
}
const BAD_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');

/** What a linked computer says about a bot it shares, or null when it is not that. */
function sharedFrom(value: unknown, hostId: string): SharedManagedBot | null {
  const bot = value as Partial<Record<keyof SharedManagedBot, unknown>> | null;
  const isTexts = (list: unknown): list is string[] => Array.isArray(list) && list.every((entry) => typeof entry === 'string');
  if (!bot || typeof bot !== 'object' || bot.hostId !== hostId || bot.role === 'owner') return null;
  const { id, hostLabel, name, handle, status, projects, role, rights } = bot;
  if (![id, hostLabel, name, handle, status, role].every((text) => typeof text === 'string') || !isTexts(projects) || !isTexts(rights)) return null;
  return { id, hostId, hostLabel, name, handle, status, projects, role, rights } as SharedManagedBot;
}

export function membershipManagedBotRooms(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, chats: Pick<ManagedBotChats, 'open' | 'send' | 'read'>, deps: ManagedBotMembershipDeps = defaultManagedBotMembershipDeps(),
): ManagedBotMembership {
  /** What linked computers said last. Names only: no work, no message. */
  const seenAt = new Map<string, readonly SharedManagedBot[]>();
  const callerOf = (credential: DashboardCredential | null) => admission.identify({ via: 'credential', credential });
  const mayAdminister = async (credential: DashboardCredential | null): Promise<boolean> => isPersonCredential(credential) && (await callerOf(credential))?.own?.includes('administer') === true;

  function accessAt(caller: ManagedBotCaller | null, botId: string): ManagedBotSharedAccess | null {
    // The session of a bot is nobody here, whoever it works for.
    const bot = caller === null || caller.parentJobId !== null || managedBotMirrorOf(botId) !== null ? null : getManagedBot(botId);
    if (caller === null || bot === null) return null;
    if (caller.own !== null) {
      const rights = caller.own.flatMap((right) => OWN_RIGHT[right] ?? []);
      return rights.includes('view') ? { caller, bot, role: 'owner', rights, projects: bot.projects } : null;
    }
    const member = liveManagedBotMember(botId, caller.principal, deps.now());
    if (!member || !admission.rightsAt(caller, botId).includes('view')) return null;
    return { caller, bot, role: member.role, rights: MANAGED_BOT_ROLE_RIGHTS[member.role], projects: bot.projects.filter((key) => member.projects?.includes(key) ?? true) };
  }

  async function sharedView({ bot, role, rights, projects }: ManagedBotSharedAccess): Promise<SharedManagedBot> {
    return { id: bot.id, hostId: await deps.selfId(), hostLabel: bot.hostLabel, name: bot.name, handle: bot.handle, status: bot.status, projects, role, rights };
  }

  async function workOf({ caller, bot }: ManagedBotSharedAccess): Promise<ManagedBotChatView[]> {
    const as = { identify: async () => caller, rightsAt: admission.rightsAt };
    const found = await Promise.all(listSharedManagedBotChats(bot.id).slice(0, WORK_SHOWN).map((id) => managedBotChatFor(as, null, id, 'view', deps.now())));
    // Without a message it was never started.
    return found.flatMap((access) => (access ? [managedBotChatView(access)] : [])).filter(({ lastMessageAt }) => lastMessageAt !== null);
  }

  function memberView(member: ManagedBotMemberRecord, isOwner: boolean): ManagedBotMember {
    const { id, principal, role, status, projects, revision } = member;
    return { id, label: principal.label, role, status, rights: status === 'active' ? MANAGED_BOT_ROLE_RIGHTS[role] : [], revision, ...(isOwner ? { principal, projects } : {}) };
  }

  /** Asks the computer of the bot. Only the operator of this one is known there. Null: the bot is here. */
  async function away(credential: DashboardCredential | null, hostId: unknown, method: 'GET' | 'POST', path: string, body?: unknown): Promise<ManagedBotAnswer | null> {
    if (hostId === undefined || hostId === null || hostId === await deps.selfId()) return null;
    const caller = await callerOf(credential);
    const isLinked = (await deps.links()).some((link) => link.environmentId === hostId && link.revokedAt === null);
    if (typeof hostId !== 'string' || caller === null || caller.own === null || !isLinked) return UNKNOWN_BOT;
    const answer = await deps.toHost(hostId, method, path, body).catch((): 'away' => 'away');
    if (answer === 'away') return HOST_AWAY;
    return answer.json !== null && typeof answer.json === 'object' ? { status: answer.status, body: answer.json } : chatAnswer(502, 'host-too-old', 'The Overdeck on that computer cannot do this. Update it first.');
  }

  async function sharedByLinked(): Promise<SharedManagedBot[]> {
    const hosts = (await deps.links()).filter((link) => link.revokedAt === null).map((link) => link.environmentId);
    for (const known of seenAt.keys()) if (!hosts.includes(known)) seenAt.delete(known);
    const lists = await Promise.all(hosts.map(async (hostId): Promise<readonly SharedManagedBot[]> => {
      const answer = await deps.toHost(hostId, 'GET', '/api/managed-bots/shared').catch((): 'away' => 'away');
      if (answer === 'away') return (seenAt.get(hostId) ?? []).map((bot) => ({ ...bot, rights: [], away: true }));
      const bots = answer.status === 200 ? (answer.json as { bots?: unknown } | null)?.bots : null;
      const shared = Array.isArray(bots) ? bots.flatMap((bot) => sharedFrom(bot, hostId) ?? []) : [];
      if (shared.length > 0) seenAt.set(hostId, shared);
      else seenAt.delete(hostId);
      return shared;
    }));
    return lists.flat();
  }

  return {
    accessFor: async (credential, botId) => accessAt(await callerOf(credential), botId),

    async listShared(credential) {
      const caller = await callerOf(credential);
      if (caller === null || caller.parentJobId !== null) return refusals.notAllowed;
      const here = caller.own !== null
        ? listManagedBots().filter((bot) => listManagedBotMembers(bot.id, deps.now()).length > 0).map((bot) => bot.id)
        : listManagedBotMembershipsOf(caller.principal, deps.now()).map((member) => member.botId);
      const bots = await Promise.all(here.flatMap((botId) => accessAt(caller, botId) ?? []).map(sharedView));
      return { status: 200, body: { bots: [...bots, ...(caller.own === null ? [] : await sharedByLinked())] } };
    },

    async invite(credential, botId, body) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      const bot = managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
      if (!bot) return UNKNOWN_BOT;
      if (bot.status === 'archived') return refusals.blocked('bot-unavailable');
      const input = objectWith(body, ['principal', 'role', 'projects', 'expiresInHours', 'operationId']);
      const who = objectWith(input?.['principal'], ['kind', 'id', 'label']);
      if (!input || !who) return refusals.badRequest('an invitation has only these fields: principal { kind, id, label }, role, projects, expiresInHours, operationId');
      const { kind, id, label = id } = who;
      if (!(MANAGED_BOT_INVITEE_KINDS as readonly unknown[]).includes(kind)) return refusals.badRequest(`an invitation is for one of: ${MANAGED_BOT_INVITEE_KINDS.join(', ')}`);
      if (typeof id !== 'string' || id === '' || id.length > PRINCIPAL_ID_MAX) return refusals.badRequest('principal.id must name one person');
      if (typeof label !== 'string' || label.trim() === '') return refusals.badRequest('principal.label must be a name');
      if (kind === 'machine' && !(await deps.links()).some((link) => link.environmentId === id && link.revokedAt === null)) return chatAnswer(409, 'host-not-linked', 'This computer is not linked. Link it first.');
      const { role, projects = null, expiresInHours = MANAGED_BOT_INVITE_DEFAULT_HOURS, operationId } = input;
      if (!(MANAGED_BOT_INVITED_ROLES as readonly unknown[]).includes(role)) return refusals.badRequest(`role must be one of: ${MANAGED_BOT_INVITED_ROLES.join(', ')}`);
      if (projects !== null && (!Array.isArray(projects) || !projects.every((key) => bot.projects.includes(key as string)))) return refusals.badRequest('projects must be projects the bot may work in');
      if (typeof expiresInHours !== 'number' || !Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > MANAGED_BOT_INVITE_MAX_HOURS) {
        return refusals.badRequest(`expiresInHours must be a whole number from 1 to ${MANAGED_BOT_INVITE_MAX_HOURS}`);
      }
      const keys = projects === null ? null : [...new Set(projects as string[])].sort();
      const principal: ManagedBotPrincipal = { kind: kind as ManagedBotInviteeKind, id, label: label.trim().slice(0, LABEL_MAX) };
      const operation = operationOf(operationId, ['invite', principal, role, keys, expiresInHours]);
      if (!operation) return BAD_OPERATION;
      const hostId = await deps.selfId();
      const code = `${hostId}.${randomBytes(24).toString('hex')}`;
      const outcome = insertManagedBotInvite({ id: newId('mbi_'), botId, hostId, principal, role: role as ManagedBotInvitedRole, projects: keys, code, expiresAtMs: deps.now() + expiresInHours * 3_600_000 }, operation, deps.now());
      switch (outcome.kind) {
        case 'made': return { status: outcome.replayed ? 200 : 201, body: { invite: outcome.invite, code } };
        case 'operation-reused': return refusals.operationReused;
        case 'has-access': return HAS_ACCESS;
        case 'used': return chatAnswer(409, 'invite-used', 'This invitation was used or taken back. Make a new one.');
      }
    },

    async withdraw(credential, inviteId) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      return withdrawManagedBotInvite(inviteId, deps.now()) ? { status: 200, body: { ok: true } } : chatAnswer(404, 'unknown-invite', 'This invitation was used or taken back before.');
    },

    async accept(credential, body) {
      const caller = await callerOf(credential);
      if (caller === null || caller.parentJobId !== null) return refusals.notAllowed;
      const text = objectWith(body, ['code'])?.['code'];
      const code = typeof text === 'string' ? CODE.exec(text.trim()) : null;
      if (!code) return UNKNOWN_INVITE;
      const there = await away(credential, code[1], 'POST', '/api/managed-bots/invites/accept', { code: code[0] });
      if (there) return there === UNKNOWN_BOT ? UNKNOWN_INVITE : there;
      const outcome = acceptManagedBotInvite({ code: code[0], principal: caller.principal, hostId: code[1]!, memberId: newId('mbp_'), grantId: newId('mbg_') }, deps.now());
      switch (outcome.kind) {
        case 'unknown': return UNKNOWN_INVITE;
        case 'used': return chatAnswer(409, 'invite-used', 'This code was used or taken back. Ask for a new one.');
        case 'expired': return chatAnswer(410, 'invite-expired', 'This code is too old. Ask for a new one.');
        case 'has-access': return chatAnswer(409, 'has-access', 'You can use this bot already, or your access is paused. Ask the person who runs it.');
        case 'accepted': {
          const access = accessAt(caller, outcome.member.botId);
          return access ? { status: 201, body: { bot: await sharedView(access) } } : UNKNOWN_BOT;
        }
      }
    },

    async members(credential, botId) {
      const access = accessAt(await callerOf(credential), botId);
      if (!access) return UNKNOWN_BOT;
      const isOwner = access.role === 'owner';
      const owner: ManagedBotMember = { id: 'owner', label: isOwner ? 'You' : MANAGED_BOT_OPERATOR_LABEL, role: 'owner', status: 'active', rights: MANAGED_BOT_ROLE_RIGHTS.owner, revision: 0 };
      const answer: ManagedBotMembers = {
        members: [owner, ...listManagedBotMembers(botId, deps.now()).map((member) => memberView(member, isOwner))],
        invites: isOwner ? listOpenManagedBotInvites(botId, deps.now()) : [],
      };
      return { status: 200, body: answer };
    },

    async change(credential, memberId, body) {
      if (!await mayAdminister(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['action', 'role', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: action, role, revision, operationId');
      const { action, role, revision, operationId } = input;
      let change: ManagedBotMemberChange;
      if (action === 'role') {
        if (!(MANAGED_BOT_INVITED_ROLES as readonly unknown[]).includes(role)) return refusals.badRequest(`role must be one of: ${MANAGED_BOT_INVITED_ROLES.join(', ')}`);
        change = { action, role: role as ManagedBotInvitedRole };
      } else if (action === 'pause' || action === 'resume' || action === 'revoke') change = { action };
      else return refusals.badRequest('action must be pause, resume, revoke or role');
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision you looked at');
      const operation = operationOf(operationId, [memberId, change, revision]);
      if (!operation) return BAD_OPERATION;
      const outcome = changeManagedBotMember(memberId, revision as number, change, newId('mbg_'), operation, deps.now());
      switch (outcome.kind) {
        case 'unknown': return UNKNOWN_MEMBER;
        case 'operation-reused': return refusals.operationReused;
        case 'has-access': return HAS_ACCESS;
        case 'revoked': return chatAnswer(409, 'revoked', 'This person is out. Invite them again.');
        case 'stale': return { status: 409, body: { error: 'This person was changed since you looked. Look again.', code: 'stale-revision', revision: outcome.revision } };
        case 'changed': {
          const { member } = outcome;
          if (member.status !== 'active') closeDeviceConnections(personKey(member.botId, member.principal));
          return { status: 200, body: { member: memberView(getManagedBotMember(memberId, deps.now())!, true), replayed: outcome.replayed } };
        }
      }
    },

    async start(credential, botId, body) {
      const input = objectWith(body, ['text', 'title', 'project', 'operationId', 'host']);
      if (!input) return refusals.badRequest('shared work has only these fields: text, title, project, operationId, host');
      const { host, ...request } = input;
      const there = await away(credential, host, 'POST', `/api/managed-bots/${encodeURIComponent(botId)}/shared`, request);
      if (there) return there;
      const access = accessAt(await callerOf(credential), botId);
      if (!access) return UNKNOWN_BOT;
      if (!access.rights.includes('ask')) return refusals.notAllowed;
      const { text, title, operationId, project = access.projects.length === 1 ? access.projects[0]! : null } = request;
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return BAD_OPERATION;
      if (typeof text !== 'string' || text.trim() === '') return refusals.badRequest('text must say what the bot should do');
      const opened = await chats.open(credential, botId, { kind: 'side', thread: `shared:${operationId}`, project, ...(title === undefined ? {} : { title }) });
      if (opened.status >= 300) return opened;
      const { chat } = opened.body as { chat: ManagedBotChatView };
      const covers = ({ projects }: ManagedBotMemberRecord): boolean => project === null || projects === null || projects.includes(project as string);
      const readers: ManagedBotPrincipal[] = [
        { kind: 'operator', id: await deps.selfId(), label: MANAGED_BOT_OPERATOR_LABEL },
        ...listManagedBotMembers(botId, deps.now()).filter((member) => member.status === 'active' && covers(member)).map((member) => member.principal),
      ].filter((reader) => !isSamePrincipal(reader, access.caller.principal));
      // Before the message, because whoever comes later reads only what comes after that.
      shareManagedBotChat(chat.id, botId, readers, deps.now());
      const sent = await chats.send(credential, chat.id, { text, operationId });
      return sent.status >= 300 ? sent : { status: sent.status, body: { chat, ...sent.body as object } };
    },

    async work(credential, botId, query) {
      const there = await away(credential, query.get('host'), 'GET', `/api/managed-bots/${encodeURIComponent(botId)}/shared`);
      if (there) return there;
      const access = accessAt(await callerOf(credential), botId);
      if (!access) return UNKNOWN_BOT;
      return { status: 200, body: { bot: await sharedView(access), work: await workOf(access) } satisfies SharedManagedBotWork };
    },

    async read(credential, chatId, query) {
      const before = query.get('before');
      const there = await away(credential, query.get('host'), 'GET', `/api/managed-bots/shared/${encodeURIComponent(chatId)}${before === null ? '' : `?before=${encodeURIComponent(before)}`}`);
      return there ?? chats.read(credential, chatId, query);
    },

    async subscribe(credential, botId) {
      const caller = await callerOf(credential);
      if (accessAt(caller, botId) === null) return null;
      const encoder = new TextEncoder();
      let stop: () => void = () => undefined;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          let last = '';
          let isOpen = true;
          let isLooking = false;
          const say = (event: SharedManagedBotEvent): void => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          const end = (): void => {
            if (!isOpen) return;
            stop();
            say({ type: 'ended' });
            controller.close();
          };
          const look = async (): Promise<void> => {
            if (isLooking) return;
            isLooking = true;
            try {
              const access = accessAt(caller, botId);
              if (access === null) return end();
              const now = JSON.stringify([access.rights, access.bot.revision, await workOf(access)]);
              if (now === last || !isOpen) return;
              last = now;
              say({ type: 'changed' });
            } catch (error) {
              console.error(`[managed-bot-rooms] ${error instanceof Error ? error.message : String(error)}`);
            } finally {
              isLooking = false;
            }
          };
          const timer = setInterval(() => void look(), LOOK_MS);
          const keepalive = setInterval(() => controller.enqueue(encoder.encode(': keepalive\n\n')), KEEPALIVE_MS);
          const unregister = registerDeviceConnection(personKey(botId, caller!.principal), end);
          stop = () => {
            isOpen = false;
            clearInterval(timer);
            clearInterval(keepalive);
            unregister();
          };
          void look();
        },
        cancel: () => stop(),
      });
    },
  };
}

/** A linked computer is not linked any more. Its operator is out of every bot and room here, its bots are out of the rooms, and linking it again brings nothing back. */
export function endManagedBotSharingWith(environmentId: string, nowMs: number = Date.now()): string[] {
  const principal = { kind: 'machine', id: environmentId } as const;
  const bots = endManagedBotMembersOf(principal, nowMs);
  endManagedBotRoomMembersOf(environmentId, nowMs);
  for (const botId of bots) closeDeviceConnections(personKey(botId, principal));
  return bots;
}

export function defaultManagedBotMembershipDeps(): ManagedBotMembershipDeps {
  return { now: () => Date.now(), selfId: async () => (await ensureEnvironmentIdentity()).environmentId, links: listLinks, toHost: defaultManagedBotHostRequest };
}
