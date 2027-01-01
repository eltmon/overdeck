/**
 * PAN-8197: two kinds of apps of a managed bot behind one interface (`apps-provider.ts`): an MCP server of this computer, and an app
 * behind Composio.
 */
import { createHash } from 'node:crypto';

import { MANAGED_BOT_APP_LIMIT_MAX, MANAGED_BOT_COMPOSIO_HOST } from '@overdeck/contracts';

import { vendorOfToolkit, vendorsNamedIn, vendorsOfServer } from '../../../../lib/fleet/owner-vendors.js';
import type { HostServer } from '../../../../lib/mcp/host-servers.js';
import type { CallableMcpServer, RemoteToolList, RemoteToolResult } from '../../../../lib/mcp/remote-tools.js';
import { getManagedBotApp, listManagedBotAppTriggers, type ManagedBotAppRecord, noteManagedBotApp, setManagedBotAppTriggers } from '../../../../lib/overdeck/managed-bot-app-records.js';
import { readAppSecret } from '../../../../lib/overdeck/managed-bot-app-secrets.js';
import { objectWith } from './authority-admission.js';
import { ComposioClient, ComposioError, composioEventLine, isComposioToolkit, readComposioEvent } from './apps-composio.js';
import type { ManagedBotAppProvider, Refused } from './apps-provider.js';
import { chatAnswer as answer } from './chats-binding.js';

const refuse = (status: number, code: string, error: string): Refused => ({ refused: answer(status, code, error) });
const SIGN_IN_AGAIN = 'The sign-in of this account does not work any more. Sign in again on the Bots page.';

export interface HostProviderDeps {
  readonly servers: () => Promise<{ readonly servers: readonly HostServer[]; readonly problems: readonly string[] }>;
  readonly listTools: (server: CallableMcpServer) => Promise<RemoteToolList>;
  readonly callTool: (server: CallableMcpServer, name: string, definition: string, args: Readonly<Record<string, unknown>>) => Promise<RemoteToolResult>;
}

/** What a server of this computer can stand for. A program does not say what it does with its key, so every word counts, and each address it is given. */
function hostVendors({ name, server }: HostServer): string[] {
  return 'url' in server ? vendorsOfServer({ name, url: server.url })
    : [...new Set([name, server.command, ...server.args, ...Object.keys(server.env), ...Object.values(server.env).filter((value) => URL.canParse(value)).map((value) => new URL(value).hostname)].flatMap(vendorsNamedIn))].sort();
}

export function hostAppProvider(deps: HostProviderDeps): ManagedBotAppProvider {
  const find = async (name: string): Promise<HostServer | null> => (await deps.servers()).servers.find((server) => server.name === name) ?? null;
  const GONE = refuse(409, 'server-missing', 'This computer has no such MCP server any more, or its entry in ~/.claude.json cannot be used.');
  const listed = async (server: HostServer): Promise<Refused | { count: number }> => {
    const list = await deps.listTools(server.server);
    switch (list.kind) {
      case 'tools': return { count: list.tools.length };
      case 'signed-out': return refuse(409, 'signed-out', `${server.name} refused its sign-in. Renew its key in ~/.claude.json, then try again. A server that Claude Code signs in to in the browser cannot be used here.`);
      case 'unreachable': return refuse(502, 'unreachable', `${server.name} did not answer. Check that it starts in Claude Code, then try again.`);
    }
  };
  return {
    kind: 'host',
    offers: async (name) => (await find(name) ? { limits: {} } : GONE),
    title: (name) => name,
    host: ({ account }) => account ?? 'this computer',
    scopes: () => [],
    async signIn(app) {
      const server = await find(app.access);
      if (!server) return GONE;
      const list = await listed(server);
      return 'refused' in list ? list : { done: { account: server.target } };
    },
    finish: async () => null,
    limits: async () => refuse(400, 'no-limits', 'An MCP server has no limits of its own. Choose which of its tools the bot may use.'),
    async source(app) {
      const server = await find(app.access);
      const at = server?.server ?? { command: '', args: [], env: {} };
      return {
        appId: app.id, projectKey: app.projectKey, vendor: app.access, host: app.account ?? 'this computer',
        // With another key or another program it is another account.
        accountKey: JSON.stringify([app.id, 'url' in at ? [at.url, Object.entries(at.headers).sort()] : [at.command, at.args, Object.entries(at.env).sort()]]),
        blocked: server ? null : 'This computer has no such MCP server any more. Add it again, or disconnect it from the bot.',
        writesAs: { name: app.access, url: 'url' in at ? at.url : '', headers: 'url' in at ? at.headers : at.env, ...(server && 'url' in at ? {} : { vendors: server ? hostVendors(server) : [] }) },
        list: () => deps.listTools(at),
        call: (operation, definition, args) => deps.callTool(at, operation, definition, args),
      };
    },
    async test(app) {
      const server = await find(app.access);
      if (!server) return GONE;
      const list = await listed(server);
      return 'refused' in list ? list : { said: `${app.access} answered and offers ${list.count} ${list.count === 1 ? 'tool' : 'tools'} that a bot can be given.` };
    },
    forget: async () => 'The server itself is still set up in ~/.claude.json.',
  };
}

/** What the person reads about a refusal of Composio. */
function composioRefusal(error: unknown): Refused {
  if (!(error instanceof ComposioError)) throw error;
  switch (error.code) {
    case 'signed-out': return refuse(409, 'signed-out', 'Composio refused the API key. Save a new one under Services.');
    case 'missing': return refuse(404, 'unknown-there', 'Composio does not know this. Check the name of the app or the event.');
    case 'refused': return refuse(409, 'service-refused', 'Composio refused this. Check the app, and its sign-in settings in the Composio dashboard.');
    case 'busy': return refuse(503, 'service-busy', 'Composio asked to slow down. Try again in a minute.');
    case 'unsure': return refuse(503, 'service-unsure', 'Composio did not answer in time, so nobody knows whether it was done. Look in the Composio dashboard before you try again.');
    case 'unreachable': return refuse(503, 'service-offline', 'Composio could not be reached. Try again.');
  }
}

/** A user of the Composio project for this one connection. It names no person, no bot and no project. */
const userOf = (app: Pick<ManagedBotAppRecord, 'id'>): string => `overdeck-${createHash('sha256').update(app.id).digest('hex').slice(0, 32)}`;
/** `pending`: the account of an open sign-in. `left`: accounts that are used no more and are still to be deleted there. */
const signInsOf = (app: ManagedBotAppRecord): { readonly pending?: string; readonly left?: readonly string[] } => JSON.parse(app.cursor ?? '{}') as { pending?: string; left?: string[] };
const EVENTS_LOST = 'Composio did not make the events for the new sign-in, so they start no rule now. Name them again at this app.';
const refuseEvent = (problem: string): Refused => refuse(409, 'event-settings', problem);

/** Makes the trigger of one line. Asks Composio first what the event needs, because its own refusal does not say. */
async function addEvent(client: ComposioClient, app: ManagedBotAppRecord, account: string, line: string): Promise<{ readonly trigger: string } | { readonly problem: string }> {
  const event = readComposioEvent(line);
  if (event === null) return { problem: `${line} is not written as an event.` };
  const asked = await client.eventSettings(app.access, event);
  return 'problem' in asked ? asked : { trigger: await client.addTrigger(event.name, account, userOf(app), asked.settings) };
}

/** False when Composio did not do it. */
const isDone = (asked: Promise<unknown>): Promise<boolean> => asked.then(() => true, (error: unknown) => {
  if (error instanceof ComposioError) return false;
  throw error;
});

/** A trigger belongs to one account, so the events are made anew for the next one. False when they could not be, and then there is none. */
async function moveEvents(client: ComposioClient, app: ManagedBotAppRecord, account: string): Promise<boolean> {
  const old = listManagedBotAppTriggers(app.id);
  let made: Array<{ readonly trigger: string; readonly event: string }> = [];
  const areMade = await isDone((async () => {
    for (const event of app.limits.events ?? []) {
      const added = await addEvent(client, app, account, event);
      if ('problem' in added) throw new ComposioError('refused');
      made = [...made, { trigger: added.trigger, event }];
      // Each step is stored, so that a stop in the middle leaves no trigger that nobody knows.
      setManagedBotAppTriggers(app.id, [...old, ...made]);
    }
  })());
  const kept = new Set(areMade ? made.map(({ trigger }) => trigger) : []);
  for (const { trigger } of [...old, ...made]) if (!kept.has(trigger)) await isDone(client.removeTrigger(trigger));
  setManagedBotAppTriggers(app.id, made.filter(({ trigger }) => kept.has(trigger)));
  return areMade;
}

export function composioAppProvider(fetchFn: typeof fetch): ManagedBotAppProvider {
  const NO_KEY = refuse(409, 'no-key', 'Save the API key of your Composio project under Services first.');
  const withClient = async <T>(run: (client: ComposioClient) => Promise<T>): Promise<T | Refused> => {
    const secret = await readAppSecret('composio');
    if (!secret) return NO_KEY;
    try {
      return await run(new ComposioClient(secret.apiKey, fetchFn));
    } catch (error) {
      return composioRefusal(error);
    }
  };
  return {
    kind: 'composio',
    offers: async (toolkit) => (!isComposioToolkit(toolkit)
      ? refuse(400, 'unknown-app', 'Give the name of one app as Composio writes it, such as github or notion. The tools of Composio itself are not for a bot.')
      : await readAppSecret('composio') ? { limits: {} } : NO_KEY),
    title: (toolkit) => `${toolkit} through Composio`,
    host: () => MANAGED_BOT_COMPOSIO_HOST,
    scopes: () => [],
    signIn: (app) => withClient(async (client) => {
      const { account, url } = await client.connect(app.access, userOf(app));
      // Kept, so that the sign-in can be finished after a restart.
      const { pending, left = [] } = signInsOf(getManagedBotApp(app.id) ?? app);
      noteManagedBotApp(app.id, { cursor: JSON.stringify({ pending: account, left: pending === undefined ? left : [...left, pending] }) });
      return { url };
    }),
    async finish(app) {
      const { pending, left: before = [] } = signInsOf(app);
      if (pending === undefined) return refuse(409, 'no-sign-in', 'No sign-in is open. Start it again.');
      return withClient(async (client) => {
        const account = await client.account(pending, userOf(app));
        if (!account || !account.isActive) return null;
        if (account.toolkit.toLowerCase() !== app.access) throw new ComposioError('refused');
        const areEventsLost = app.account !== null && !await moveEvents(client, app, pending);
        const left: string[] = [];
        for (const id of app.account === null ? before : [...before, app.account]) if (!await isDone(client.forget(id))) left.push(id);
        return {
          done: {
            // Composio does not say whose account it is, so a second sign-in can be somebody else's.
            account: pending, widened: app.account !== null, cursor: left.length === 0 ? null : JSON.stringify({ left }),
            ...(areEventsLost ? { limits: { events: [] }, note: EVENTS_LOST } : { note: null }),
          },
        };
      });
    },
    async limits(app, value) {
      const input = objectWith(value, ['events']);
      const named = input?.['events'];
      const read = Array.isArray(named) && named.length <= MANAGED_BOT_APP_LIMIT_MAX ? named.map(readComposioEvent) : [null];
      if (!read.every((event) => event !== null)) return refuse(400, 'invalid-request', 'events must be names as Composio writes them, each with the settings it needs, such as GITHUB_COMMIT_EVENT owner=acme repo=site');
      const events = [...new Set(read.map(composioEventLine))].sort();
      const secret = await readAppSecret('composio');
      if (events.length > 0 && !secret?.events) return refuse(409, 'no-events', 'Turn on the events of Composio under Services first.');
      if (app.account === null) return refuse(409, 'not-connected', 'Finish the sign-in first.');
      const { account } = app;
      return withClient(async (client) => {
        let known = listManagedBotAppTriggers(app.id);
        const added = events.filter((event) => !known.some((entry) => entry.event === event));
        // Before anything is changed there.
        for (const event of added) {
          const asked = await client.eventSettings(app.access, readComposioEvent(event)!);
          if ('problem' in asked) return refuseEvent(asked.problem);
        }
        // Each step is stored, so that a stop in the middle leaves no trigger that nobody knows.
        for (const entry of known.filter(({ event }) => !events.includes(event))) {
          await client.removeTrigger(entry.trigger);
          known = known.filter(({ trigger }) => trigger !== entry.trigger);
          setManagedBotAppTriggers(app.id, known);
        }
        for (const event of added) {
          const made = await addEvent(client, app, account, event).catch((error: unknown) => {
            if (error instanceof ComposioError && error.code === 'refused') return { problem: `Composio refused the event ${event}. Check its settings.` };
            throw error;
          });
          if ('problem' in made) return refuseEvent(made.problem);
          known = [...known, { trigger: made.trigger, event }];
          setManagedBotAppTriggers(app.id, known);
        }
        return { patch: { limits: { events }, note: null } };
      });
    },
    async source(app) {
      if (app.account === null) return null;
      const secret = await readAppSecret('composio');
      const client = new ComposioClient(secret?.apiKey ?? '', fetchFn);
      const { account } = app;
      const vendor = vendorOfToolkit(app.access);
      return {
        appId: app.id, projectKey: app.projectKey, vendor: `composio/${app.access}`, host: MANAGED_BOT_COMPOSIO_HOST, accountKey: JSON.stringify([app.id, app.epoch, account]),
        blocked: !secret ? 'The API key of Composio is gone. Save it again under Services.' : app.state === 'signed-out' ? SIGN_IN_AGAIN : null,
        // Nothing of the key counts here: one key opens the accounts of all bots, and only the app says where a call goes.
        writesAs: { name: app.access, url: `https://${MANAGED_BOT_COMPOSIO_HOST}`, headers: {}, vendors: [...new Set([vendor, 'composio.dev'])].filter((name): name is string => name !== null), isKeptToVendors: true },
        list: () => client.tools(app.access),
        call: (operation, definition, args) => client.execute(app.access, account, userOf(app), operation, definition, args),
      };
    },
    test: (app) => withClient(async (client) => {
      const account = app.account === null ? null : await client.account(app.account, userOf(app));
      if (!account?.isActive) {
        noteManagedBotApp(app.id, { state: 'signed-out' });
        return refuse(409, 'signed-out', SIGN_IN_AGAIN);
      }
      // The key was away, or refused for a while.
      if (app.state === 'signed-out') noteManagedBotApp(app.id, { state: 'connected' });
      const list = await client.tools(app.access);
      if (list.kind !== 'tools') throw new ComposioError(list.kind);
      return { said: `The sign-in works, and ${app.access} offers ${list.tools.length} ${list.tools.length === 1 ? 'tool' : 'tools'} that a bot can be given.` };
    }),
    async forget(app) {
      const { pending, left = [] } = signInsOf(app);
      const ids = [app.account, pending, ...left].filter((id) => typeof id === 'string');
      const gone = await withClient(async (client) => {
        for (const { trigger } of listManagedBotAppTriggers(app.id)) await client.removeTrigger(trigger);
        for (const id of ids) await client.forget(id);
        setManagedBotAppTriggers(app.id, []);
        return null;
      });
      return gone === null ? null : 'Overdeck uses the account no more, but could not delete it at Composio. Delete it in the Composio dashboard under Connected accounts.';
    },
  };
}
