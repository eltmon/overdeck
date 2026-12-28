/**
 * When a sign-in on a page is over (PAN-7797 D-5). Pure, and careful: a wrong "finished" takes the
 * tab away from a person in the middle of a sign-in, while a missed one costs a click on Done.
 */
import type { SignInFacts } from '../../overdeck/agent-request-records.js';
import { registrableDomainOf } from '../passwords/origin.js';

/** One look at the page a person signs in on. */
export interface SignInPage {
  readonly url: string;
  readonly loading: boolean;
  /** A visible password or one-time-code field, in any frame. */
  readonly hasSignInField: boolean;
  /** A tab that this page opened during the sign-in ("Sign in with Google") is still open. */
  readonly popupOpen: boolean;
}

const SIGN_IN_WORDS: ReadonlySet<string> = new Set([
  'auth', 'sso', 'saml', 'idp', 'otp', 'session', 'sessions', 'password', 'challenge', 'checkpoint', 'magic',
]);
const SIGN_IN_STARTS = [
  'login', 'logon', 'signin', 'signon', 'oauth', 'authorize', 'verif', 'confirm', 'checkemail', 'checkyouremail', 'twofactor', '2fa', 'mfa',
];

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Whether a host label or a path segment of the address names a step of a sign-in. */
export function looksLikeSignIn(url: string): boolean {
  const parsed = parse(url);
  if (!parsed) return false;
  return [...parsed.hostname.split('.'), ...parsed.pathname.split('/')]
    .map((part) => part.toLowerCase().replace(/[-_]/g, ''))
    .some((part) => SIGN_IN_WORDS.has(part) || SIGN_IN_STARTS.some((start) => part.startsWith(start)));
}

/** Same host, and the path is `doneUrl`'s path or below it. */
function reached(url: string, doneUrl: string): boolean {
  const page = parse(url);
  const done = parse(doneUrl);
  if (!page || !done || page.host !== done.host) return false;
  const path = done.pathname.replace(/\/+$/, '');
  return page.pathname === path || page.pathname.startsWith(`${path}/`);
}

/** Whether the page has left the sign-in: at `doneUrl` when the agent named one, else back on the site it started on. */
export function isSignedIn(facts: SignInFacts, startedOnSignIn: boolean, page: SignInPage): boolean {
  if (page.loading || page.popupOpen || page.hasSignInField || looksLikeSignIn(page.url)) return false;
  if (facts.doneUrl !== null) return reached(page.url, facts.doneUrl);
  const site = registrableDomainOf(page.url);
  return startedOnSignIn && facts.startOrigin !== null && site !== null && site === registrableDomainOf(facts.startOrigin);
}
