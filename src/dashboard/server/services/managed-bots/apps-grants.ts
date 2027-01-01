/**
 * PAN-8197: the accounts of outside services that the operator connects for one managed bot and one project. See docs/managed-bots/apps.md.
 *
 * - Only the operator in person connects, widens, tests and disconnects. A bot can ask for an account (`app.connect`, a step of
 *   the broker), and a yes to that gives it nothing: the operator signs in on the page of the service, and allows each tool.
 * - A connection belongs to one bot. `sources` gives its tools to `memory-abilities.ts` for that bot and project only, and there each
 *   operation is allowed, checked and called like that of any other MCP server: through the broker and the one policy for writes.
 * - What reaches more than before is a new account for the grants, so nothing that was allowed covers it.
 * - Disconnecting ends the connection and its grants and the steps that wait, in this order and before anything can fail. Then the
 *   sign-in is deleted here, and there as far as the service lets Overdeck. A repeat with the same operation does again what failed.
 *
 * A credential is in no answer, record, receipt and log line. What a service answers is never logged.
 */
import { createHash } from 'node:crypto';

import {
  MANAGED_BOT_APP_KINDS, type ManagedBotApp, type ManagedBotAppAnswer, type ManagedBotAppKind, type ManagedBotAppsView, type ManagedBotProfile,
} from '@overdeck/contracts';

import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { hostServers } from '../../../../lib/mcp/host-servers.js';
import { callRemoteTool, listRemoteTools } from '../../../../lib/mcp/remote-tools.js';
import { listManagedBotToolGrants, MANAGED_BOT_TOOL_CALL, managedBotAccountOf, type ManagedBotToolGrantRecord, revokeManagedBotToolGrant } from '../../../../lib/overdeck/managed-bot-ability-records.js';
import {
  changeManagedBotApp, getManagedBotApp, insertManagedBotApp, listManagedBotApps, listManagedBotAppTriggers, type ManagedBotAppOutcome, managedBotAppOfAccount, managedBotAppOfTrigger, type ManagedBotAppRecord, noteManagedBotApp,
} from '../../../../lib/overdeck/managed-bot-app-records.js';
import { type ManagedBotAppSecrets, readAppSecret, readComposioKey, readGoogleClient, removeAppSecret, writeAppSecret } from '../../../../lib/overdeck/managed-bot-app-secrets.js';
import { endWaitingManagedBotEffects, managedBotEffectUses } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { triggerFunnelBaseUrl } from '../../../../lib/triggers/setup.js';
import { createTrigger, listTriggers, removeTrigger, setTriggerSigningSecret } from '../../../../lib/triggers/store.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { getTrustedOrigins } from '../../routes/origin-validation.js';
import { ComposioClient, ComposioError, readComposioEvent } from './apps-composio.js';
import type { AppPatch, ManagedBotAppProvider } from './apps-provider.js';
import { googleManagedBotApps } from './apps-google.js';
import { composioAppProvider, hostAppProvider } from './apps-providers.js';
import type { ManagedBotToolSource } from './apps-source.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotEffectExecutor } from './authority-effects.js';
import { currentManagedBotEvents, type ManagedBotAppEventDoor, type ManagedBotIncomingEvent } from './automation-event-port.js';
import { chatAnswer as answer } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotAppsDeps {
  now: () => number;
  selfId: () => Promise<string>;
  fetch: typeof fetch;
  providers: readonly ManagedBotAppProvider[];
  hostServers: typeof hostServers;
  /** `https://…` at which an outside service reaches the hooks of this Overdeck, or null. */
  publicBase: () => string | null;
  /** Hands an event to the rules; null while nobody runs them. */
  receive: (event: ManagedBotIncomingEvent) => Promise<{ readonly runs: number } | null>;
  /** Tells the operator that the accounts of a bot have changed. */
  notify: (message: string) => void;
  /** Looks for what starts rules, at the services that send nothing themselves. */
  beat: () => Promise<void>;
}

export interface ManagedBotApps {
  /** `ManagedBotAppsView` */
  view(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  /** `ManagedBotAppProviderInput` */
  provider(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotAppInput` → `ManagedBotAppAnswer` */
  connect(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotAppChange` → `ManagedBotAppAnswer` */
  change(credential: DashboardCredential | null, appId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The connected accounts of this bot for this project. */
  sources(botId: string, projectKey: string): Promise<readonly ManagedBotToolSource[]>;
  /** An event of Composio, after its signature was right. */
  receiveEvent: ManagedBotAppEventDoor;
  /** One look for new mail and coming meetings, on the beat of the schedules. */
  beat(): Promise<void>;
  /** `app.connect`: a bot asks for an account. */
  readonly askExecutor: ManagedBotEffectExecutor;
}

/** The action of the broker with which a bot asks for an account. Its resource is `<kind>:<access>`. */
export const MANAGED_BOT_APP_CONNECT = 'app.connect';

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const ACCESS = /^[\w.-]{1,64}$/;
const WHY_MAX = 500;
const USES_MS = 30 * 86_400_000;
const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const UNKNOWN = answer(404, 'unknown-app', 'This account is not connected any more.');
const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const OTHER_COMPUTER = answer(409, 'other-computer', 'This bot runs on another computer. Connect its accounts in the Overdeck there.');
const BAD_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
const isOperationId = (value: unknown): value is string => typeof value === 'string' && OPERATION_ID.test(value);

export function grantsManagedBotApps(admission: Pick<ManagedBotAdmission, 'identify'>, deps: ManagedBotAppsDeps = defaultManagedBotAppsDeps()): ManagedBotApps {
  const providerOf = (kind: unknown): ManagedBotAppProvider | null => deps.providers.find((provider) => provider.kind === kind) ?? null;

  async function operator(credential: DashboardCredential | null): Promise<ManagedBotCaller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    return caller?.own?.includes('administer') ? caller : null;
  }

  async function botAt(botId: string): Promise<{ refused: ManagedBotAnswer } | { bot: ManagedBotProfile }> {
    const bot = managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
    if (!bot) return { refused: UNKNOWN_BOT };
    if (bot.hostId !== await deps.selfId()) return { refused: OTHER_COMPUTER };
    return bot.status === 'archived' ? { refused: refusals.blocked('bot-unavailable') } : { bot };
  }

  const grantsOf = (app: Pick<ManagedBotAppRecord, 'id' | 'botId'>): ManagedBotToolGrantRecord[] => listManagedBotToolGrants(app.botId).filter(({ accountId }) => managedBotAppOfAccount(accountId) === app.id);

  /** With the tools that count for the account and the reach as they are now. What was allowed for others is in the list of all tools, as blocked. */
  async function shown(app: ManagedBotAppRecord, provider: ManagedBotAppProvider): Promise<ManagedBotApp> {
    const source = await provider.source(app);
    const account = source && managedBotAccountOf(source, source.accountKey);
    return {
      id: app.id, botId: app.botId, projectKey: app.projectKey, kind: app.kind, access: app.access, title: provider.title(app.access), account: app.account,
      host: provider.host(app), scopes: provider.scopes(app.access), state: app.state, limits: app.limits, version: app.version, note: app.note,
      tools: grantsOf(app).filter(({ accountId }) => accountId === account?.id).map(({ id, operation, asks }) => {
        const { uses, lastAtMs } = managedBotEffectUses(MANAGED_BOT_TOOL_CALL, id, deps.now() - USES_MS);
        return { id, operation, asks, uses, lastUsedAt: lastAtMs === null ? null : new Date(lastAtMs).toISOString() };
      }),
      connectedAt: app.connectedAtMs === null ? null : new Date(app.connectedAtMs).toISOString(),
    };
  }

  const done = async (status: number, app: ManagedBotAppRecord, provider: ManagedBotAppProvider, more: Partial<Pick<ManagedBotAppAnswer, 'url' | 'said'>> = {}): Promise<ManagedBotAnswer> => {
    const body: ManagedBotAppAnswer = { app: await shown(app, provider), url: null, said: null, ...more };
    return { status, body };
  };

  function refusalOf(outcome: Exclude<ManagedBotAppOutcome, { kind: 'saved' }>): ManagedBotAnswer {
    switch (outcome.kind) {
      case 'operation-reused': return refusals.operationReused;
      case 'unknown': return UNKNOWN;
      case 'exists': return answer(409, 'app-exists', 'The bot has this connection already.');
      case 'stale': return { status: 409, body: { error: 'This account was changed meanwhile. Look at it again.', code: 'stale-version', version: outcome.version } };
    }
  }

  const textOf = (app: ManagedBotAppRecord, provider: ManagedBotAppProvider): string => `${provider.title(app.access)} for ${getManagedBot(app.botId)?.name ?? 'a bot'} in ${app.projectKey}`;

  /** Stores a finished sign-in. */
  async function connected(app: ManagedBotAppRecord, provider: ManagedBotAppProvider, patch: AppPatch, operationId: string, caller: ManagedBotCaller): Promise<ManagedBotAnswer> {
    const outcome = changeManagedBotApp(app.id, app.version, 'app-connected', { ...patch, state: 'connected', connectedAtMs: deps.now() }, { id: `${operationId}:in`.slice(-100), fingerprint: sha256([app.id, 'connected']) }, caller.principal, deps.now());
    if (outcome.kind !== 'saved') {
      // It was disconnected while the person was at the service, and so its sign-in goes too.
      if (outcome.kind === 'unknown') await provider.forget(app);
      return refusalOf(outcome);
    }
    if (!outcome.replayed) deps.notify(`Connected ${textOf(outcome.app, provider)}. The bot can use nothing of it until you allow a tool.`);
    return done(200, outcome.app, provider, { said: patch.note ?? null });
  }

  async function beginSignIn(app: ManagedBotAppRecord, provider: ManagedBotAppProvider, operationId: string, caller: ManagedBotCaller, status: number): Promise<ManagedBotAnswer> {
    const begun = await provider.signIn(app);
    if ('refused' in begun) return begun.refused;
    // The sign-in can take a while, and somebody can have ended the connection meanwhile.
    const now = getManagedBotApp(app.id);
    if (!now) return UNKNOWN;
    return 'done' in begun ? connected(now, provider, begun.done, operationId, caller) : done(status, now, provider, { url: begun.url });
  }

  async function disconnect(app: ManagedBotAppRecord, provider: ManagedBotAppProvider, caller: ManagedBotCaller, isFirst: boolean): Promise<ManagedBotAnswer> {
    const grants = grantsOf(app);
    for (const { id } of grants) revokeManagedBotToolGrant(id, caller.principal, deps.now());
    endWaitingManagedBotEffects(MANAGED_BOT_TOOL_CALL, grants.map(({ id }) => id), 'tool-not-allowed', deps.now());
    const said = await provider.forget(app);
    if (isFirst) deps.notify(`Disconnected ${textOf(app, provider)}.`);
    return done(200, app, provider, { said });
  }

  const areEventsHeard = async (secret: ManagedBotAppSecrets['composio'] | null): Promise<boolean> => secret?.events !== undefined && (await listTriggers()).some(({ id }) => id === secret.events!.trigger);

  async function composioEvents(wanted: boolean): Promise<ManagedBotAnswer> {
    const secret = await readAppSecret('composio');
    if (!secret) return answer(409, 'no-key', 'Save the API key of your Composio project first.');
    if (wanted ? await areEventsHeard(secret) : secret.events === undefined) return { status: 200, body: { status: wanted ? 'on' : 'off' } };
    const client = new ComposioClient(secret.apiKey, deps.fetch);
    try {
      // Also before a new one, when somebody took the trigger away under Settings: the webhook would lead to nothing.
      if (secret.events !== undefined) {
        await client.unsubscribe(secret.events.subscription).catch((error: unknown) => {
          if (!(error instanceof ComposioError && error.code === 'missing')) throw error;
        });
        await removeTrigger(secret.events.trigger);
        await writeAppSecret('composio', { apiKey: secret.apiKey });
      }
      if (!wanted) return { status: 200, body: { status: 'off' } };
      const base = deps.publicBase();
      if (base === null) return answer(409, 'not-reachable', 'Composio cannot reach this Overdeck. Give it a public address for webhooks first: `pan triggers` shows the command for Tailscale Funnel.');
      const { trigger, hookPath } = await createTrigger({ name: 'Composio events', target: { kind: 'bot-apps' }, verify: 'composio' });
      let subscription: string | null = null;
      try {
        const { id, secret: signing } = await client.subscribe(`${base}${hookPath}`);
        subscription = id;
        await setTriggerSigningSecret(trigger.id, signing);
        await writeAppSecret('composio', { apiKey: secret.apiKey, events: { subscription: id, trigger: trigger.id } });
      } catch (error) {
        // A webhook that is left there would stand in the way of the next try.
        if (subscription !== null) await client.unsubscribe(subscription).catch(() => undefined);
        await removeTrigger(trigger.id);
        throw error;
      }
      return { status: 200, body: { status: 'on' } };
    } catch (error) {
      if (!(error instanceof ComposioError)) throw error;
      return error.code === 'refused'
        ? answer(409, 'webhook-taken', 'Composio refused the webhook. A project has only one: if another program uses it, make a project of its own for Overdeck.')
        : answer(503, 'service-offline', 'Composio did not take the change. Try again.');
    }
  }

  return {
    async view(credential, botId) {
      if (!await operator(credential)) return refusals.operatorInPerson;
      const at = await botAt(botId);
      if ('refused' in at && at.refused.status === 404) return at.refused;
      const mayConnect = 'bot' in at;
      const [google, composio, host] = await Promise.all([readAppSecret('google'), readAppSecret('composio'), mayConnect ? deps.hostServers() : { servers: [], problems: [] }]);
      const body: ManagedBotAppsView = {
        apps: await Promise.all(listManagedBotApps(botId).flatMap((app) => {
          const provider = providerOf(app.kind);
          return provider ? [shown(app, provider)] : [];
        })),
        projects: mayConnect ? at.bot.projects : [],
        providers: { google: { saved: google !== null }, composio: { saved: composio !== null, events: await areEventsHeard(composio), reachable: deps.publicBase() !== null } },
        hostServers: host.servers.map(({ name, kind, target }) => ({ name, kind, target })), problems: host.problems, mayConnect,
      };
      return { status: 200, body };
    },

    async provider(credential, body) {
      if (!await operator(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['provider', 'clientId', 'clientSecret', 'apiKey', 'events', 'remove']) ?? {};
      const { provider } = input;
      if (provider !== 'google' && provider !== 'composio') return refusals.badRequest('provider must be google or composio');
      if (input['remove'] === true) {
        if (provider === 'composio') {
          const off = await composioEvents(false);
          if (off.status === 503) return off;
        }
        await removeAppSecret(provider);
        return { status: 200, body: { status: 'removed' } };
      }
      if (provider === 'google') {
        const client = readGoogleClient(input['clientId'], input['clientSecret']);
        if (!client) return answer(400, 'bad-client', 'This is not the client ID and client secret of a Google OAuth client. Copy both again from the Google Cloud console.');
        const before = await readAppSecret('google');
        await writeAppSecret('google', client);
        // A sign-in works only with the client it was made with.
        if (before && before.clientId !== client.clientId) for (const app of listManagedBotApps()) if (app.kind === 'google' && app.state === 'connected') noteManagedBotApp(app.id, { state: 'signed-out' });
        return { status: 200, body: { status: 'saved' } };
      }
      if (typeof input['events'] === 'boolean') return composioEvents(input['events']);
      const apiKey = readComposioKey(input['apiKey']);
      if (!apiKey) return answer(400, 'bad-key', 'This is not the API key of a Composio project. Copy the whole project key.');
      try {
        await new ComposioClient(apiKey, deps.fetch).check();
      } catch (error) {
        if (!(error instanceof ComposioError)) throw error;
        return error.code === 'signed-out' ? answer(400, 'key-refused', 'Composio does not accept this key. Copy it again.') : answer(503, 'service-offline', 'Composio could not be reached. Try again.');
      }
      await writeAppSecret('composio', { ...await readAppSecret('composio'), apiKey });
      return { status: 200, body: { status: 'saved' } };
    },

    async connect(credential, botId, body) {
      const caller = await operator(credential);
      if (!caller) return refusals.operatorInPerson;
      const at = await botAt(botId);
      if ('refused' in at) return at.refused;
      const input = objectWith(body, ['kind', 'access', 'project', 'operationId']);
      if (!input) return refusals.badRequest('a connection has only these fields: kind, access, project, operationId');
      const { kind, access, project, operationId } = input;
      const provider = providerOf(kind);
      if (!provider || typeof access !== 'string' || !ACCESS.test(access)) return refusals.badRequest(`kind must be one of ${MANAGED_BOT_APP_KINDS.join(', ')}, and access must name what to connect`);
      if (typeof project !== 'string' || !at.bot.projects.includes(project)) return refusals.badRequest('project must be one the bot may work on');
      if (!isOperationId(operationId)) return BAD_OPERATION;
      const offer = await provider.offers(access);
      if ('refused' in offer) return offer.refused;
      const outcome = insertManagedBotApp({ botId, projectKey: project, kind: provider.kind, access, limits: offer.limits }, { id: operationId, fingerprint: sha256([kind, access, project]) }, caller.principal, deps.now());
      if (outcome.kind !== 'saved') return refusalOf(outcome);
      if (!getManagedBotApp(outcome.app.id)) return UNKNOWN;
      if (outcome.app.state !== 'pending') return done(200, outcome.app, provider);
      const begun = await beginSignIn(outcome.app, provider, operationId, caller, 201);
      // Nothing was opened, so there is no sign-in to come back to.
      if (begun.status >= 400) changeManagedBotApp(outcome.app.id, outcome.app.version, 'app-removed', 'end', { id: `${operationId}:no`.slice(-100), fingerprint: 'no' }, caller.principal, deps.now());
      return begun;
    },

    async change(credential, appId, body) {
      const caller = await operator(credential);
      if (!caller) return refusals.operatorInPerson;
      const input = objectWith(body, ['action', 'version', 'operationId', 'address', 'connectedAt', 'limits']);
      if (!input) return refusals.badRequest('a change has only these fields: action, version, operationId, address, connectedAt, limits');
      const { action, version, operationId, address, limits } = input;
      if (!isOperationId(operationId)) return BAD_OPERATION;
      if (!Number.isSafeInteger(version)) return refusals.badRequest('a change names the version you looked at');
      if (action === 'disconnect') {
        // Before the lookup, because a repeat finds it ended already.
        const outcome = changeManagedBotApp(appId, version as number, 'app-removed', 'end', { id: operationId, fingerprint: sha256([appId, action]) }, caller.principal, deps.now());
        const provider = outcome.kind === 'saved' ? providerOf(outcome.app.kind) : null;
        if (outcome.kind !== 'saved') return refusalOf(outcome);
        return provider ? disconnect(outcome.app, provider, caller, !outcome.replayed) : UNKNOWN;
      }
      const app = getManagedBotApp(appId);
      const provider = app && providerOf(app.kind);
      if (!app || !provider) return UNKNOWN;
      const at = await botAt(app.botId);
      if ('refused' in at) return at.refused;
      // Another tab has finished it, or the same request came twice. Other changes, such as of the limits, leave the sign-in open.
      const isFinished = (now: ManagedBotAppRecord): boolean => now.state === 'connected' && now.connectedAtMs !== null && new Date(now.connectedAtMs).toISOString() !== (input['connectedAt'] ?? null);
      if (app.version !== version && action === 'finish' && isFinished(app)) return done(200, app, provider);
      if (app.version !== version && action !== 'limits' && action !== 'finish') return refusalOf({ kind: 'stale', version: app.version });
      switch (action) {
        case 'sign-in': return beginSignIn(app, provider, operationId, caller, 200);
        case 'finish': {
          if (address !== undefined && (typeof address !== 'string' || address.length > 4_000)) return refusals.badRequest('address must be the address your browser ended at');
          const finished = await provider.finish(app, address ?? null);
          if (finished === null) return done(202, app, provider);
          if ('refused' in finished) {
            // Asked again after somebody, or another tab, has finished it.
            const now = getManagedBotApp(appId);
            return now && now.version > app.version && isFinished(now) ? done(200, now, provider) : finished.refused;
          }
          return connected(app, provider, finished.done, operationId, caller);
        }
        case 'limits': {
          const fingerprint = sha256([appId, action, limits]);
          const checked = app.version === version ? await provider.limits(app, limits) : { patch: {} };
          if ('refused' in checked) return checked.refused;
          const outcome = changeManagedBotApp(appId, version as number, 'app-changed', checked.patch, { id: operationId, fingerprint }, caller.principal, deps.now());
          return outcome.kind === 'saved' ? done(200, outcome.app, provider, { said: checked.patch.widened ? 'It reaches more than before, so allow its tools again.' : null }) : refusalOf(outcome);
        }
        case 'test': {
          const tested = await provider.test(app);
          return 'refused' in tested ? tested.refused : done(200, getManagedBotApp(appId) ?? app, provider, tested);
        }
        default: return refusals.badRequest('action must be sign-in, finish, limits, test or disconnect');
      }
    },

    async sources(botId, projectKey) {
      const found: ManagedBotToolSource[] = [];
      for (const app of listManagedBotApps(botId)) {
        if (app.projectKey !== projectKey || app.state === 'pending') continue;
        const source = await providerOf(app.kind)?.source(app);
        if (!source) continue;
        found.push({
          ...source,
          call: async (...call) => {
            const result = await source.call(...call);
            // This account alone stands still until the operator signs in again.
            if (result.kind === 'signed-out') noteManagedBotApp(app.id, { state: 'signed-out' });
            return result;
          },
        });
      }
      return found;
    },

    async receiveEvent({ id, rawBody }) {
      let event: { type?: unknown; metadata?: { trigger_id?: unknown; trigger_slug?: unknown; connected_account_id?: unknown }; data?: unknown };
      try {
        event = JSON.parse(rawBody.toString('utf8')) as typeof event;
      } catch {
        return { status: 400, body: { error: 'the event is not JSON' } };
      }
      const IGNORED = { status: 200, body: { outcome: 'ignored' } };
      const { trigger_id: trigger, trigger_slug: slug, connected_account_id: account } = event?.metadata ?? {};
      const app = event?.type === 'composio.trigger.message' && typeof trigger === 'string' ? managedBotAppOfTrigger(trigger) : null;
      if (!app || app.state !== 'connected' || app.account !== account || typeof slug !== 'string' || !listManagedBotAppTriggers(app.id).some((entry) => entry.trigger === trigger && app.limits.events?.includes(entry.event) && readComposioEvent(entry.event)?.name === slug)) return IGNORED;
      const outcome = await deps.receive({
        source: 'app', key: `${app.id}\0${id}`, subject: { event: 'app.event', actor: null, ref: slug, branch: null, head: null, url: null },
        place: { projectKey: app.projectKey, botId: app.botId }, text: `Event: ${slug}\n\n${JSON.stringify(event.data ?? {}, null, 2)}`,
      });
      if (outcome === null) return { status: 503, body: { error: 'bot rules are not running' } };
      return outcome.runs > 0 ? { status: 202, body: { outcome: 'accepted' } } : IGNORED;
    },

    beat: () => deps.beat(),

    askExecutor: {
      refuse: (effect, args) => {
        const [kind, ...rest] = effect.resource.split(':');
        const { why, ...others } = args;
        const access = rest.join(':');
        return MANAGED_BOT_APP_KINDS.includes(kind as ManagedBotAppKind) && ACCESS.test(access) && Object.keys(others).length === 0 && typeof why === 'string' && why.trim() !== '' && why.length <= WHY_MAX ? null : 'bad-app';
      },
      current: async () => null,
      // The yes is an answer and no grant. What the bot can use afterwards is what the operator connected and allowed.
      run: async () => true,
      result: ({ status }) => (status === 'done' ? 'The person has seen to it. list_bot_abilities shows what you can use now; if it is not there, it was not allowed.' : null),
    },
  };
}

export function defaultManagedBotAppsDeps(): ManagedBotAppsDeps {
  const google = googleManagedBotApps();
  return {
    now: () => Date.now(),
    selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
    fetch,
    beat: google.beat,
    providers: [google.provider, hostAppProvider({ servers: hostServers, listTools: listRemoteTools, callTool: callRemoteTool }), composioAppProvider(fetch)],
    hostServers,
    publicBase: () => triggerFunnelBaseUrl(getTrustedOrigins()),
    receive: async (event) => await currentManagedBotEvents()?.receive(event) ?? null,
    notify: (message) => emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'feed', message, link: '/bots' }),
  };
}
