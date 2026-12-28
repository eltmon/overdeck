/**
 * The Google side of the Google Chat sign-in (PAN-7672 WI-5): the paths, the consent URL and the two
 * calls that say who signed in. A leaf like slack-api.ts, so the owner check can use it.
 *
 * The person's id is read from the People API, because Google documents that Chat's `users/123` and
 * the People API's `people/123` are the same person; it does not document that for an ID token's
 * `sub` (D-3). The access token serves that one call and is then dropped (D-4). No error here carries
 * a code, a token or a body. `plain` cleans every name and label that a message to Google Chat holds.
 */
import type { Deps, GoogleChatConfig } from '../env.ts';
import { googleJson } from './google-id-token.ts';
import { isObject } from './install-base.ts';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_PERSON_URL = 'https://people.googleapis.com/v1/people/me?personFields=names';
const SCOPES = 'openid https://www.googleapis.com/auth/userinfo.profile';

export const GOOGLE_CHAT_PATHS = {
  install: '/i/google-chat/install',
  callback: '/i/google-chat/callback',
  events: '/i/google-chat/events',
} as const;

export function googleAuthorizeUrl(config: GoogleChatConfig, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES, access_type: 'online', prompt: 'select_account', state,
  });
  return `${GOOGLE_AUTHORIZE_URL}?${params.toString()}`;
}

export type GooglePerson = { readonly ok: true; readonly id: string; readonly name: string } | { readonly ok: false; readonly error: 'refused' | 'unavailable' | 'no_person' };

/** Exchanges the code and reads who signed in. Never throws. */
export async function readGooglePerson(deps: Deps, config: GoogleChatConfig, code: string, redirectUri: string): Promise<GooglePerson> {
  try {
    const grant = await googleJson(deps, GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: config.clientId, client_secret: config.clientSecret }).toString(),
    });
    // `invalid_grant`: the code is spent, expired or made up.
    if (grant.status === 400) return { ok: false, error: 'refused' };
    const token = isObject(grant.body) ? grant.body['access_token'] : undefined;
    if (grant.status !== 200 || typeof token !== 'string' || token === '') return { ok: false, error: 'unavailable' };
    const person = await googleJson(deps, GOOGLE_PERSON_URL, { headers: { Authorization: `Bearer ${token}` } });
    if (person.status !== 200) return { ok: false, error: 'unavailable' };
    const id = chatPersonId(person.body);
    return id === null ? { ok: false, error: 'no_person' } : { ok: true, id, name: personName(person.body) };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * The digits of `people/<digits>`, which are the digits of Chat's `users/<digits>`. If PAN-7721 finds
 * that they are not, the fallback is the `metadata.sources` entry of type `PROFILE`, here only.
 */
function chatPersonId(person: unknown): string | null {
  const resourceName = isObject(person) ? person['resourceName'] : undefined;
  return typeof resourceName === 'string' ? (/^people\/(\d{1,64})$/.exec(resourceName)?.[1] ?? null) : null;
}

function personName(person: unknown): string {
  const names = isObject(person) ? person['names'] : undefined;
  const first: unknown = Array.isArray(names) ? names[0] : undefined;
  const displayName = isObject(first) ? first['displayName'] : undefined;
  return typeof displayName === 'string' ? displayName : '';
}

/** A name or label without the characters that Google Chat or Markdown reads as formatting, a link or a mention. */
export function plain(value: unknown, fallback: string): string {
  const cleaned = typeof value === 'string' ? value.replace(/[<>*_~`[\]\\]/g, '').trim() : '';
  return cleaned === '' ? fallback : cleaned;
}
