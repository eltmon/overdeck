/**
 * The Google Chat app's routes on the connect Worker (PAN-7672 WI-5).
 *
 * Sign-in (FR-1): `/i/google-chat/install` → account.overdeck.ai's owner check (PAN-6957,
 * install-owner.ts) → `/i/google-chat/owner` → Google's consent screen → `/i/google-chat/callback`.
 * The connection is stored under the id of the person who signed in, never under one sent in a chat
 * message: with a code to paste, an attacker could ask somebody to paste it and would then receive
 * that person's messages (D-3). The callback needs the owner cookie of the browser that passed the
 * owner check, spends the state before it asks Google anything, and keeps no token (D-4).
 *
 * No page or log line carries a code, a token, a state or a name.
 */
import type { GoogleChatConfig } from '../env.ts';
import { INSTALL_PATHS, parseGoogleChatConfig } from '../env.ts';
import { json } from '../http.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import { GOOGLE_CHAT_PATHS, readGooglePerson } from './google-chat-api.ts';
import { callConnection } from './google-chat-install.ts';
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
