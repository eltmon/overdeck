/**
 * PAN-8186 WI-2: the one directory of bots that the browser, `pan bot` and the MCP tool `list_bots`
 * read, and the door for changes to managed bots.
 *
 * It lists managed bots (`identity-profiles.ts`) and connected bots (external MCP clients that
 * signed in), each tagged with its kind. Every caller with `read:state` gets the same ids, with one
 * exception: a connected bot sees no other connected bot, because their client ids are not its
 * business. A teammate's credential gets nothing.
 *
 * Changes take a root credential only: the operator's browser session or the CLI's internal token.
 * An access token, a paired device, a linked computer and an agent token are refused whatever their
 * scopes, until a policy grants narrower rights. This directory changes no connected bot.
 *
 * A name is never guessed: when it matches more than one bot, the answer is 409 `ambiguous-bot` with
 * the candidates and the id of each.
 */
import {
  type BotDirectory,
  type BotDirectoryCandidate,
  type BotDirectoryEntry,
  type ConnectedBotEntry,
  knownMcpClient,
  type ManagedBotAvailability,
  type ManagedBotEntry,
  type ManagedBotErrorCode,
  type ManagedBotProfile,
  managedBotQualifiedId,
} from '@overdeck/contracts';

import { listLinks } from '../../../../lib/anywhere/link-store.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { mcpOAuthService, type SignInView } from '../../../../lib/mcp/oauth-service.js';
import { countLiveForBot } from '../../../../lib/overdeck/bot-task-records.js';
import { listManagedBots } from '../../../../lib/overdeck/managed-bot-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { currentLinkSupervisor } from '../anywhere-boot.js';
import { connectingStatusSource } from '../machine-link-service.js';
import { type ManagedBotIdentity, type ManagedBotResult, type ManagedBotSaved, profilesManagedBotIdentity } from './identity-profiles.js';

export interface ManagedBotAnswer {
  status: number;
  body: unknown;
}

export interface ManagedBotDirectoryDeps {
  profiles: ManagedBotIdentity;
  selfId: () => Promise<string>;
  links: () => Promise<ReadonlyArray<{ id: string; environmentId: string; label: string; revokedAt: string | null }>>;
  linkState: (linkId: string) => string;
  listSignIns: () => Promise<SignInView[]>;
}

export interface ManagedBotDirectory {
  list(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** The one bot `bot` names: an id, `@handle`, handle or name, optionally after `<computer>/`. */
  find(credential: DashboardCredential | null, bot: string, managedOnly: boolean): Promise<ManagedBotAnswer>;
  preview(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  create(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  edit(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
  setState(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
}

const OPERATOR_ONLY: ManagedBotAnswer = { status: 403, body: { error: 'only the operator of this Overdeck can change managed bots', code: 'operator-only' } };
const NOT_A_READER: ManagedBotAnswer = { status: 403, body: { error: 'this credential cannot read the bots', code: 'reader-not-allowed' } };
const STATE_ACTIONS = ['pause', 'resume', 'archive', 'restore', 'items-off', 'items-on'] as const;

const isOperator = (credential: DashboardCredential | null): boolean => credential?.kind === 'root-session' || credential?.kind === 'internal-token';
const mayRead = (credential: DashboardCredential | null): boolean => credential !== null && credential.kind !== 'member';

function statusOf(code: ManagedBotErrorCode): number {
  if (code === 'unknown-bot') return 404;
  return code === 'invalid-field' || code === 'invalid-request' ? 400 : 409;
}

function failure(result: Extract<ManagedBotResult<object>, { ok: false }>): ManagedBotAnswer {
  const { ok: _ok, ...body } = result;
  return { status: statusOf(result.code), body };
}

function objectOf(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

/** One entry per client; the sign-in that was used last speaks for it. */
function connectedBots(signIns: readonly SignInView[]): ConnectedBotEntry[] {
  const byClient = new Map<string, SignInView>();
  for (const signIn of signIns) {
    const seen = byClient.get(signIn.clientId);
    if (!seen || (signIn.lastUsedAt ?? signIn.createdAt) > (seen.lastUsedAt ?? seen.createdAt)) byClient.set(signIn.clientId, signIn);
  }
  return [...byClient.values()].map((signIn) => ({
    kind: 'connected',
    id: signIn.clientId,
    name: signIn.clientName,
    product: knownMcpClient(signIn.clientName)?.product ?? null,
    level: signIn.level,
    lastUsedAt: signIn.lastUsedAt,
  }));
}

function candidateOf(entry: BotDirectoryEntry): BotDirectoryCandidate {
  return entry.kind === 'managed'
    ? { kind: 'managed', id: entry.id, name: entry.name, handle: entry.handle, host: entry.hostLabel, status: entry.status }
    : { kind: 'connected', id: entry.id, name: entry.name, handle: null, host: null, status: null };
}

/** The entries `bot` names. An id names one bot; every other text matches handles and names alike. */
function matching(entries: readonly BotDirectoryEntry[], bot: string): BotDirectoryEntry[] {
  const wanted = bot.trim().toLowerCase();
  const byId = entries.filter((entry) => entry.id === wanted || (entry.kind === 'managed' && entry.qualifiedId === wanted));
  if (byId.length > 0) return byId;
  const named = (entry: BotDirectoryEntry, text: string): boolean => {
    if (text.startsWith('@')) return entry.kind === 'managed' && `@${entry.handle}` === text;
    return entry.name.toLowerCase() === text
      || (entry.kind === 'managed' ? entry.handle === text : entry.product?.toLowerCase() === text);
  };
  const plain = entries.filter((entry) => named(entry, wanted));
  const slash = wanted.indexOf('/');
  if (plain.length > 0 || slash < 1) return plain;
  const [host, text] = [wanted.slice(0, slash), wanted.slice(slash + 1)];
  return entries.filter((entry) => entry.kind === 'managed'
    && (entry.hostId === host || entry.hostLabel.toLowerCase() === host)
    && (entry.id === text || named(entry, text)));
}

/** Whether the computer of a bot can be reached now. `link` is the live link to it. */
export function managedBotHostAvailability(hostId: string, selfId: string, link: { readonly id: string } | undefined, linkState: ManagedBotDirectoryDeps['linkState']): ManagedBotAvailability {
  if (hostId === selfId) return 'available';
  if (!link) return 'not-linked';
  const state = linkState(link.id);
  return state === 'online' ? 'available' : state === 'connecting' ? 'connecting' : 'unavailable';
}

export function directoryManagedBotIdentity(deps: ManagedBotDirectoryDeps = defaultManagedBotDirectoryDeps()): ManagedBotDirectory {
  async function managedEntries(bots: readonly ManagedBotProfile[]): Promise<ManagedBotEntry[]> {
    const [selfId, links] = await Promise.all([deps.selfId(), deps.links()]);
    return bots.map((bot) => {
      const link = links.find((candidate) => candidate.environmentId === bot.hostId && candidate.revokedAt === null);
      return {
        ...bot,
        kind: 'managed',
        qualifiedId: managedBotQualifiedId(bot),
        hostLabel: link?.label ?? bot.hostLabel,
        availability: managedBotHostAvailability(bot.hostId, selfId, link, deps.linkState),
        inFlight: countLiveForBot(bot.id),
      };
    });
  }

  async function entriesFor(credential: DashboardCredential): Promise<BotDirectoryEntry[]> {
    const [managed, signIns] = await Promise.all([managedEntries(listManagedBots()), deps.listSignIns()]);
    const own = credential.kind === 'token' ? credential.oauthClientId : undefined;
    return [...managed, ...connectedBots(own === undefined ? signIns : signIns.filter((signIn) => signIn.clientId === own))];
  }

  async function answerSaved(result: ManagedBotSaved, status: number): Promise<ManagedBotAnswer> {
    if (!result.ok) return failure(result);
    const [bot] = await managedEntries([result.bot]);
    return { status, body: { bot, replayed: result.replayed } };
  }

  return {
    async list(credential) {
      if (credential === null || !mayRead(credential)) return NOT_A_READER;
      return { status: 200, body: { bots: await entriesFor(credential), mayManage: isOperator(credential) } satisfies BotDirectory };
    },

    async find(credential, bot, managedOnly) {
      if (credential === null || !mayRead(credential)) return NOT_A_READER;
      if (bot.trim() === '') return { status: 400, body: { error: 'name a bot', code: 'invalid-request' } };
      const entries = (await entriesFor(credential)).filter((entry) => !managedOnly || entry.kind === 'managed');
      const found = matching(entries, bot);
      if (found.length === 1) return { status: 200, body: { bot: found[0] } };
      return found.length === 0
        ? { status: 404, body: { error: managedOnly ? 'no managed bot has this name or id' : 'no bot has this name or id', code: 'unknown-bot' } }
        : { status: 409, body: { error: 'more than one bot has this name; pass an id', code: 'ambiguous-bot', candidates: found.map(candidateOf) } };
    },

    async preview(credential, body) {
      if (!isOperator(credential)) return OPERATOR_ONLY;
      const result = await deps.profiles.preview(objectOf(body)['bot']);
      return result.ok ? { status: 200, body: { preview: result.preview } } : failure(result);
    },

    async create(credential, body) {
      if (!isOperator(credential)) return OPERATOR_ONLY;
      const { bot, operationId } = objectOf(body);
      const result = await deps.profiles.create(bot, operationId);
      return answerSaved(result, result.ok && result.replayed ? 200 : 201);
    },

    async edit(credential, id, body) {
      if (!isOperator(credential)) return OPERATOR_ONLY;
      const { changes, revision, operationId } = objectOf(body);
      return answerSaved(await deps.profiles.edit(id, revision, changes, operationId), 200);
    },

    async setState(credential, id, body) {
      if (!isOperator(credential)) return OPERATOR_ONLY;
      const { action, revision, operationId } = objectOf(body);
      const known = STATE_ACTIONS.find((candidate) => candidate === action);
      if (!known) return { status: 400, body: { error: `action must be one of ${STATE_ACTIONS.join(', ')}`, code: 'invalid-request' } };
      return answerSaved(await deps.profiles.setState(id, revision, known, operationId), 200);
    },
  };
}

export function defaultManagedBotDirectoryDeps(): ManagedBotDirectoryDeps {
  return {
    profiles: profilesManagedBotIdentity(),
    selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
    links: listLinks,
    linkState: (linkId) => (currentLinkSupervisor() ?? connectingStatusSource).status(linkId).state,
    listSignIns: () => mcpOAuthService.listSignIns(),
  };
}
