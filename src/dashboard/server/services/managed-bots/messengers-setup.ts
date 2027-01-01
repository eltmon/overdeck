/**
 * PAN-8195: how the operator connects a bot with its token, and lets go of it. See docs/managed-bots/messengers.md, and
 * docs/managed-bots/localchat.md for Feishu, Lark and Messages (PAN-8196).
 * Only the operator in person; every other credential is refused here as well as by the scope.
 *
 * - `check` says whose token it is and what stands in the way. It changes nothing, here or at the service.
 * - `connect` refuses while the service sends the messages of this bot to an address. The operator reads the host of it and repeats
 *   it, and only then the address is removed. Everything that can refuse is asked before that, because this is the one step that
 *   another program would notice.
 * - Nobody can write to the bot after that. `code` makes a link that counts once, for the operator or for somebody else, and whoever
 *   opens it is that person. The link gives access to no named bot: that is a grant of its own (`routes-setup.ts`).
 * - `disconnect` ends the receiver, deletes the token, ends the connections of the named bots behind it with the access that came
 *   with them, and stops what they still do. What waits to be sent does not go out. What waits for the operator loses its words and
 *   its files, and so does what waits to be sent: only who wrote, where and when is kept. No step after the end of the connection waits
 *   for the success of another one, and a repeat with the same operation does again what failed.
 *
 * A token is in no answer, no record and no log line.
 */
import { createHash } from 'node:crypto';

import {
  type ManagedBotMessengerCheck, type ManagedBotMessengerCode, managedBotMessengerKey, type ManagedBotMessengerProvider, type ManagedBotMessengersOverview, type ManagedBotMessengerTest, type ManagedBotMessengerView,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { listLiveManagedBotGrants, revokeManagedBotGrant } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import {
  endManagedBotMessenger,
  getManagedBotMessenger,
  listManagedBotMessengerPeople,
  listManagedBotMessengerPlaces,
  listManagedBotMessengerRoles,
  listManagedBotMessengers,
  makeManagedBotMessengerCode,
  managedBotMessengerConflict,
  type ManagedBotMessengerOutcome,
  type ManagedBotMessengerRecord,
  type ManagedBotMessengerRef,
  removeManagedBotMessengerPerson,
  saveManagedBotMessenger,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { readMessengerToken, removeMessengerToken, writeMessengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { blockManagedBotRouteDeliveries } from '../../../../lib/overdeck/managed-bot-route-deliveries.js';
import { endManagedBotRoute, listEndedManagedBotRouteMessages, listManagedBotRoutes } from '../../../../lib/overdeck/managed-bot-route-records.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, managedBotRoutePersonId, objectWith } from './authority-admission.js';
import { chatAnswer } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import type { MessengerAdapter } from './messengers-adapter.js';
import { MessengerError, MessengerHostError } from './messengers-door.js';

export interface ManagedBotMessengerSetupDeps {
  readonly adapters: readonly MessengerAdapter[];
  now(): number;
  host(): Promise<{ readonly id: string; readonly label: string }>;
  /** Takes back a message that waits, or ends the turn that works on it. */
  stopMessage(messageId: string): Promise<unknown>;
  /** Deletes what came through this connection and waits for the operator (`forgetMessengerAccount`). */
  forgetWaiting(ref: ManagedBotMessengerRef): void;
}

export interface ManagedBotMessengerSetup {
  /** `ManagedBotMessengersOverview` */
  list(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** `ManagedBotMessengerCheck`, of `{ provider, token }` */
  check(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotMessengerInput` */
  connect(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotMessengerChange` */
  change(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotMessengerCode`, of a `ManagedBotMessengerCodeInput` */
  code(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotMessengerTestInput` */
  test(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const CODE_MS = { owner: 15 * 60_000, person: 24 * 3_600_000 } as const;
const NAME_OF: Record<ManagedBotMessengerProvider, string> = { telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages' };
const WHERE_TO_END: Record<ManagedBotMessengerProvider, string> = {
  telegram: 'The token was deleted here. To make it useless everywhere, send /revoke to @BotFather.',
  discord: 'The token was deleted here. To make it useless everywhere, reset it in the Discord Developer Portal.',
  feishu: 'The app secret was deleted here. To make it useless everywhere, reset it in the Feishu developer console.',
  lark: 'The app secret was deleted here. To make it useless everywhere, reset it in the Lark developer console.',
  imessage: 'To take the permissions back, open System Settings on that Mac, then Privacy & Security, and look under Full Disk Access and Automation.',
};
const noToken = (provider: 'telegram' | 'discord'): string => `This is not the token of a bot in ${NAME_OF[provider]}. Copy the whole token.`;
const noApp = (provider: 'feishu' | 'lark'): string => `This is not the app id and the app secret of an app in ${NAME_OF[provider]}. Copy both again.`;
const BAD_TOKEN: Record<ManagedBotMessengerProvider, string> = { telegram: noToken('telegram'), discord: noToken('discord'), feishu: noApp('feishu'), lark: noApp('lark'), imessage: 'Say first that Overdeck may read and send in Messages on this Mac, and with which account.' };
const TEST_TEXT = 'This is a test from Overdeck. The bot can write to you here.';

const UNKNOWN = chatAnswer(404, 'unknown-messenger', 'This bot is not connected any more.');
const BAD_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
const isOperationId = (value: unknown): value is string => typeof value === 'string' && OPERATION_ID.test(value);
const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;
const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function failure(provider: ManagedBotMessengerProvider, error: unknown): ManagedBotAnswer {
  const name = NAME_OF[provider];
  if (!(error instanceof MessengerError)) throw error;
  switch (error.code) {
    case 'unauthorized': return chatAnswer(400, 'token-refused', `${name} does not accept ${provider === 'feishu' || provider === 'lark' ? 'this app id and app secret. Copy both again.' : 'this token. Copy it again.'}`);
    case 'rate_limited': return chatAnswer(503, 'service-busy', `${name} asked to slow down. Try again in a minute.`);
    case 'unsure': return chatAnswer(503, 'service-unsure', `${name} did not answer in time. Check the token again before you go on.`);
    case 'refused': return chatAnswer(502, 'service-refused', `${name} refused the request.`);
    case 'missing-permission': case 'account-changed': return chatAnswer(409, error.code, error.message);
    case 'unsupported-host': return { status: 409, body: { error: error.message, code: error.code, macs: error instanceof MessengerHostError ? error.macs : [] } };
    default: return chatAnswer(503, 'service-offline', `${name} could not be reached. Try again.`);
  }
}

export const defaultMessengerHost = async (): Promise<{ id: string; label: string }> => {
  const { environmentId, label } = await ensureEnvironmentIdentity();
  return { id: environmentId, label };
};

export function setupManagedBotMessengers(admission: Pick<ManagedBotAdmission, 'identify'>, deps: ManagedBotMessengerSetupDeps): ManagedBotMessengerSetup {
  async function inPerson(credential: DashboardCredential | null): Promise<boolean> {
    const caller = await admission.identify({ via: 'credential', credential });
    return isPersonCredential(credential) && caller?.own?.includes('administer') === true;
  }

  const adapterOf = (provider: unknown): MessengerAdapter | null => deps.adapters.find((adapter) => adapter.provider === provider) ?? null;

  function at(id: string): { readonly adapter: MessengerAdapter; readonly messenger: ManagedBotMessengerRecord } | null {
    const [provider, installationId = ''] = id.split(':');
    const adapter = adapterOf(provider);
    const messenger = adapter && getManagedBotMessenger({ provider: adapter.provider, installationId });
    return messenger ? { adapter: adapter!, messenger } : null;
  }

  function viewOf(messenger: ManagedBotMessengerRecord): ManagedBotMessengerView {
    const { hostId: _hostId, cursor: _cursor, cursorAtMs: _cursorAtMs, lastReceivedAtMs, createdAtMs, owner, ...shown } = messenger;
    return {
      ...shown, owner, people: listManagedBotMessengerPeople(messenger).filter(({ id }) => id !== owner?.id), places: listManagedBotMessengerPlaces(messenger), roles: listManagedBotMessengerRoles(messenger),
      lastReceivedAt: lastReceivedAtMs === null ? null : new Date(lastReceivedAtMs).toISOString(), connectedAt: new Date(createdAtMs).toISOString(),
    };
  }

  function refusalOf(outcome: Exclude<ManagedBotMessengerOutcome, { kind: 'saved' }>): ManagedBotAnswer {
    switch (outcome.kind) {
      case 'operation-reused': return refusals.operationReused;
      case 'connected': return chatAnswer(409, 'already-connected', 'This bot is connected already. Use "New token" there to change its token.');
      case 'stale': return { status: 409, body: { error: 'Somebody changed this since you opened it. Look at it again.', code: 'stale-version', version: outcome.version } };
      default: return UNKNOWN;
    }
  }

  const saved = ({ messenger, replayed }: Extract<ManagedBotMessengerOutcome, { kind: 'saved' }>, status: number, more: object = {}): ManagedBotAnswer =>
    ({ status: replayed ? 200 : status, body: { messenger: viewOf(messenger), replayed, ...more } });

  function credentialsFrom(input: Record<string, unknown>): { readonly adapter: MessengerAdapter; readonly token: string } | ManagedBotAnswer {
    const adapter = adapterOf(input['provider']);
    if (!adapter) return refusals.badRequest(`provider must be one of: ${deps.adapters.map(({ provider }) => provider).join(', ')}`);
    const token = readMessengerToken(adapter.provider, input['token']);
    return token === null ? chatAnswer(400, 'bad-token', BAD_TOKEN[adapter.provider]) : { adapter, token };
  }

  /** Ends the connections of the named bots behind it. Runs in the transaction that ends the messenger. */
  function endRoutes(ref: ManagedBotMessengerRef, operation: { readonly id: string; readonly fingerprint: string }, ended: string[]): void {
    for (const route of listManagedBotRoutes(ref)) {
      const outcome = endManagedBotRoute(route.id, route.version, 'disconnected', operation, deps.now(), ({ grants }) => { for (const id of grants) revokeManagedBotGrant(id, deps.now()); });
      if (outcome.kind !== 'saved') throw new Error('a connection behind this bot could not be ended');
      blockManagedBotRouteDeliveries(route.id, deps.now());
      ended.push(route.id);
    }
    revokeAt(managedBotRoutePersonId({ ...ref, id: '' }), true);
  }

  function revokeAt(principal: string, isPrefix: boolean): void {
    for (const { id, principal: who } of listLiveManagedBotGrants(deps.now())) {
      if (who.kind === 'chat' && (isPrefix ? who.id.startsWith(principal) : who.id === principal)) revokeManagedBotGrant(id, deps.now());
    }
  }

  /**
   * What has to go after the connection ended. Each step runs whatever became of the others, and the first error of the words or the token
   * surfaces. `isOff`: a repeated request must not take anything from a connection that was made since.
   */
  async function cleanUp(ref: ManagedBotMessengerRef, isOff: boolean, ended: readonly string[]): Promise<void> {
    const [words, token] = await Promise.allSettled([
      (async () => { if (isOff) deps.forgetWaiting(ref); })(),
      (async () => { if (isOff) await removeMessengerToken(ref); })(),
      // Only the first request knows what ended.
      (async () => { await Promise.allSettled(ended.flatMap(listEndedManagedBotRouteMessages).map(async (message) => deps.stopMessage(message))); })(),
    ]);
    for (const step of [words, token]) if (step.status === 'rejected') throw step.reason;
  }

  return {
    async list(credential) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      return { status: 200, body: { messengers: listManagedBotMessengers().map(viewOf) } satisfies ManagedBotMessengersOverview };
    },

    async check(credential, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['provider', 'token']);
      if (!input) return refusals.badRequest('a check has only these fields: provider, token');
      const given = credentialsFrom(input);
      if (isAnswer(given)) return given;
      try {
        const { identity, webhook } = await given.adapter.inspect(given.token);
        return { status: 200, body: { ...identity, webhook, isConnected: getManagedBotMessenger(identity)?.state === 'active', hostLabel: (await deps.host()).label } satisfies ManagedBotMessengerCheck };
      } catch (error) {
        return failure(given.adapter.provider, error);
      }
    },

    async connect(credential, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['provider', 'token', 'installationId', 'replaceWebhook', 'version', 'operationId']);
      if (!input) return refusals.badRequest('a connection has only these fields: provider, token, installationId, replaceWebhook, version, operationId');
      const { installationId, replaceWebhook, version, operationId } = input;
      if (typeof installationId !== 'string' || installationId === '') return refusals.badRequest('installationId must be the account that the check showed. Reload the page and check again.');
      if (replaceWebhook !== null && typeof replaceWebhook !== 'string') return refusals.badRequest('replaceWebhook must be the host that you read, or null');
      if (version !== null && !Number.isInteger(version)) return refusals.badRequest('version must be the version you looked at, or null for a new connection');
      if (!isOperationId(operationId)) return BAD_OPERATION;
      const given = credentialsFrom(input);
      if (isAnswer(given)) return given;
      const { adapter, token } = given;
      const { provider } = adapter;
      try {
        const { identity, webhook } = await adapter.inspect(token);
        if (identity.installationId !== installationId) return chatAnswer(409, 'checked-other', `${NAME_OF[provider]} names another account than the one you checked. Nothing was changed. Check again.`);
        const operation = { id: operationId, fingerprint: sha256([provider, identity.installationId, replaceWebhook, version]) };
        const conflict = managedBotMessengerConflict(identity, version as number | null, operation);
        if (conflict) return conflict.kind === 'saved' ? saved(conflict, 200) : refusalOf(conflict);
        const before = version === null ? null : getManagedBotMessenger(identity);
        if (before && (before.binding?.account.id !== identity.binding?.account.id || before.binding?.mode !== identity.binding?.mode)) return chatAnswer(409, 'other-account', 'This belongs to another account now. Disconnect it first, and connect it again.');
        const host = await deps.host();
        if (webhook !== null) {
          if (replaceWebhook !== webhook.host) {
            return { status: 409, body: { error: `${NAME_OF[provider]} sends the messages of this bot to ${webhook.host}. Nothing was changed. If you connect it here, that program gets no more messages.`, code: 'webhook-set', webhook } };
          }
          await adapter.removeWebhook(token);
        }
        await writeMessengerToken(identity, token);
        const outcome = saveManagedBotMessenger(identity, host, version as number | null, operation, deps.now());
        if (outcome.kind !== 'saved') {
          if (getManagedBotMessenger(identity)?.state !== 'active') await removeMessengerToken(identity);
          return refusalOf(outcome);
        }
        adapter.wake(identity);
        return saved(outcome, version === null ? 201 : 200);
      } catch (error) {
        return failure(provider, error);
      }
    },

    async change(credential, id, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, ['version', 'operationId', 'action', 'person']);
      if (!input) return refusals.badRequest('a change has only these fields: version, operationId, action, person');
      const { version, operationId, action, person } = input;
      if (!Number.isInteger(version)) return refusals.badRequest('version must be the version you looked at');
      if (!isOperationId(operationId)) return BAD_OPERATION;
      const found = at(id);
      if (!found) return UNKNOWN;
      const { adapter, messenger } = found;
      const operation = { id: operationId, fingerprint: sha256([id, input]) };

      if (action === 'remove-person') {
        if (typeof person !== 'string' || !listManagedBotMessengerPeople(messenger).some((known) => known.id === person)) {
          // A repeated request finds them gone.
          const replay = managedBotMessengerConflict(messenger, version as number, operation);
          return replay?.kind === 'saved' ? saved(replay, 200) : chatAnswer(404, 'unknown-person', 'This person is not on the list any more.');
        }
        const outcome = removeManagedBotMessengerPerson(messenger, person, version as number, operation, deps.now(), () => revokeAt(managedBotRoutePersonId({ ...messenger, id: person }), false));
        return outcome.kind === 'saved' ? saved(outcome, 200) : refusalOf(outcome);
      }

      if (action !== 'disconnect') return refusals.badRequest('action must be disconnect or remove-person');
      const ended: string[] = [];
      const outcome = endManagedBotMessenger(messenger, version as number, operation, deps.now(), () => endRoutes(messenger, operation, ended));
      if (outcome.kind !== 'saved') return refusalOf(outcome);
      adapter.end(messenger);
      await cleanUp(messenger, outcome.messenger.state === 'off', ended);
      return saved(outcome, 200, { next: WHERE_TO_END[adapter.provider] });
    },

    async code(credential, id, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const purpose = objectWith(body, ['for'])?.['for'];
      if (purpose !== 'owner' && purpose !== 'person') return refusals.badRequest('for must be owner or person');
      const found = at(id);
      if (found?.messenger.state !== 'active') return UNKNOWN;
      const expiresAtMs = deps.now() + CODE_MS[purpose];
      const code = makeManagedBotMessengerCode(found.messenger, purpose, expiresAtMs, deps.now());
      return { status: 201, body: { code, link: found.adapter.linkOf(found.messenger, code), expiresAt: new Date(expiresAtMs).toISOString() } satisfies ManagedBotMessengerCode };
    },

    async test(credential, id, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const operationId = objectWith(body, ['operationId'])?.['operationId'];
      if (!isOperationId(operationId)) return BAD_OPERATION;
      const found = at(id);
      if (found?.messenger.state !== 'active') return UNKNOWN;
      const { adapter, messenger } = found;
      if (messenger.owner === null) return chatAnswer(409, 'no-owner', 'Link your own account first. The test goes only to you.');
      const host = await deps.host();
      if (messenger.hostId !== host.id) return chatAnswer(409, 'host-missing', `${messenger.hostLabel} receives for this bot, and this is ${host.label}. Reconnect it here first.`);
      try {
        await adapter.tellPerson(messenger, messenger.owner.id, `test:${operationId}`, TEST_TEXT);
        return { status: 200, body: { test: { sentTo: messenger.owner.label, as: managedBotMessengerKey(messenger), from: host.label } satisfies ManagedBotMessengerTest } };
      } catch (error) {
        return failure(adapter.provider, error);
      }
    },
  };
}
