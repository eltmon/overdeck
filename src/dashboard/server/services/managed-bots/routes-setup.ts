/**
 * PAN-8194: how the operator puts a bot behind a connected chat or tracker, changes that, and takes it away. See
 * docs/managed-bots/routes.md. Only the operator in person; every other credential is refused here as well as by the scope.
 *
 * Connecting makes two things in one step: the route, and for each person a grant at the bot that can ask, read and get an
 * answer. Approving is none of them and cannot be given. Somebody who may use Overdeck from that chat but is not named gets no
 * bot. In a chat only people on the list of the connection can be named, because nobody else's message reaches Overdeck.
 *
 * - `preview` says what connecting would do. It sends nothing and writes nothing.
 * - `edit` takes the access of everybody away who is not named any more, and ends the threads of a place that is not chosen any
 *   more. Another project begins new chats. Access that somebody had from elsewhere stays as it is while they are named.
 * - `switch` ends the route and makes one for the other bot with the same places and people. The chats of the earlier bot stay
 *   with it; nothing of them is told to the other one. An own Slack app belongs to the earlier bot and does not go along.
 * - `disconnect` ends the route, its threads and the grants that came with it, and stops what the bot still does for them. A
 *   route that is made again is a new one, so no earlier message is sent again.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  isManagedBotChatRoute,
  isManagedBotId,
  isManagedBotMessenger,
  isManagedBotRouteText,
  MANAGED_BOT_ROUTE_DIRECT,
  MANAGED_BOT_ROUTE_MAX_PLACES,
  MANAGED_BOT_ROUTE_MAX_REQUESTERS,
  MANAGED_BOT_ROUTE_PROVIDERS,
  type ManagedBotGrant,
  type ManagedBotPrincipal,
  type ManagedBotProfile,
  type ManagedBotRouteConnection,
  type ManagedBotRouteDeliveries,
  type ManagedBotRouteDeliveryView,
  type ManagedBotRouteFields,
  type ManagedBotRoutePlace,
  type ManagedBotRoutePreview,
  type ManagedBotRouteProvider,
  type ManagedBotRouteRequester,
  type ManagedBotRoutesOverview,
  type ManagedBotRouteView,
} from '@overdeck/contracts';

import { SLACK_CHANNEL_ID_RE, GOOGLE_CHAT_SPACE_ID_RE } from '../../../../lib/config-yaml/integrations.js';
import { insertManagedBotGrant, keepManagedBotGrant, listLiveManagedBotGrants, liveManagedBotGrant, revokeManagedBotGrant } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import {
  endManagedBotRoute,
  getManagedBotRoute,
  getManagedBotRouteThread,
  getManagedBotRouteTurn,
  insertManagedBotRoute,
  listEndedManagedBotRouteMessages,
  listManagedBotRoutes,
  type ManagedBotRouteOutcome,
  type ManagedBotRouteRecord,
  type ManagedBotRouteThreadRecord,
  type NewManagedBotRoute,
  updateManagedBotRoute,
} from '../../../../lib/overdeck/managed-bot-route-records.js';
import { listManagedBotMessengerPlaces } from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { listManagedBotRouteDeliveries, listManagedBotRouteDeliveriesOfChat, type ManagedBotRouteDeliveryRecord } from '../../../../lib/overdeck/managed-bot-route-deliveries.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, managedBotRoutePersonId, objectWith } from './authority-admission.js';
import { chatAnswer } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotRouteSetupDeps {
  now: () => number;
  /** The connections of this Overdeck. `isComplete` is false when some could not be read now. */
  connections: () => Promise<{ readonly known: readonly ManagedBotRouteConnection[]; readonly isComplete: boolean }>;
  /** The person whom the operator named. In GitHub that is a login, and the answer has the id that stays. Null: nobody. Rejects without an answer. */
  personOf: (provider: ManagedBotRouteProvider, requester: ManagedBotRouteRequester) => Promise<ManagedBotRouteRequester | null>;
  /** What a Slack user id is in this workspace. Rejects when Slack does not say. */
  identityKind: (installationId: string, id: string) => Promise<'overdeck' | 'app' | 'other'>;
  /** The place hands its messages to a conversation (`chat-ties.ts`). */
  isTied: (provider: ManagedBotRouteProvider, installationId: string, place: string) => Promise<boolean>;
  /** Takes back a message that waits, or ends the turn that works on it. */
  stopMessage: (messageId: string) => Promise<unknown>;
}

export interface ManagedBotRouteSetup {
  /** `ManagedBotRoutesOverview` */
  list(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** `ManagedBotRouteDeliveries`: what went to the threads of a route lately, or could not go. */
  deliveries(credential: DashboardCredential | null, routeId: string): Promise<ManagedBotAnswer>;
  /** The same for one chat: what its thread got, or did not get. */
  deliveriesOfChat(credential: DashboardCredential | null, chatId: string): Promise<ManagedBotAnswer>;
  /** `ManagedBotRoutePreview`, of a `ManagedBotRouteInput` without its operation id. */
  preview(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotRouteInput` */
  connect(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotRouteChange` */
  change(credential: DashboardCredential | null, routeId: string, body: unknown): Promise<ManagedBotAnswer>;
}

interface Wish {
  readonly provider: ManagedBotRouteProvider;
  readonly installationId: string;
  readonly fields: ManagedBotRouteFields;
  readonly requesters: readonly ManagedBotRouteRequester[];
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const FIELDS = ['places', 'anywhere', 'projectKey', 'identity'] as const;
const LARK_CHAT_ID = /^oc_[A-Za-z0-9]{8,64}$/;
/** As Messages names a chat: `<service>;-;<address>`, or `;+;` for a group. */
const MESSAGES_CHAT_ID = /^[A-Za-z]{2,20};[+-];[^\s;|]{1,200}$/;
/** A repository of GitHub, the key of a Linear team, and in Discord a server or `<server>/<channel>`. */
const PLACE_OF: Record<ManagedBotRouteProvider, RegExp> = {
  slack: SLACK_CHANNEL_ID_RE, 'google-chat': GOOGLE_CHAT_SPACE_ID_RE, github: /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, linear: /^[A-Z][A-Z0-9]{0,9}$/,
  telegram: /^-?\d{1,20}$/, discord: /^\d{15,20}(?:\/\d{15,20})?$/, feishu: LARK_CHAT_ID, lark: LARK_CHAT_ID, imessage: MESSAGES_CHAT_ID,
};
const SLACK_USER = /^[UW][A-Z0-9]{2,31}$/;
const RIGHTS = ['view', 'request', 'reply'] as const;

const UNKNOWN_BOT = chatAnswer(404, 'unknown-bot', 'There is no such bot.');
const UNKNOWN_ROUTE = chatAnswer(404, 'unknown-route', 'This bot is not connected here any more.');
const NOT_CONNECTED = chatAnswer(409, 'not-connected', 'This account is not connected to Overdeck now. Connect it in Settings first.');
const UNREAD = chatAnswer(503, 'connections-unread', 'Overdeck could not read which accounts are connected. Try again.');
const BAD_IDENTITY = chatAnswer(400, 'unknown-identity', 'This is not the user id of an app in this Slack workspace.');

const DELIVERIES_SHOWN = 20;
const WHAT = { answer: 'answer', file: 'file', notes: 'notes', text: 'line' } as const;
const STATE = { later: 'waiting', pending: 'waiting', sending: 'waiting', unknown: 'unknown', delivered: 'delivered', failed: 'failed', blocked: 'blocked', held: 'held' } as const;
/** The fixed words of `routes-reply.ts`, for the operator. */
const REASONS: Readonly<Record<string, string>> = {
  'not-connected': 'This account is not connected now.',
  'not-reached': 'The service was not reached.',
  'cannot-tell': 'The service did not say whether it arrived. It is not sent again without looking.',
  'gave-up': 'It could not be sent in time. The answer is in the chat.',
  expired: 'The checks did not end within a day.',
  refused: 'The service refused it. The answer is in the chat.',
  'too-large': 'The service takes no file of this size. It went nowhere else. You find it in the chat.',
  'route-off': 'The thread was ended before it was sent.',
  'bot-gone': 'The bot is archived.',
  'bot-unavailable': 'The bot is paused.',
  'no-access': 'This person may not ask the bot any more.',
  'older-head': 'The pull request had a newer commit by then.',
  'place-gone': 'The thread is not there any more, or Overdeck cannot see it.',
  'place-off': 'Work from this account is switched off in the settings.',
};

/** The name of a group or channel that the route does not list, where Overdeck has seen it. */
function placeNameOf(thread: ManagedBotRouteThreadRecord | null): string {
  if (!thread) return '';
  const { provider, installationId, place } = thread;
  if (!isManagedBotMessenger(provider)) return place;
  return listManagedBotMessengerPlaces({ provider, installationId }).find(({ id }) => id === place)?.label ?? place;
}

function deliveryOf({ id, turnId, kind, state, code, nextAtMs, createdAtMs }: ManagedBotRouteDeliveryRecord, { places }: ManagedBotRouteRecord): ManagedBotRouteDeliveryView {
  const turn = getManagedBotRouteTurn(turnId);
  const thread = turn && getManagedBotRouteThread(turn.threadId);
  return {
    id, what: WHAT[kind], state: STATE[state], reason: code === null ? null : REASONS[code] ?? null, asker: thread?.person.label ?? '', chat: thread?.chatId ?? null,
    place: turn?.subject ?? places.find((place) => place.id === thread?.place)?.label ?? (thread?.audience === 'direct' ? 'Direct message' : placeNameOf(thread)),
    at: new Date(createdAtMs).toISOString(), nextAt: nextAtMs === null || STATE[state] === 'delivered' ? null : new Date(nextAtMs).toISOString(),
  };
}

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;
const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;

/** Thrown in a transaction, so that nothing of it stays. */
class RolledBack extends Error {
  constructor(readonly outcome: ManagedBotRouteOutcome) {
    super('the other bot could not be connected');
  }
}

function named<T extends { readonly id: string; readonly label: string }>(value: unknown, max: number, isId: (id: string) => boolean, plainId = (id: string): string => id): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const list = value.map((entry) => objectWith(entry, ['id', 'label'])).map((entry) => (typeof entry?.['id'] === 'string' ? { ...entry, id: plainId(entry['id']) } : entry));
  const isRight = list.every((entry) => entry !== null && isManagedBotRouteText(entry['id']) && isId(entry['id']) && isManagedBotRouteText(entry['label']));
  return isRight && new Set(list.map((entry) => entry!['id'])).size === list.length ? list as unknown as T[] : null;
}

function fieldsFrom(input: Record<string, unknown>, provider: ManagedBotRouteProvider): ManagedBotRouteFields | ManagedBotAnswer {
  const isChat = isManagedBotChatRoute(provider);
  // GitHub does not tell names in capitals from others.
  const places = named<ManagedBotRoutePlace>(
    input['places'], MANAGED_BOT_ROUTE_MAX_PLACES, (id) => PLACE_OF[provider].test(id) || (isChat && id === MANAGED_BOT_ROUTE_DIRECT), provider === 'github' ? (id) => id.toLowerCase() : undefined,
  );
  if (!places) return refusals.badRequest(`places must hold at most ${MANAGED_BOT_ROUTE_MAX_PLACES} different places of this account: { id, label }`);
  const { anywhere, projectKey, identity } = input;
  if (typeof anywhere !== 'boolean' || (anywhere && !isChat)) return refusals.badRequest('anywhere must be true or false, and false for a tracker');
  if (!anywhere && places.length === 0) return refusals.badRequest('choose at least one place in which people can ask the bot');
  if (projectKey !== null && typeof projectKey !== 'string') return refusals.badRequest('projectKey must be a project of the bot, or null');
  if (identity !== null && (provider !== 'slack' || typeof identity !== 'string' || !SLACK_USER.test(identity))) return refusals.badRequest('identity must be the user id of a Slack app, or null');
  return { places, anywhere, projectKey, identity };
}

const requestersFrom = (value: unknown): ManagedBotRouteRequester[] | ManagedBotAnswer =>
  named<ManagedBotRouteRequester>(value, MANAGED_BOT_ROUTE_MAX_REQUESTERS, (id) => !id.includes('/') && id.length <= 100)
  ?? refusals.badRequest(`requesters must hold at most ${MANAGED_BOT_ROUTE_MAX_REQUESTERS} different people: { id, label }`);

export function setupManagedBotRoutes(admission: Pick<ManagedBotAdmission, 'identify'>, deps: ManagedBotRouteSetupDeps): ManagedBotRouteSetup {
  async function inPerson(credential: DashboardCredential | null): Promise<boolean> {
    const caller = await admission.identify({ via: 'credential', credential });
    return isPersonCredential(credential) && caller?.own?.includes('administer') === true;
  }

  /** A bot of this Overdeck. One that lives here for another computer is set up over there. */
  function botOf(id: unknown): ManagedBotProfile | null {
    return typeof id === 'string' && isManagedBotId(id) && managedBotMirrorOf(id) === null ? getManagedBot(id) : null;
  }

  const prefixOf = ({ provider, installationId }: Pick<ManagedBotRouteRecord, 'provider' | 'installationId'>): string => managedBotRoutePersonId({ provider, installationId, id: '' });
  const principalOf = (route: Pick<ManagedBotRouteRecord, 'provider' | 'installationId'>, { id, label }: ManagedBotRouteRequester): ManagedBotPrincipal => ({ kind: 'chat', id: `${prefixOf(route)}${id}`, label: label.trim() });

  /** Whom the operator named for this connection: people, and roles of Discord. Who has access only through a role is not there. */
  const grantsAt = (route: Pick<ManagedBotRouteRecord, 'provider' | 'installationId' | 'botId'>): ManagedBotGrant[] =>
    listLiveManagedBotGrants(deps.now()).filter(({ botId, principal, parentId }) => parentId === undefined && botId === route.botId && principal.kind === 'chat' && principal.id.startsWith(prefixOf(route)));

  function makeGrants(route: Pick<ManagedBotRouteRecord, 'provider' | 'installationId' | 'botId' | 'projectKey'>, requesters: readonly ManagedBotRouteRequester[]): string[] {
    return requesters.flatMap((requester) => {
      const principal = principalOf(route, requester);
      const kept = keepManagedBotGrant(route.botId, principal, deps.now());
      if (kept !== null) return [kept];
      const id = newId('mbg_');
      return insertManagedBotGrant({ id, botId: route.botId, principal, rights: RIGHTS, projects: route.projectKey === null ? [] : [route.projectKey] }, null, deps.now()) ? [id] : [];
    });
  }

  /**
   * Somebody can have a grant at the bot from elsewhere, and there is never a second one. When it does not cover this connection,
   * they could not ask although they are named, so the operator decides about it first. `own` are the grants of this route.
   */
  function grantTooSmall(route: Pick<ManagedBotRouteRecord, 'provider' | 'installationId' | 'botId' | 'projectKey'>, requesters: readonly ManagedBotRouteRequester[], own: readonly string[] = []): ManagedBotAnswer | null {
    const { botId, projectKey } = route;
    for (const requester of requesters) {
      const grant = liveManagedBotGrant(botId, principalOf(route, requester), deps.now());
      if (!grant || grant.parentId !== undefined || own.includes(grant.id)) continue;
      const isEnough = RIGHTS.every((right) => grant.rights.includes(right)) && (projectKey === null || grant.projects === null || grant.projects.includes(projectKey));
      if (!isEnough) return chatAnswer(409, 'grant-too-small', `${requester.label.trim()} may ask this bot already, but not in this project or not for an answer. Take that access away on the Bots page under Who may ask, then try again.`);
    }
    return null;
  }

  function exampleOf({ provider, identity }: Pick<ManagedBotRouteRecord, 'provider' | 'identity'>, bot: ManagedBotProfile, connection: ManagedBotRouteConnection | null): string {
    if (identity !== null) return `@${bot.name} what changed since yesterday?`;
    const app = connection?.postsAs ?? '@Overdeck';
    return isManagedBotChatRoute(provider) ? `${app} @${bot.handle} what changed since yesterday?` : `${app} bot:${bot.handle} why does this fail?`;
  }

  function viewOf(route: ManagedBotRouteRecord, connections: readonly ManagedBotRouteConnection[]): ManagedBotRouteView[] {
    const bot = getManagedBot(route.botId);
    if (!bot) return [];
    const connection = connections.find(({ provider, installationId }) => provider === route.provider && installationId === route.installationId) ?? null;
    const { grants: _grants, ...shown } = route;
    return [{
      ...shown, botName: bot.name, botHandle: bot.handle, botStatus: bot.status, hostLabel: bot.hostLabel, connection, example: exampleOf(route, bot, connection),
      requesters: grantsAt(route).filter(({ rights }) => rights.includes('request')).map(({ id, principal }) => ({ id: principal.id.slice(prefixOf(route).length), label: principal.label, grantId: id })).sort((a, b) => a.label.localeCompare(b.label)),
    }];
  }

  /** What stands against putting this bot behind this connection, whatever else is connected. */
  async function refusalOf(bot: ManagedBotProfile, { provider, installationId, fields, requesters }: Wish, connection: ManagedBotRouteConnection, routeId: string | null): Promise<ManagedBotAnswer | null> {
    if (bot.status === 'archived') return chatAnswer(409, 'bot-archived', 'This bot is archived. Restore it first.');
    if (fields.projectKey !== null && !bot.projects.includes(fields.projectKey)) return chatAnswer(409, 'project-not-allowed', 'The bot may not work on this project.');
    const { people } = connection;
    const stranger = people && requesters.find(({ id }) => !people.some((person) => person.id === id));
    if (stranger) return chatAnswer(409, 'requester-not-allowed', `${stranger.label.trim()} may not use Overdeck from this account. Allow them in Settings first.`);
    const sameName = listManagedBotRoutes({ provider, installationId }).some((route) => route.id !== routeId && route.botId !== bot.id && getManagedBot(route.botId)?.handle === bot.handle);
    if (sameName) return chatAnswer(409, 'handle-taken', `Another bot with the name @${bot.handle} is connected to this account. Rename one of them first.`);
    if (fields.identity !== null) {
      // The mention of a person must never reach a bot instead of them.
      const kind = await deps.identityKind(installationId, fields.identity).catch(() => null);
      if (kind === null) return chatAnswer(503, 'identity-unread', 'Slack did not say whose user id this is. Try again.');
      if (kind !== 'app') return BAD_IDENTITY;
    }
    for (const { id, label } of isManagedBotChatRoute(provider) ? fields.places : []) {
      if (await deps.isTied(provider, installationId, id)) return chatAnswer(409, 'place-tied', `${label} is connected to a conversation. Disconnect it there first.`);
    }
    return null;
  }

  /** The people of a wish with the ids that the provider's events will have. Somebody who has access already needs no look. */
  async function peopleOf(route: Pick<ManagedBotRouteRecord, 'provider' | 'installationId'>, requesters: readonly ManagedBotRouteRequester[], known: ReadonlySet<string>): Promise<ManagedBotRouteRequester[] | ManagedBotAnswer> {
    const people: ManagedBotRouteRequester[] = [];
    for (const requester of requesters) {
      let person: ManagedBotRouteRequester | null;
      try {
        person = known.has(principalOf(route, requester).id) ? requester : await deps.personOf(route.provider, requester);
      } catch {
        return chatAnswer(503, 'person-unread', `Overdeck could not look up ${requester.label.trim()}. Try again.`);
      }
      if (person === null) return chatAnswer(404, 'unknown-person', `There is nobody with the name ${requester.label.trim()}.`);
      if (!people.some(({ id }) => id === person.id)) people.push(person);
    }
    return people;
  }

  async function connectionOf({ provider, installationId }: Pick<Wish, 'provider' | 'installationId'>): Promise<ManagedBotRouteConnection | ManagedBotAnswer> {
    const { known, isComplete } = await deps.connections();
    return known.find((candidate) => candidate.provider === provider && candidate.installationId === installationId) ?? (isComplete ? NOT_CONNECTED : UNREAD);
  }

  function outcomeAnswer(outcome: Exclude<ManagedBotRouteOutcome, { kind: 'saved' }>): ManagedBotAnswer {
    switch (outcome.kind) {
      case 'operation-reused': return refusals.operationReused;
      case 'unknown': case 'off': return UNKNOWN_ROUTE;
      case 'stale': return { status: 409, body: { error: 'Somebody changed this since you opened it. Look at it again.', code: 'stale-version', version: outcome.version } };
      case 'taken': switch (outcome.what) {
        case 'bot': return chatAnswer(409, 'already-connected', 'This bot is connected to this account already.');
        case 'identity': return chatAnswer(409, 'identity-taken', 'Another bot has this Slack app already.');
        case 'place': return chatAnswer(409, 'place-taken', `Another bot takes the messages of ${outcome.place ?? 'this place'} already.`);
      }
    }
  }

  /** A connection that cannot be read now is missing in the answer, and the change stays. */
  async function saved(route: ManagedBotRouteRecord, status: number, replayed: boolean): Promise<ManagedBotAnswer> {
    return { status: replayed ? 200 : status, body: { route: viewOf(route, (await deps.connections()).known)[0] ?? null, replayed } };
  }

  /** What the bot still does in threads that ended. Nothing of it could go out any more. */
  async function stopWork(routeId: string): Promise<void> {
    for (const id of listEndedManagedBotRouteMessages(routeId)) await deps.stopMessage(id).catch(() => undefined);
  }

  function wishFrom(body: unknown, withOperation: boolean): (Wish & { operationId: string }) | ManagedBotAnswer {
    const input = objectWith(body, ['provider', 'installationId', 'requesters', ...FIELDS, ...(withOperation ? ['operationId'] : [])]);
    if (!input) return refusals.badRequest(`a connection has only these fields: provider, installationId, places, anywhere, projectKey, identity, requesters${withOperation ? ', operationId' : ''}`);
    const { provider, installationId, operationId = '' } = input;
    if (!(MANAGED_BOT_ROUTE_PROVIDERS as readonly unknown[]).includes(provider)) return refusals.badRequest(`provider must be one of: ${MANAGED_BOT_ROUTE_PROVIDERS.join(', ')}`);
    if (!isManagedBotRouteText(installationId) || installationId.includes('/')) return refusals.badRequest('installationId must name a connected account');
    if (withOperation && (typeof operationId !== 'string' || !OPERATION_ID.test(operationId))) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
    const fields = fieldsFrom(input, provider as ManagedBotRouteProvider);
    if (isAnswer(fields)) return fields;
    const requesters = requestersFrom(input['requesters']);
    return isAnswer(requesters) ? requesters : { provider: provider as ManagedBotRouteProvider, installationId, fields, requesters, operationId: operationId as string };
  }

  return {
    async list(credential) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const { known, isComplete } = await deps.connections();
      const routes = listManagedBotRoutes().flatMap((route) => viewOf(route, known));
      return { status: 200, body: { routes, connections: known, connectionsUnread: !isComplete } satisfies ManagedBotRoutesOverview };
    },

    async deliveries(credential, routeId) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const route = getManagedBotRoute(routeId);
      if (!route) return UNKNOWN_ROUTE;
      return { status: 200, body: { deliveries: listManagedBotRouteDeliveries(routeId, DELIVERIES_SHOWN).map((row) => deliveryOf(row, route)) } satisfies ManagedBotRouteDeliveries };
    },

    async deliveriesOfChat(credential, chatId) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const deliveries = listManagedBotRouteDeliveriesOfChat(chatId, DELIVERIES_SHOWN).flatMap((row) => {
        const route = getManagedBotRoute(row.routeId);
        return route ? [deliveryOf(row, route)] : [];
      });
      return { status: 200, body: { deliveries } satisfies ManagedBotRouteDeliveries };
    },

    async preview(credential, botId, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const bot = botOf(botId);
      if (!bot) return UNKNOWN_BOT;
      const wish = wishFrom(body, false);
      if (isAnswer(wish)) return wish;
      const connection = await connectionOf(wish);
      if (isAnswer(connection)) return connection;
      const existing = listManagedBotRoutes(wish).find((route) => route.botId === bot.id) ?? null;
      const { fields, requesters, provider } = wish;
      const refusal = await refusalOf(bot, wish, connection, existing?.id ?? null) ?? grantTooSmall({ ...wish, botId: bot.id, projectKey: fields.projectKey }, requesters, existing?.grants);
      if (refusal) return refusal;
      const places = fields.places.map(({ label }) => label).join(', ');
      const isChat = isManagedBotChatRoute(provider);
      return {
        status: 200,
        body: {
          example: exampleOf({ provider, identity: fields.identity }, bot, connection), botName: bot.name, hostLabel: bot.hostLabel, postsAs: connection.postsAs,
          lines: [
            `${bot.name} does the work on ${bot.hostLabel}${fields.projectKey === null ? '' : `, in the project ${fields.projectKey}`}.`,
            `The answer is posted in the same thread by ${connection.postsAs}.`,
            ...(isChat && fields.places.length > 0 ? [`In ${places} the bot also takes messages to Overdeck that name no bot, no issue and no project.`] : []),
            ...(fields.anywhere ? ['Everywhere else in this account people have to name it.'] : isChat ? ['It answers nowhere else in this account.'] : [`It works only for ${places}.`]),
            requesters.length === 0 ? 'Nobody can ask it yet.' : `${requesters.map(({ label }) => label.trim()).join(', ')} can ask it. Nobody of them can approve what it wants to change: you do that in Overdeck.`,
          ],
        } satisfies ManagedBotRoutePreview,
      };
    },

    async connect(credential, botId, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const bot = botOf(botId);
      if (!bot) return UNKNOWN_BOT;
      const wish = wishFrom(body, true);
      if (isAnswer(wish)) return wish;
      const connection = await connectionOf(wish);
      if (isAnswer(connection)) return connection;
      const { provider, installationId, fields, operationId } = wish;
      const refusal = await refusalOf(bot, wish, connection, null);
      if (refusal) return refusal;
      const requesters = await peopleOf(wish, wish.requesters, new Set());
      if (isAnswer(requesters)) return requesters;
      const route: NewManagedBotRoute = { id: newId('mbrt_'), botId: bot.id, hostId: bot.hostId, provider, installationId, ...fields };
      const tooSmall = grantTooSmall(route, requesters);
      if (tooSmall) return tooSmall;
      const operation = { id: operationId, fingerprint: sha256([bot.id, provider, installationId, fields, wish.requesters]) };
      const outcome = insertManagedBotRoute(route, isManagedBotChatRoute(provider), operation, deps.now(), () => makeGrants(route, requesters));
      return outcome.kind === 'saved' ? saved(outcome.route, 201, outcome.replayed) : outcomeAnswer(outcome);
    },

    async change(credential, routeId, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['version', 'operationId', 'action', 'fields', 'requesters', 'botId']);
      if (!input) return refusals.badRequest('a change has only these fields: version, operationId, action, fields, requesters, botId');
      const { version, operationId, action } = input;
      if (!Number.isInteger(version)) return refusals.badRequest('version must be the version you looked at');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const route = getManagedBotRoute(routeId);
      if (!route) return UNKNOWN_ROUTE;
      const isChat = isManagedBotChatRoute(route.provider);
      const operation = { id: operationId, fingerprint: sha256([routeId, input]) };
      const revokeAll = (ids: readonly string[]): void => { for (const id of ids) revokeManagedBotGrant(id, deps.now()); };

      if (action === 'disconnect') {
        const outcome = endManagedBotRoute(routeId, version as number, 'disconnected', operation, deps.now(), ({ grants }) => revokeAll(grants));
        if (outcome.kind !== 'saved') return outcomeAnswer(outcome);
        await stopWork(routeId);
        return saved(outcome.route, 200, outcome.replayed);
      }

      if (action === 'switch') {
        const bot = botOf(input['botId']);
        if (!bot) return UNKNOWN_BOT;
        if (bot.id === route.botId) return refusals.badRequest('botId must be another bot');
        const requesters = grantsAt(route).filter(({ rights }) => rights.includes('request')).map(({ principal }) => ({ id: principal.id.slice(prefixOf(route).length), label: principal.label }));
        if (route.state === 'active') {
          const connection = await connectionOf(route);
          if (isAnswer(connection)) return connection;
          const refusal = await refusalOf(bot, { ...route, fields: { ...route, identity: null }, requesters: [] }, connection, route.id) ?? grantTooSmall({ ...route, botId: bot.id }, requesters);
          if (refusal) return refusal;
        }
        let outcome: ManagedBotRouteOutcome;
        try {
          outcome = endManagedBotRoute(routeId, version as number, 'switched', operation, deps.now(), (before) => {
            const next: NewManagedBotRoute = { ...before, id: newId('mbrt_'), botId: bot.id, hostId: bot.hostId, identity: null };
            const made = insertManagedBotRoute(next, isChat, operation, deps.now(), () => makeGrants(next, requesters));
            if (made.kind !== 'saved') throw new RolledBack(made);
            revokeAll(before.grants);
          });
        } catch (error) {
          if (error instanceof RolledBack && error.outcome.kind !== 'saved') return outcomeAnswer(error.outcome);
          throw error;
        }
        if (outcome.kind !== 'saved') return outcomeAnswer(outcome);
        await stopWork(routeId);
        const next = listManagedBotRoutes(route).find(({ botId }) => botId === bot.id);
        return next ? saved(next, 200, outcome.replayed) : UNKNOWN_ROUTE;
      }

      if (action !== 'edit') return refusals.badRequest('action must be edit, switch or disconnect');
      const given = objectWith(input['fields'], FIELDS);
      if (!given) return refusals.badRequest(`fields has only: ${FIELDS.join(', ')}`);
      const fields = fieldsFrom(given, route.provider);
      if (isAnswer(fields)) return fields;
      const wanted = requestersFrom(input['requesters']);
      if (isAnswer(wanted)) return wanted;
      const bot = getManagedBot(route.botId);
      if (!bot) return UNKNOWN_BOT;
      const connection = await connectionOf(route);
      if (isAnswer(connection)) return connection;
      // Somebody who is not on the list of the connection any more can be kept, and their messages do not arrive.
      const known = new Set(grantsAt(route).map(({ principal }) => principal.id));
      const refusal = await refusalOf(bot, { ...route, fields, requesters: wanted.filter((requester) => !known.has(principalOf(route, requester).id)) }, connection, route.id);
      if (refusal) return refusal;
      const requesters = await peopleOf(route, wanted, known);
      if (isAnswer(requesters)) return requesters;
      const tooSmall = grantTooSmall({ ...route, projectKey: fields.projectKey }, requesters, route.grants);
      if (tooSmall) return tooSmall;
      const outcome = updateManagedBotRoute(routeId, version as number, fields, isChat, operation, deps.now(), (before) => {
        const named = new Set(requesters.map((requester) => principalOf(route, requester).id));
        const isOther = fields.projectKey !== before.projectKey;
        for (const { id, principal } of grantsAt(route)) if (!named.has(principal.id) || (isOther && before.grants.includes(id))) revokeManagedBotGrant(id, deps.now());
        const kept = before.grants.filter((id) => grantsAt(route).some((grant) => grant.id === id));
        const missing = requesters.filter((requester) => {
          const grant = liveManagedBotGrant(route.botId, principalOf(route, requester), deps.now());
          return grant === null || grant.parentId !== undefined;
        });
        return [...kept, ...makeGrants({ ...route, projectKey: fields.projectKey }, missing)];
      });
      if (outcome.kind !== 'saved') return outcomeAnswer(outcome);
      await stopWork(routeId);
      return saved(outcome.route, 200, outcome.replayed);
    },
  };
}
