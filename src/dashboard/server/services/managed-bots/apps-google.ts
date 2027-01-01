/**
 * PAN-8197: Google Workspace for a managed bot, with a sign-in of its own for each kind of access. See docs/managed-bots/apps.md.
 *
 * - The OAuth client is the operator's own. Overdeck ships none, and talks to Google from this computer only.
 * - Each connection asks for the one scope that it needs (`MANAGED_BOT_GOOGLE_ACCESS`) and keeps nothing when Google gives less or more.
 *   Signing in again counts only for the same account, so what was allowed stays with it.
 * - A sign-in that ends stops its own connection: its tools, its events, and nothing else.
 * - What changes something is looked up first. The operator reads it, and it is done only to the state that they read.
 * - Mail and meetings start rules. Overdeck looks for them on the beat of the schedules, only while an enabled rule of that bot waits for
 *   them, and moves its cursor after the runs are stored. The rule makes one run for each mail or meeting.
 *
 * Google Chat is no part of this. It is a connected chat (`routes-rooms.ts`) with an account of its own.
 *
 * Built from the API references and tested against a stand-in. No live account was used.
 */
import { basename, resolve } from 'node:path';

import { chatFileRef, MANAGED_BOT_APP_LEAD_MINUTES, MANAGED_BOT_APP_LIMIT_MAX, MANAGED_BOT_GOOGLE_ACCESS, type ManagedBotAppLimits, type ManagedBotGoogleAccess, type ManagedBotRuleEventSource } from '@overdeck/contracts';

import type { RemoteToolResult } from '../../../../lib/mcp/remote-tools.js';
import { getManagedBotApp, listManagedBotApps, type ManagedBotAppRecord, noteManagedBotApp } from '../../../../lib/overdeck/managed-bot-app-records.js';
import { readAppSecret, removeAppSecret, writeAppToken } from '../../../../lib/overdeck/managed-bot-app-secrets.js';
import { listManagedBotEventRules } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { managedBotChatOfJob } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBotEffect } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import { getManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import { foldersOfConversation, loaderFor } from '../chat-answer-files.js';
import { comingMeetings, googleCalendarRead, googleCalendarWrite } from './apps-google-calendar.js';
import { GoogleClientOf, GoogleError, type GoogleErrorCode, type GoogleTokens, inBackground } from './apps-google-client.js';
import { googleFiles, pickedFile } from './apps-google-files.js';
import { googleMailDraft, googleMailRead, mailSince } from './apps-google-mail.js';
import type { GoogleAt, GoogleWork } from './apps-google-parts.js';
import { GoogleSignIns, scopesFit } from './apps-google-signin.js';
import type { AppPatch, ManagedBotAppProvider, Refused } from './apps-provider.js';
import { APP_REFUSALS, AppRefusal, type AppRefusalCode } from './apps-refusals.js';
import type { ManagedBotToolSource } from './apps-source.js';
import { currentManagedBotEvents, type ManagedBotIncomingEvent } from './automation-event-port.js';
import { chatAnswer as answer } from './chats-binding.js';

export interface GoogleManagedBotAppsDeps {
  now: () => number;
  fetch: typeof fetch;
  /** Hands an event to the rules; null while nobody runs them. */
  receive: (event: ManagedBotIncomingEvent) => Promise<{ readonly runs: number } | null>;
  /** A file that the bot of this job names. Rejects with an `AppRefusal`. */
  file: GoogleAt['file'];
}

export interface GoogleManagedBotApps {
  readonly provider: ManagedBotAppProvider;
  /** One look for mail and meetings. Connections that had theirs a moment ago are passed over. */
  beat(): Promise<void>;
}

const WORK: Readonly<Record<ManagedBotGoogleAccess, GoogleWork>> = {
  'mail.read': googleMailRead, 'mail.draft': googleMailDraft, 'calendar.read': googleCalendarRead, 'calendar.write': googleCalendarWrite, files: googleFiles,
};
/** Nobody sees mail or files before they are chosen. The calendar of the person is the one they most likely mean, and Overdeck shows it. */
const FIRST_LIMITS: Readonly<Record<ManagedBotGoogleAccess, ManagedBotAppLimits>> = {
  'mail.read': { labels: [] }, 'mail.draft': {}, files: { files: [] },
  'calendar.read': { calendars: ['primary'], leadMinutes: MANAGED_BOT_APP_LEAD_MINUTES.usual }, 'calendar.write': { calendars: ['primary'] },
};
/** Google keeps these two from changing anything, so they need no owner of a vendor. */
const ONLY_READS: ReadonlySet<ManagedBotGoogleAccess> = new Set(['mail.read', 'calendar.read']);
const STARTS: Partial<Readonly<Record<ManagedBotGoogleAccess, ManagedBotRuleEventSource>>> = { 'mail.read': 'mail', 'calendar.read': 'calendar' };
export const GOOGLE_LOOK_MS = 2 * 60_000;
/** So long the operator can read that mail was not counted. */
const GAP_NOTE_MS = 7 * 86_400_000;
const END_THERE = 'Google still lists your own client under myaccount.google.com/permissions. Taking it away there ends every connection that was made with it, also of other bots.';

const refuse = (status: number, code: string, error: string): Refused => ({ refused: answer(status, code, error) });
const isAccess = (access: string): access is ManagedBotGoogleAccess => Object.hasOwn(MANAGED_BOT_GOOGLE_ACCESS, access);
const accessOf = ({ access }: Pick<ManagedBotAppRecord, 'access'>): ManagedBotGoogleAccess => {
  if (!isAccess(access)) throw new Error('not an access of Google');
  return access;
};

const FOR_PEOPLE: Readonly<Record<GoogleErrorCode, readonly [status: number, code: string, error: string]>> = {
  'signed-out': [409, 'signed-out', 'Google does not accept this sign-in any more. Sign in again.'],
  missing: [404, 'unknown-there', 'Google has nothing there, or this account cannot open it.'],
  changed: [409, 'changed-there', 'It was changed at Google in this moment. Try again.'],
  busy: [503, 'service-busy', 'Google asked to slow down. Try again in a minute.'],
  'api-off': [409, 'api-off', 'This API is not turned on in your Google Cloud project. Open APIs & Services there, turn it on, wait a few minutes and try again.'],
  refused: [409, 'service-refused', 'Google refused this. Look whether the account may do it.'],
  unreachable: [503, 'service-offline', 'Google could not be reached. Try again.'],
  unsure: [503, 'service-unsure', 'Google did not answer in time, so nobody knows whether it was done. Look there before you try again.'],
};
async function forPeople<T>(run: () => Promise<T>): Promise<T | Refused> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    return refuse(...FOR_PEOPLE[error.code]);
  }
}

/** The code of a step that was not even asked for. */
const STEP_CODES: Partial<Readonly<Record<GoogleErrorCode, AppRefusalCode>>> = { 'signed-out': 'account-signed-out', missing: 'target-missing', 'api-off': 'api-off' };
const FOR_BOT: Partial<Readonly<Record<AppRefusalCode, string>>> = {
  ...APP_REFUSALS, 'invalid-arguments': 'The arguments do not fit the description of this tool.', 'file-not-allowed': 'This is no file with a text, so it cannot be read here.', 'file-missing': 'There is no such file in your folders.',
};

/** Who signed in. Google itself gave the token over TLS, so its signature says nothing more. */
function addressIn({ id_token: token }: GoogleTokens, clientId: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from((token as string).split('.')[1]!, 'base64url').toString('utf8')) as { aud?: unknown; iss?: unknown; email?: unknown };
    return claims.aud === clientId && /^(?:https:\/\/)?accounts\.google\.com$/.test(String(claims.iss)) && typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

export function googleManagedBotApps(deps: GoogleManagedBotAppsDeps = defaultGoogleManagedBotAppsDeps()): GoogleManagedBotApps {
  const google = new GoogleClientOf(deps.fetch, deps.now);
  const signIns = new GoogleSignIns();
  const lookedAt = new Map<string, number>();
  let looking: Promise<void> | null = null;
  const at = (app: ManagedBotAppRecord): GoogleAt => ({ app, google, nowMs: deps.now(), file: deps.file });

  const NO_CLIENT = refuse(409, 'no-client', 'Save the client ID and client secret of your own Google OAuth client under Services first.');

  /** What the finished page of Google is worth. Stores the sign-in only when everything fits. */
  async function exchange(app: ManagedBotAppRecord, came: { readonly code: string; readonly verifier: string; readonly redirectUri: string; readonly picked: readonly string[] }): Promise<Refused | { readonly done: AppPatch }> {
    const access = accessOf(app);
    const client = await readAppSecret('google');
    if (!client) return NO_CLIENT;
    const tokens = await google.token({ grant_type: 'authorization_code', code: came.code, code_verifier: came.verifier, redirect_uri: came.redirectUri });
    if (tokens === null) return refuse(409, 'sign-in-refused', 'Google did not accept this sign-in. Check the client ID and client secret, then start it again.');
    switch (scopesFit(access, tokens.scope)) {
      case 'less': return refuse(409, 'scope-missing', 'The access was not given. Start again and leave each box on the page of Google checked.');
      case 'more': return refuse(409, 'scope-more', 'Google gave more access than this connection asks for, so nothing was kept. Take the access of your client away under myaccount.google.com/permissions, then start again.');
      case 'fits':
    }
    const { access_token: token, refresh_token: refresh } = tokens;
    if (typeof token !== 'string' || typeof refresh !== 'string') return refuse(409, 'sign-in-refused', 'Google gave no lasting sign-in. Start it again.');
    // The file picker says nothing about the person, so Drive is asked.
    const account = access === 'files' ? await google.addressOfDrive(token) : addressIn(tokens, client.clientId);
    if (account === null) return refuse(409, 'sign-in-refused', 'Google did not say whose account this is. Start the sign-in again.');
    if (app.account !== null && app.account.toLowerCase() !== account.toLowerCase()) return refuse(409, 'other-account', 'This is another account than before. Sign in with the same one, or disconnect this and connect the other one.');
    if (!getManagedBotApp(app.id)) return refuse(404, 'unknown-app', 'This account is not connected any more.');
    await writeAppToken(app.id, refresh);
    google.forget(app.id);
    if (access !== 'files') return { done: { account, note: null } };
    const known = app.limits.files ?? [];
    const added = (await Promise.all(came.picked.filter((id) => !known.some((file) => file.id === id)).slice(0, Math.max(0, MANAGED_BOT_APP_LIMIT_MAX - known.length)).map((id) => pickedFile({ app, google }, id))).catch(async (error: unknown) => {
      // Nothing was connected, so no sign-in stays here. One that was there before is the same account, and goes on with the new token.
      if (app.account === null) {
        google.forget(app.id);
        await removeAppSecret(app.id);
      }
      throw error;
    })).filter((file) => file !== null);
    return { done: { account, note: null, limits: { files: [...known, ...added] }, widened: app.account !== null && added.length > 0 } };
  }

  function source(app: ManagedBotAppRecord, hasClient: boolean): ManagedBotToolSource {
    const access = accessOf(app);
    const work = WORK[access];
    return {
      appId: app.id, projectKey: app.projectKey, vendor: `google/${access}`, host: MANAGED_BOT_GOOGLE_ACCESS[access].host, accountKey: JSON.stringify([app.id, app.epoch, app.account]),
      blocked: !hasClient ? 'The Google client is gone. Save it again under Services.' : app.state === 'signed-out' ? 'The sign-in of this account does not work any more. Sign in again on the Bots page.' : null,
      writesAs: ONLY_READS.has(access) ? null : { name: 'google', url: 'https://www.googleapis.com', headers: {}, vendors: ['google'], isKeptToVendors: true },
      list: async () => ({ kind: 'tools', tools: work.offers }),
      async prepare(operation, given, { jobId }) {
        try {
          return await work.prepare(at(app), operation, given, jobId);
        } catch (error) {
          if (error instanceof AppRefusal) return { code: error.code };
          if (error instanceof GoogleError) return { code: STEP_CODES[error.code] ?? 'target-unreadable' };
          throw error;
        }
      },
      revision: (operation, given) => work.revision(at(app), operation, given),
      async call(operation, definition, given, effectId): Promise<RemoteToolResult> {
        if (work.offers.find(({ name }) => name === operation)?.definition !== definition) return { kind: 'changed' };
        const effect = getManagedBotEffect(effectId);
        if (!effect) return { kind: 'changed' };
        try {
          return { kind: 'done', isError: false, text: await work.call(at(app), operation, given, effect) };
        } catch (error) {
          if (error instanceof AppRefusal) return { kind: 'done', isError: true, text: FOR_BOT[error.code] ?? 'This cannot be done.' };
          if (!(error instanceof GoogleError)) throw error;
          switch (error.code) {
            case 'signed-out': return { kind: 'signed-out' };
            case 'unsure': return { kind: 'unknown' };
            case 'unreachable': case 'busy': return { kind: 'unreachable' };
            case 'changed': return { kind: 'done', isError: true, text: 'Nothing was changed: it is another one at Google by now. Look at it and ask again.' };
            case 'missing': return { kind: 'done', isError: true, text: APP_REFUSALS['target-missing'] };
            case 'api-off': return { kind: 'done', isError: true, text: APP_REFUSALS['api-off'] };
            case 'refused': return { kind: 'done', isError: true, text: 'Google refused this, and nothing was done.' };
          }
        }
      },
    };
  }

  const provider: ManagedBotAppProvider = {
    kind: 'google',
    offers: async (access) => (!isAccess(access) ? refuse(400, 'unknown-app', `access must be one of ${Object.keys(MANAGED_BOT_GOOGLE_ACCESS).join(', ')}`) : await readAppSecret('google') ? { limits: FIRST_LIMITS[access] } : NO_CLIENT),
    title: (access) => `Google: ${isAccess(access) ? MANAGED_BOT_GOOGLE_ACCESS[access].label : access}`,
    host: (app) => MANAGED_BOT_GOOGLE_ACCESS[accessOf(app)].host,
    scopes: (access) => (isAccess(access) ? MANAGED_BOT_GOOGLE_ACCESS[access].scopes : []),
    async signIn(app) {
      const client = await readAppSecret('google');
      return client ? { url: await signIns.begin(app.id, accessOf(app), client.clientId, app.account) } : NO_CLIENT;
    },
    async finish(app, address) {
      const came = signIns.finish(app.id, address);
      switch (came) {
        case 'waiting': return null;
        case 'none': return refuse(409, 'no-sign-in', 'No sign-in is open. Start it again.');
        case 'cancelled': return refuse(409, 'sign-in-cancelled', 'The sign-in was cancelled at Google. Nothing was connected.');
        case 'foreign': return refuse(400, 'wrong-address', 'This address does not belong to the sign-in that you started here. Copy the whole address of the page that did not open.');
        default: return forPeople(() => exchange(app, came));
      }
    },
    limits: (app, limits) => forPeople(() => WORK[accessOf(app)].limits(at(app), limits)),
    async source(app) {
      return app.account === null ? null : source(app, await readAppSecret('google') !== null);
    },
    test: (app) => forPeople(async () => {
      const said = await WORK[accessOf(app)].test(at(app));
      if (app.state === 'signed-out') noteManagedBotApp(app.id, { state: 'connected' });
      return { said };
    }),
    async forget(app) {
      signIns.end(app.id);
      google.forget(app.id);
      lookedAt.delete(app.id);
      await removeAppSecret(app.id);
      return app.account === null ? null : END_THERE;
    },
  };

  // ---- mail and meetings ----

  const isWaitedFor = (app: ManagedBotAppRecord, from: ManagedBotRuleEventSource): boolean =>
    getManagedBot(app.botId)?.status === 'active' && listManagedBotEventRules(from).some(({ botId, projectKey }) => botId === app.botId && projectKey === app.projectKey);

  /** Null when nobody took it, so that the cursor stays and it comes again. */
  const hand = (app: ManagedBotAppRecord, from: 'mail' | 'calendar', key: string, actor: string | null, ref: string, text: string): Promise<{ readonly runs: number } | null> => deps.receive({
    source: from, key: `${app.id}\0${key}`, subject: { event: from === 'mail' ? 'mail.received' : 'meeting.upcoming', actor, ref, branch: null, head: null, url: null }, place: { projectKey: app.projectKey, botId: app.botId }, text,
  });

  async function look(app: ManagedBotAppRecord, from: 'mail' | 'calendar'): Promise<void> {
    if (from === 'calendar') {
      for (const { key, event, text } of await comingMeetings(at(app))) if (!await hand(app, from, key, null, event, text)) return;
      return;
    }
    const { history: since = null, gapAt } = JSON.parse(app.cursor ?? '{}') as { history?: string; gapAt?: number };
    const { historyId, mails, hasGap } = await mailSince(at(app), since);
    for (const { id, sender, text } of mails) if (!await hand(app, from, id, sender, id, text)) return;
    const gap = hasGap ? deps.now() : gapAt;
    const isOld = gap !== undefined && gap + GAP_NOTE_MS <= deps.now();
    const note = hasGap ? `Overdeck was away for too long, so Google could not say which mail came before ${new Date(deps.now()).toISOString()}. No rule ran for it.` : isOld ? null : undefined;
    if (historyId !== '') noteManagedBotApp(app.id, { cursor: JSON.stringify({ history: historyId, ...(gap === undefined || isOld ? {} : { gapAt: gap }) }), note });
  }

  async function lookAtAll(): Promise<void> {
    if (await readAppSecret('google') === null) return;
    for (const app of listManagedBotApps()) {
      const from = app.kind === 'google' && app.state === 'connected' ? STARTS[accessOf(app)] : undefined;
      if (from !== 'mail' && from !== 'calendar') continue;
      if (!isWaitedFor(app, from)) {
        // The next rule begins with what comes after it, and not with what came while there was none.
        if (app.cursor !== null) noteManagedBotApp(app.id, { cursor: null, note: null });
        continue;
      }
      if ((lookedAt.get(app.id) ?? -Infinity) + GOOGLE_LOOK_MS > deps.now()) continue;
      lookedAt.set(app.id, deps.now());
      try {
        await look(app, from);
      } catch (error) {
        // One account that does not work holds up no other.
        console.warn(`[managed-bots] no look for ${from} at Google: ${error instanceof GoogleError ? error.code : error instanceof Error ? error.name : 'unknown'}`);
      }
    }
  }

  return {
    provider,
    beat: () => (looking ??= inBackground(lookAtAll).finally(() => { looking = null; })),
  };
}

/** A file from the folders of the conversation that does this job, by the same rules as a file in an answer to a chat. */
async function fileOfJob(jobId: string, path: string): Promise<{ readonly name: string; readonly bytes: Buffer }> {
  const conversation = managedBotChatOfJob(jobId)?.conversation ?? null;
  if (conversation === null) throw new AppRefusal('file-not-allowed');
  const { cwd, folders } = await foldersOfConversation(conversation);
  const ref = chatFileRef({ name: basename(path), type: null, ref: resolve(cwd, path) });
  if (ref.name === null || ref.ref === null) throw new AppRefusal('file-not-allowed');
  const loaded = await loaderFor('slack', folders)(ref);
  if ('why' in loaded) throw new AppRefusal(loaded.why === 'missing' ? 'file-missing' : 'file-not-allowed');
  return { name: ref.name, bytes: loaded.bytes };
}

export const defaultGoogleManagedBotAppsDeps = (): GoogleManagedBotAppsDeps => ({
  now: () => Date.now(), fetch, receive: async (event) => await currentManagedBotEvents()?.receive(event) ?? null, file: fileOfJob,
});
