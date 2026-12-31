/**
 * Which managed bots answer outside callers over A2A v1.0, and who those callers are (PAN-8206), in
 * `overdeck.db` (`served_agents`, `served_callers`). This is the only module that writes them.
 *
 * Nothing is served until the operator publishes one bot. A publication has a random id, which is its
 * address, a name and a description the operator typed for it, and the curated tags (PAN-8207) they
 * chose. The card says that and nothing else: no path, project, skill file, purpose or other bot. A tag
 * that was taken away from the bot leaves the card at the same moment.
 *
 * How far a publication reaches is part of it (`servedAt`):
 * - `loopback`: programs on this computer.
 * - `private`: also the local network, only at the exact address the operator gave.
 * - `public`: also the internet, only through a public address of Overdeck that is switched on
 *   (`mcp.public`), which verified the transport itself, and only with a confirmation of its own.
 * A request that comes in another way finds nothing, as if the bot was not published.
 *
 * A caller belongs to one publication and has one credential, of which only a hash is kept. It counts
 * only while the grant behind it (PAN-8187, principal kind `a2a`) is live, so taking that away anywhere
 * ends the credential. Unpublishing ends the address, every credential, every grant and the work behind
 * them in one transaction. Publishing again makes a new address.
 *
 * The bot may be named by its id or by one of its conversations. A conversation without a bot has no
 * grants and no boundary, so it cannot be served. No caller ever reads the named conversation.
 */
import { createHash, randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

import type { ManagedBotPrincipal, ManagedBotProfile, ServeCandidate, ServedAgent, ServedCaller, ServedReach } from '@overdeck/contracts';
import { MANAGED_BOT_JOB_RIGHTS } from '@overdeck/contracts';

import { hostnameOfHostHeader } from '../browser-request-guard.js';
import { hostReach } from '../config-yaml/gateways.js';
import type { SqliteDatabase } from '../database/driver.js';
import type { PublicIngress } from '../mcp/public-mcp.js';
import { insertManagedBotGrant, liveManagedBotGrant, managedBotAuthorityDatabase, revokeManagedBotGrant } from '../overdeck/managed-bot-authority-records.js';
import { listManagedBotChats, managedBotChatOfConversation } from '../overdeck/managed-bot-chat-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf } from '../overdeck/managed-bot-records.js';
import { catalogDatabase, parseDescription, type TagEditor, valuesOf } from './tags-catalog.js';

export const SERVED_PATH = '/a2a';
export const SERVED_CARD_PATH = '/.well-known/agent-card.json';
export const SERVED_VERSION = '1.0';
/** The credential of a caller. The prefix keeps it apart from every credential of the dashboard. */
export const SERVED_TOKEN_PREFIX = 'oda_';
export const SERVED_CALLERS_MAX = 50;
const NAME_MAX = 80;
const REACHES: readonly ServedReach[] = ['loopback', 'private', 'public'];

export type ServeErrorCode =
  | 'not-allowed' | 'unknown-bot' | 'not-a-bot' | 'other-computer' | 'archived' | 'already-published'
  | 'invalid-request' | 'invalid-address' | 'public-not-confirmed' | 'public-off'
  | 'not-published' | 'unknown-caller' | 'too-many-callers';

/** A refusal whose text is safe to show to the operator. */
export class ServeError extends Error {
  constructor(readonly code: ServeErrorCode, message: string) {
    super(message);
    this.name = 'ServeError';
  }
}

export interface ServeInput {
  /** The id of a managed bot, or `conversation:<name>` of a conversation with one. */
  target?: unknown;
  name?: unknown;
  description?: unknown;
  /** Tags the bot has now. */
  skills?: unknown;
  reach?: unknown;
  /** For `private` and `public`: the address callers use, for example `http://192.168.1.20:3011`. */
  origin?: unknown;
  /** For `public`: the operator's separate yes to the internet. */
  confirmPublic?: unknown;
}

export interface ServePublishDeps {
  now: () => number;
  /** The address of this dashboard for programs on this computer. */
  loopbackOrigin: () => string;
  /** The public addresses of this Overdeck that are switched on now. */
  publicOrigins: () => string[];
  /** Runs after something was published or unpublished, before the answer: drops what still lists it. */
  changed: () => void;
}

/** How a request reached this computer. The server derives it from the socket, never from what the caller claims. */
export interface ServedRequestFacts {
  ingress: PublicIngress | null;
  /** A program on this computer sent it, with nothing in between that forwards for somebody else. */
  local: boolean;
  /** The address of the caller, or `unknown`. */
  clientIp: string;
  host: string | undefined;
}

export interface ServedRecord {
  id: string;
  botId: string;
  name: string;
  description: string;
  reach: ServedReach;
  origin: string;
  createdAtMs: number;
}

export interface ServedCallerRecord {
  id: string;
  servedId: string;
  botId: string;
  label: string;
  /** The one project the agent may read for this caller; null when there is none. */
  project: string | null;
  createdAtMs: number;
  lastUsedAtMs: number | null;
}

interface ServedRow { id: string; bot_id: string; name: string; description: string; skills: string; reach: ServedReach; origin: string; created_at: number }
interface CallerRow { id: string; served_id: string; bot_id: string; label: string; grant_id: string; created_at: number; last_used_at: number | null }

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `served_agents` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `name` text NOT NULL, `description` text NOT NULL, `skills` text NOT NULL, `reach` text NOT NULL, `origin` text NOT NULL, `created_at` integer NOT NULL, `ended_at` integer)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `served_agents_live` ON `served_agents` (`bot_id`) WHERE `ended_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `served_callers` (`id` text PRIMARY KEY NOT NULL, `served_id` text NOT NULL, `bot_id` text NOT NULL, `label` text NOT NULL, `token_hash` text NOT NULL UNIQUE, `grant_id` text NOT NULL, `created_at` integer NOT NULL, `last_used_at` integer, `revoked_at` integer)',
  'CREATE INDEX IF NOT EXISTS `served_callers_served` ON `served_callers` (`served_id`, `created_at`)',
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();
function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');
export const servedPrincipal = ({ id, label }: Pick<ServedCallerRecord, 'id' | 'label'>): ManagedBotPrincipal => ({ kind: 'a2a', id, label });

export function requireServeOperator(operator: TagEditor | null): asserts operator is TagEditor {
  if (!operator?.administers) throw new ServeError('not-allowed', 'Only the operator can do this, from their own sign-in.');
}

function oneLine(raw: unknown, what: string, max: number): string {
  let text: string | null;
  try {
    text = parseDescription(raw);
  } catch {
    text = null;
  }
  if (text === null || text.length > max) throw new ServeError('invalid-request', `${what} must be text of 1 to ${max} characters, without a credential.`);
  return text;
}

/** The tags the bot has now, as the operator and an approved registry curated them. */
function tagsOf(bot: Pick<ManagedBotProfile, 'id' | 'hostId'>): string[] {
  const db = catalogDatabase();
  return [...new Set((['operator', 'registry'] as const).flatMap((origin) => valuesOf(db, `${bot.hostId}/${bot.id}`, origin).tags))].sort();
}

/** The bot the operator means, when it can be served here. */
function botToServe(operator: TagEditor, target: unknown): ManagedBotProfile {
  if (typeof target !== 'string' || target === '') throw new ServeError('invalid-request', 'target must be the id of a managed bot, or conversation: and the name of a conversation with one.');
  const conversation = /^conversation:(.+)$/s.exec(target)?.[1];
  const chat = conversation === undefined ? null : managedBotChatOfConversation(conversation);
  if (conversation !== undefined && chat === null) {
    throw new ServeError('not-a-bot', 'This conversation belongs to no managed bot, so nothing limits what outside callers could reach through it. Create a managed bot for this work, then publish the bot.');
  }
  const bot = getManagedBot(chat?.botId ?? target);
  if (!bot || bot.ownerId !== `operator:${operator.id}`) throw new ServeError('unknown-bot', 'There is no such managed bot.');
  if (bot.hostId !== operator.id || managedBotMirrorOf(bot.id) !== null) throw new ServeError('other-computer', `This bot runs on ${bot.hostLabel}. Publish it there.`);
  if (bot.status === 'archived') throw new ServeError('archived', 'This bot is archived. Restore it first.');
  return bot;
}

function originOf(reach: ServedReach, raw: unknown, input: ServeInput, deps: Pick<ServePublishDeps, 'loopbackOrigin' | 'publicOrigins'>): string {
  if (reach === 'loopback') {
    if (raw !== undefined && raw !== null) throw new ServeError('invalid-request', 'An agent that only this computer reaches takes no address.');
    return deps.loopbackOrigin();
  }
  let url: URL | null;
  try {
    url = typeof raw === 'string' ? new URL(raw.trim()) : null;
  } catch {
    url = null;
  }
  if (url === null || !/^https?:$/.test(url.protocol) || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new ServeError('invalid-address', 'The address must be only a scheme, a host and a port, for example http://192.168.1.20:3011.');
  }
  if (reach === 'private') {
    const host = hostReach(url.hostname);
    if (host === 'refused' || (host === 'public' && url.protocol !== 'https:' && !inTailnet(url.hostname))) {
      throw new ServeError('invalid-address', 'Use an address of the local network, or https:// with the name of this computer.');
    }
    return url.origin;
  }
  if (input.confirmPublic !== true) throw new ServeError('public-not-confirmed', 'Everybody on the internet could then find this agent. Confirm that you want it.');
  const open = deps.publicOrigins();
  if (url.protocol !== 'https:' || !open.includes(url.origin)) {
    throw new ServeError('public-off', open.length === 0
      ? 'This Overdeck has no public address that is switched on. Turn on Settings → Anywhere → Public MCP for hosted bots first.'
      : `Use a public address of this Overdeck: ${open.join(', ')}.`);
  }
  return url.origin;
}

function liveRow(id: string): ServedRow | null {
  return database().prepare('SELECT * FROM served_agents WHERE id = ? AND ended_at IS NULL').get<ServedRow>(id) ?? null;
}

/** The publication with this address, while it stands. An archived bot is not served. */
function live(id: string): (ServedRecord & { bot: ManagedBotProfile; skills: string[] }) | null {
  const row = liveRow(id);
  const bot = row && getManagedBot(row.bot_id);
  if (!row || !bot || bot.status === 'archived') return null;
  const tags = tagsOf(bot);
  const skills = (JSON.parse(row.skills) as string[]).filter((tag) => tags.includes(tag));
  return { id: row.id, botId: row.bot_id, name: row.name, description: row.description, reach: row.reach, origin: row.origin, createdAtMs: row.created_at, bot, skills };
}

/** The addresses that Tailscale gives. A provider can use them too, so they count only when the operator published on a Tailscale address. */
const TAILNET = new BlockList();
TAILNET.addSubnet('100.64.0.0', 10);
const inTailnet = (host: string): boolean => host.endsWith('.ts.net') || (isIP(host) === 4 && TAILNET.check(host));

/** Whether a publication answers a request that came in like this. */
export function reachesServed(served: Pick<ServedRecord, 'reach' | 'origin'>, { ingress, local, clientIp, host }: ServedRequestFacts, publicOrigins: readonly string[]): boolean {
  const asked = host?.trim().toLowerCase() ?? '';
  // A default port is not in the origin, and a client may still write it.
  const { protocol, host: own, hostname } = new URL(served.origin);
  const atOrigin = asked === own || asked === `${own}:${protocol === 'https:' ? 443 : 80}`;
  if (ingress !== null) return served.reach === 'public' && ingress !== 'gateway' && atOrigin && publicOrigins.includes(served.origin);
  if (local && (atOrigin || hostReach(hostnameOfHostHeader(asked)) === 'local')) return true;
  return served.reach !== 'loopback' && atOrigin && (hostReach(clientIp) === 'local' || (inTailnet(hostname) && inTailnet(clientIp)));
}

const endpointOf = ({ origin, id }: Pick<ServedRecord, 'origin' | 'id'>): string => `${origin}${SERVED_PATH}/${id}`;

/** What everybody who reaches the publication may read. Each field is written out here, so nothing gets in by accident. */
function card(id: string): Record<string, unknown> | null {
  const served = live(id);
  if (!served) return null;
  return {
    name: served.name,
    description: served.description,
    version: String(served.createdAtMs),
    supportedInterfaces: [{ url: endpointOf(served), protocolBinding: 'JSONRPC', protocolVersion: SERVED_VERSION }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: served.skills.map((tag) => ({ id: tag, name: tag, description: tag, tags: [tag] })),
  };
}

function publish(operator: TagEditor | null, input: ServeInput, deps: ServePublishDeps): string {
  requireServeOperator(operator);
  const bot = botToServe(operator, input.target);
  const { skills = [], reach = 'loopback' } = input;
  if (!REACHES.includes(reach as ServedReach)) throw new ServeError('invalid-request', `reach must be one of: ${REACHES.join(', ')}.`);
  const tags = tagsOf(bot);
  if (!Array.isArray(skills) || !skills.every((skill) => tags.includes(skill as string))) throw new ServeError('invalid-request', 'skills must be tags that the bot has now.');
  const row: ServedRow = {
    id: randomBytes(16).toString('hex'), bot_id: bot.id,
    name: oneLine(input.name ?? bot.name, 'name', NAME_MAX), description: oneLine(input.description, 'description', 500),
    skills: JSON.stringify([...new Set(skills as string[])].sort()),
    reach: reach as ServedReach, origin: originOf(reach as ServedReach, input.origin, input, deps), created_at: deps.now(),
  };
  const db = database();
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM served_agents WHERE bot_id = ? AND ended_at IS NULL').get(bot.id)) {
      throw new ServeError('already-published', 'This bot is published already. Unpublish it to change how it is published.');
    }
    db.prepare('INSERT INTO served_agents (id, bot_id, name, description, skills, reach, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.bot_id, row.name, row.description, row.skills, row.reach, row.origin, row.created_at);
  })();
  deps.changed();
  return row.id;
}

function endCaller(db: SqliteDatabase, caller: Pick<CallerRow, 'id' | 'grant_id'>, nowMs: number): void {
  db.prepare('UPDATE served_callers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowMs, caller.id);
  // Stops the open work of this caller in the same transaction. Null when the grant was taken away on its own page before.
  revokeManagedBotGrant(caller.grant_id, nowMs);
}

const openCallers = (db: SqliteDatabase, servedId: string): CallerRow[] =>
  db.prepare('SELECT * FROM served_callers WHERE served_id = ? AND revoked_at IS NULL ORDER BY created_at, id').all<CallerRow>(servedId);

/** Ends the address, its credentials and the work behind them. */
function unpublish(operator: TagEditor | null, id: string, deps: Pick<ServePublishDeps, 'now' | 'changed'>): void {
  requireServeOperator(operator);
  const db = database();
  const nowMs = deps.now();
  db.transaction(() => {
    if (db.prepare('UPDATE served_agents SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(nowMs, id).changes !== 1) {
      throw new ServeError('not-published', 'This agent is not published any more.');
    }
    for (const caller of openCallers(db, id)) endCaller(db, caller, nowMs);
  })();
  deps.changed();
}

/**
 * Lets one outside caller ask one published agent. `token` is in this answer only. A request over A2A cannot say which
 * project it is about, so a caller has at most one, and somebody who needs two gets two credentials.
 */
function addCaller(operator: TagEditor | null, servedId: string, input: { label?: unknown; project?: unknown }, deps: Pick<ServePublishDeps, 'now'>): { id: string; token: string } {
  requireServeOperator(operator);
  const label = oneLine(input.label, 'label', NAME_MAX);
  const { project = null } = input;
  const db = database();
  const nowMs = deps.now();
  const caller = { id: `sc_${randomBytes(12).toString('hex')}`, label };
  const token = `${SERVED_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  db.transaction(() => {
    const served = live(servedId);
    if (!served) throw new ServeError('not-published', 'This agent is not published any more.');
    if (project !== null && !served.bot.projects.includes(project as string)) throw new ServeError('invalid-request', 'project must be a project the bot may work in.');
    if (openCallers(db, servedId).length >= SERVED_CALLERS_MAX) throw new ServeError('too-many-callers', `An agent has at most ${SERVED_CALLERS_MAX} callers. Take one away first.`);
    const grantId = `mbg_${randomBytes(16).toString('hex')}`;
    // An empty list, not null: null would mean every project of the bot.
    insertManagedBotGrant({ id: grantId, botId: served.botId, principal: servedPrincipal(caller), rights: [...MANAGED_BOT_JOB_RIGHTS], projects: project === null ? [] : [project as string] }, null, nowMs);
    db.prepare('INSERT INTO served_callers (id, served_id, bot_id, label, token_hash, grant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(caller.id, servedId, served.botId, label, hashOf(token), grantId, nowMs);
  })();
  return { id: caller.id, token };
}

function revokeCaller(operator: TagEditor | null, callerId: string, deps: Pick<ServePublishDeps, 'now'>): void {
  requireServeOperator(operator);
  const db = database();
  db.transaction(() => {
    const row = db.prepare('SELECT * FROM served_callers WHERE id = ? AND revoked_at IS NULL').get<CallerRow>(callerId);
    if (!row) throw new ServeError('unknown-caller', 'This caller has no access any more.');
    endCaller(db, row, deps.now());
  })();
}

/** The caller, while it may ask its agent. */
function counting(row: CallerRow, nowMs: number): ServedCallerRecord | null {
  const grant = liveRow(row.served_id) && liveManagedBotGrant(row.bot_id, { kind: 'a2a', id: row.id }, nowMs);
  if (!grant?.rights.includes('request')) return null;
  return { id: row.id, servedId: row.served_id, botId: row.bot_id, label: row.label, project: grant.projects?.[0] ?? null, createdAtMs: row.created_at, lastUsedAtMs: row.last_used_at };
}

/** Whose credential this is, while it counts. It says nothing about which agent was asked. */
function callerOf(token: string | null, nowMs: number): ServedCallerRecord | null {
  if (token === null || !token.startsWith(SERVED_TOKEN_PREFIX)) return null;
  // The lookup is by a hash of 256 random bits, so its timing says nothing about a token.
  const row = database().prepare('SELECT * FROM served_callers WHERE token_hash = ? AND revoked_at IS NULL').get<CallerRow>(hashOf(token));
  return row ? counting(row, nowMs) : null;
}

function noteUse(callerId: string, nowMs: number): void {
  database().prepare('UPDATE served_callers SET last_used_at = ? WHERE id = ?').run(nowMs, callerId);
}

function callersOf(servedId: string, nowMs: number): ServedCaller[] {
  return openCallers(database(), servedId).flatMap((row) => counting(row, nowMs) ?? []).map((caller) => {
    const { id, label, project, createdAtMs, lastUsedAtMs } = caller;
    // The chat with the newest message comes first.
    const conversation = listManagedBotChats(servedPrincipal(caller)).find((chat) => chat.conversation !== null)?.conversation ?? null;
    return { id, label, project, createdAt: iso(createdAtMs), lastUsedAt: lastUsedAtMs === null ? null : iso(lastUsedAtMs), conversation };
  });
}

/** Everything the operator sees and can publish. */
function view(operator: TagEditor | null, deps: Pick<ServePublishDeps, 'now' | 'publicOrigins'>): { served: ServedAgent[]; candidates: ServeCandidate[]; projects: Record<string, string[]>; publicOrigins: string[] } {
  requireServeOperator(operator);
  const publicOrigins = deps.publicOrigins();
  const own = listManagedBots().filter((bot) => bot.hostId === operator.id && bot.ownerId === `operator:${operator.id}` && bot.status !== 'archived');
  const rows = database().prepare('SELECT id FROM served_agents WHERE ended_at IS NULL ORDER BY created_at, id').all<{ id: string }>();
  const served = rows.flatMap(({ id }): ServedAgent[] => {
    const found = live(id);
    if (!found) return [];
    const { bot, botId, name, description, skills, reach } = found;
    const endpoint = endpointOf(found);
    const unavailable = bot.status === 'paused' ? 'The bot is paused. Callers get no answer until you resume it.'
      : reach === 'public' && !publicOrigins.includes(found.origin) ? 'The public address is switched off, so only programs on this computer reach it.' : null;
    return [{ id, botId, botName: bot.name, name, description, skills, reach, endpoint, cardUrl: `${endpoint}${SERVED_CARD_PATH}`, createdAt: iso(found.createdAtMs), unavailable, callers: callersOf(id, deps.now()) }];
  });
  const published = new Set(served.map(({ botId }) => botId));
  return {
    served, publicOrigins,
    candidates: own.filter(({ id }) => !published.has(id)).map((bot) => ({ botId: bot.id, name: bot.name, tags: tagsOf(bot) })),
    projects: Object.fromEntries(own.map(({ id, projects }) => [id, projects])),
  };
}

/** The conversations of bots that are published now, for the Agents Directory. */
function servedConversations(names: readonly string[]): Set<string> {
  const bots = new Set(database().prepare('SELECT bot_id FROM served_agents WHERE ended_at IS NULL').all<{ bot_id: string }>().map(({ bot_id: id }) => id));
  return new Set(bots.size === 0 ? [] : names.filter((name) => bots.has(managedBotChatOfConversation(name)?.botId ?? '')));
}

export const publishServe = { publish, unpublish, addCaller, revokeCaller, callerOf, noteUse, card, live, view, servedConversations };
