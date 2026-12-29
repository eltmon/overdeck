/**
 * The Google Chat app's routes on the connect Worker (PAN-7672 WI-5, WI-6).
 *
 * Sign-in (FR-1): `/i/google-chat/install` → account.overdeck.ai's owner check (PAN-6957,
 * install-owner.ts) → `/i/google-chat/owner` → Google's consent screen → `/i/google-chat/callback`.
 * The connection is stored under the id of the person who signed in, never under one sent in a chat
 * message: with a code to paste, an attacker could ask somebody to paste it and would then receive
 * that person's messages (D-3). The callback needs the owner cookie of the browser that passed the
 * owner check, spends the state before it asks Google anything, and keeps no token (D-4).
 *
 * Events (FR-2 to FR-5): `POST /i/google-chat/events` checks Google's bearer token before it reads the
 * body, and rebuilds the body without Google's tokens before anything else sees it (D-6). It then asks
 * at most two connections and the first that allows the person takes the message (D-7): the person's
 * own, then the one a route names. A click on a card asks only the connection the card belongs to.
 *
 * The answer to Google's request is the status line (D-10), so no call to Google is needed. A delivered
 * message has none: the answer is `{}`, which acknowledges it, and the machine posts what the thread reads
 * (PAN-8000). Google repeats a request that fails, so only a failure worth repeating answers 5xx;
 * everything a person should read answers 200 with a text.
 *
 * No page or log line carries a code, a token, a state or a name.
 */
import { INTEGRATION_BODY_MAX_BYTES } from '../../../../packages/contracts/src/connect.ts';
import type { GoogleChatInbound, GoogleChatLifecycle } from '../../../../packages/contracts/src/google-chat.ts';
import { googleChatForwardBody, readGoogleChatEvent, readGoogleChatLifecycle } from '../../../../packages/contracts/src/google-chat.ts';
import type { GoogleChatConfig } from '../env.ts';
import { INSTALL_PATHS, parseGoogleChatConfig } from '../env.ts';
import { json } from '../http.ts';
import { readCapped } from '../inbox-intake.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import { GOOGLE_CHAT_PATHS, plain, readGooglePerson } from './google-chat-api.ts';
import type { GoogleChatRouteName } from './google-chat-install.ts';
import { callConnection, callRoute, GOOGLE_CHAT_OBJECT_PATHS } from './google-chat-install.ts';
import { verifyGoogleBearer } from './google-id-token.ts';
import { isObject, readAnswer } from './install-base.ts';
import { clearOwnerCookie, otherBrowser, ownerBrowserHash, refuseOtherBrowser, startOwnerCheck } from './install-owner.ts';
import type { InstallState } from './install-state.ts';
import { integrationStateOp, stateOf } from './install-state.ts';
import { cleanName } from './linear-routes.ts';
import { htmlPage } from './pages.ts';

const PROVIDER = 'google-chat';

const AGAIN = 'Start again from Overdeck Settings → Anywhere → Integrations.';
export const GOOGLE_CHAT_PAGE_TEXT = {
  expired: `This sign-in link has expired or was already used, so nothing was connected. ${AGAIN}`,
  cancelled: 'Sign-in cancelled. Nothing was connected.',
  noPerson: `Google did not say who signed in, so nothing was connected. ${AGAIN}`,
  unavailable: `Google did not answer, so nothing was connected. ${AGAIN}`,
  notStored: `overdeck.ai could not save the connection, so nothing was connected. ${AGAIN}`,
  connected: (name: string) => `Connected as ${name}. Mention Overdeck in a Google Chat space, or send it a direct message, to start.`,
} as const;

const expiredPage = (): Response => htmlPage(400, 'Sign-in link expired', GOOGLE_CHAT_PAGE_TEXT.expired);
const cancelledPage = (): Response => htmlPage(200, 'Sign-in cancelled', GOOGLE_CHAT_PAGE_TEXT.cancelled);
const notConfigured = (): Response => json({ error: 'google_chat_not_configured' }, 503);

/** GET /i/google-chat/install?state=…: bind the link to this browser and send it to the owner check. */
export const googleChatInstall: Handler = async (req, rc) => {
  if (parseGoogleChatConfig(rc.env) === null) return notConfigured();
  const state = await stateOf(rc, new URL(req.url));
  const started = state === null ? null : await startOwnerCheck(rc, state, PROVIDER);
  logFrame('google-chat-install', null, started === null ? 'expired' : 'owner_check');
  return started ?? expiredPage();
};

/** GET /i/google-chat/callback?code=…&state=…: spend the state, ask Google who signed in, connect. */
export const googleChatCallback: Handler = async (req, rc) => {
  const config = parseGoogleChatConfig(rc.env);
  if (config === null) return notConfigured();
  const url = new URL(req.url);
  const state = await stateOf(rc, url);
  if (state === null) return expiredPage();
  // PAN-6957 D-9: only the browser that passed the owner check may finish; anyone else spends the link.
  const browserHash = await ownerBrowserHash(req, PROVIDER);
  if (browserHash === null) {
    logFrame('google-chat-callback', null, 'other_browser');
    return refuseOtherBrowser(state, PROVIDER);
  }
  const consumed = await integrationStateOp(state, PROVIDER, { op: 'consume', browserHash });
  if (consumed.status === 403) {
    logFrame('google-chat-callback', null, 'other_browser');
    return otherBrowser();
  }
  const cancelled = url.searchParams.has('error');
  const code = url.searchParams.get('code');
  const environmentId = consumed.body['environmentId'];
  if (consumed.status !== 200 || typeof environmentId !== 'string') {
    logFrame('google-chat-callback', null, 'expired');
    return cancelled ? cancelledPage() : expiredPage();
  }
  // The state accepted this browser's cookie, so the cookie belongs to this link (PAN-6972).
  if (cancelled || !code) {
    logFrame('google-chat-callback', environmentId, cancelled ? 'cancelled' : 'expired');
    return clearOwnerCookie(cancelled ? cancelledPage() : expiredPage(), PROVIDER);
  }
  return clearOwnerCookie(await finish(rc, config, state, environmentId, code), PROVIDER);
};

async function finish(rc: RequestContext, config: GoogleChatConfig, state: InstallState, environmentId: string, code: string): Promise<Response> {
  const person = await readGooglePerson(rc.deps, config, code, `${rc.config.publicBaseUrl}${GOOGLE_CHAT_PATHS.callback}`);
  if (!person.ok) {
    logFrame('google-chat-callback', environmentId, person.error);
    if (person.error === 'refused') return expiredPage();
    return person.error === 'no_person'
      ? htmlPage(502, 'Nothing was connected', GOOGLE_CHAT_PAGE_TEXT.noPerson)
      : htmlPage(502, 'Google did not answer', GOOGLE_CHAT_PAGE_TEXT.unavailable);
  }
  const name = cleanName(person.name, 'Google user');
  let status = 0;
  try {
    const res = await callConnection(rc.env, person.id, INSTALL_PATHS.install, {
      accountDoId: state.accountDoId, environmentId, workspaceId: person.id, workspaceName: name, installer: { id: person.id, name },
    });
    await res.body?.cancel();
    status = res.status;
  } catch {
    // Reported as status 0.
  }
  if (status !== 200) {
    logFrame('google-chat-callback', environmentId, `install_failed_${status}`);
    return htmlPage(502, 'Nothing was connected', GOOGLE_CHAT_PAGE_TEXT.notStored);
  }
  logFrame('google-chat-callback', environmentId, 'installed');
  return htmlPage(200, 'Google Chat connected', GOOGLE_CHAT_PAGE_TEXT.connected(name));
}

/** What the person reads in Google Chat. Every name and label is passed through `plain` first. */
export const GOOGLE_CHAT_TEXT = {
  offline: (machine: string) => `Queued: ${machine} is offline. Overdeck delivers this when it reconnects, within 24 hours.`,
  refused: (installer: string) => `Only people ${installer} has allowed can use Overdeck here. They can add you in Overdeck Settings.`,
  notConnected: 'Overdeck is not connected here yet. Connect Google Chat in Overdeck Settings, then try again.',
  full: (machine: string) => `Overdeck's queue for ${machine} is full, so this was not delivered. Try again later.`,
  machineGone: "This connection's machine is signed out. Connect Google Chat again in Overdeck Settings.",
  tooMany: 'Too many requests. Try again in a minute.',
  welcome: 'Hello, this is Overdeck. Mention me with a task to start work on your own machine.\nTo mention me, type @ and choose Overdeck from the list. A real mention has a light background around the name. A name that is only typed does not reach me.',
  welcomeDirect: 'Hello, this is Overdeck. Write me a task to start work on your own machine. You need no mention here.',
} as const;

/** Google's synchronous answer that posts one message. */
const say = (text: string): Response => json({ hostAppDataAction: { chatDataAction: { createMessageAction: { message: { text } } } } });
/** "No answer": Google shows nothing. */
const silent = (): Response => json({});

/** An object that threw or did not answer 200. Google repeats the event after a 500. */
class Unreachable extends Error {}

async function ask(call: Promise<Response>): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await call;
  } catch {
    throw new Unreachable();
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Unreachable();
  }
  return readAnswer(res);
}

/** POST /i/google-chat/events: every event of the Google Chat app, for every person and space. */
export const googleChatEvents: Handler = async (req, rc) => {
  const config = parseGoogleChatConfig(rc.env);
  if (config === null) return notConfigured();
  const refuse = (status: number, error: string): Response => {
    logFrame('google-chat-events', null, error);
    return json({ error }, status);
  };
  const bearer = await verifyGoogleBearer(req, { audience: `${rc.config.publicBaseUrl}${GOOGLE_CHAT_PATHS.events}`, email: config.senderEmail }, rc.deps);
  if (bearer !== 'ok') return refuse(bearer === 'bad_token' ? 401 : 503, bearer);
  const read = await readCapped(req, INTEGRATION_BODY_MAX_BYTES);
  if (!read.ok) return refuse(413, 'too_large');
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(read.body));
  } catch {
    // Refused below.
  }
  if (!isObject(body)) return refuse(400, 'bad_json');

  try {
    const lifecycle = readGoogleChatLifecycle(body);
    if (lifecycle !== null) return await spaceChanged(rc, lifecycle);
    const event = readGoogleChatEvent(body);
    const stripped = googleChatForwardBody(body);
    if (event === null || stripped === null) {
      logFrame('google-chat-events', null, 'ignored');
      return silent();
    }
    if (rc.env.INTEGRATION_LIMIT && !(await rc.env.INTEGRATION_LIMIT.limit({ key: `${PROVIDER}:${event.actorId}` })).success) {
      logFrame('google-chat-events', null, 'rate_limited');
      return say(GOOGLE_CHAT_TEXT.tooMany);
    }
    return await deliver(rc, event, stripped);
  } catch (err) {
    if (!(err instanceof Unreachable)) throw err;
    return refuse(500, 'internal_error');
  }
};

/** Added: say hello, unless a mention added the app, because that message follows as its own event. Removed: forget whose space it was. */
async function spaceChanged(rc: RequestContext, change: GoogleChatLifecycle): Promise<Response> {
  logFrame('google-chat-events', null, change.kind);
  if (change.kind === 'added') return change.byMention ? silent() : say(change.direct ? GOOGLE_CHAT_TEXT.welcomeDirect : GOOGLE_CHAT_TEXT.welcome);
  const route: GoogleChatRouteName = `space-${change.space}`;
  const person = await routed(rc, route);
  if (person !== null) await ask(callConnection(rc.env, person, GOOGLE_CHAT_OBJECT_PATHS.routeGone, { name: route }));
  await ask(callRoute(rc.env, route, GOOGLE_CHAT_OBJECT_PATHS.clear, { install: null }));
  return silent();
}

async function routed(rc: RequestContext, route: GoogleChatRouteName): Promise<string | null> {
  const { install } = await ask(callRoute(rc.env, route, GOOGLE_CHAT_OBJECT_PATHS.get, {}));
  return typeof install === 'string' ? install : null;
}

/** D-7: the connections that may take the event, in order; the first that does not decline answers. */
async function deliver(rc: RequestContext, event: GoogleChatInbound, body: string): Promise<Response> {
  const own = event.install ?? event.actorId;
  const first = await ask(callConnection(rc.env, own, INSTALL_PATHS.event, { body }));
  if (!declined(first)) return answerOf(event, own, first);
  if (event.install === null) {
    const route: GoogleChatRouteName = event.source === 'dm' ? `user-${event.actorId}` : `space-${event.space}`;
    const other = await routed(rc, route);
    if (other !== null && other !== own) {
      const second = await ask(callConnection(rc.env, other, INSTALL_PATHS.event, { body }));
      if (second['outcome'] !== 'not_installed') return answerOf(event, other, second);
    }
    // The connection it names has ended.
    if (other !== null) await ask(callRoute(rc.env, route, GOOGLE_CHAT_OBJECT_PATHS.clear, { install: other }));
  }
  return answerOf(event, own, first);
}

function declined(answer: Record<string, unknown>): boolean {
  return answer['outcome'] === 'not_installed' || answer['outcome'] === 'refused';
}

/** The text for one connection's answer. A machine that is not the writer's own is named with its person (D-8). */
function answerOf(event: GoogleChatInbound, connection: string, answer: Record<string, unknown>): Response {
  const installer = plain(answer['installerName'], 'the connected person');
  const label = plain(answer['label'], 'the target machine');
  const machine = connection === event.actorId ? label : `${label} (${installer}'s machine)`;
  switch (answer['outcome']) {
    case 'forwarded':
    case 'duplicate': return silent();
    case 'held': return say(GOOGLE_CHAT_TEXT.offline(machine));
    case 'full': return say(GOOGLE_CHAT_TEXT.full(machine));
    case 'no_machine': return say(GOOGLE_CHAT_TEXT.machineGone);
    case 'refused': return say(GOOGLE_CHAT_TEXT.refused(installer));
    default: return say(GOOGLE_CHAT_TEXT.notConnected);
  }
}
