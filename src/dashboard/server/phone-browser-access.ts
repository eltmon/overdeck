/**
 * PAN-6051 D-1: a paired phone may use the browser viewer.
 *
 * Every browser route keeps `scope: 'admin'` in `ROUTE_SCOPES`, and phone tokens
 * never carry `admin` (PAN-4823 NFR-4). This module adds one named exception,
 * checked by credential kind: a `phone` credential whose scopes satisfy
 * `operate` may use the routes in `PHONE_BROWSER_ROUTES` and open the
 * `/ws/browser` stream. Connectors, machine links and agent tokens hold
 * `operate` too, and they stay refused, because the operator's logged-in
 * browser is not theirs to drive.
 *
 * Both scope gates (`remote-request-gate.ts`, `routes/dashboard-auth.ts`) call
 * {@link phoneMayUseBrowserRoute} after their scope check fails; the
 * `/ws/browser` upgrade calls {@link isBrowserViewerCredential} through
 * `authorizeBrowserViewerUpgrade` (`ws-auth.ts`).
 *
 * The credential is typed structurally so this module does not import
 * `routes/dashboard-auth.ts`, which imports it (no import cycle).
 */
import { scopeSatisfies, type AccessTokenScope } from '../../lib/access-tokens.js';
import { isPhoneBrowserRoute } from './route-scopes.js';

/** The part of a `DashboardCredential` these checks read. */
export interface BrowserViewerCredentialLike {
  readonly kind: string;
  readonly scopes?: readonly AccessTokenScope[];
}

function isPhoneWithOperate(credential: BrowserViewerCredentialLike): boolean {
  return credential.kind === 'phone' && scopeSatisfies(credential.scopes ?? [], 'operate');
}

/** True when a phone credential with `operate` asks for a `PHONE_BROWSER_ROUTES` row (D-1). */
export function phoneMayUseBrowserRoute(credential: BrowserViewerCredentialLike, method: string, pathname: string): boolean {
  return isPhoneWithOperate(credential) && isPhoneBrowserRoute(method, pathname);
}

/** Admin credentials and phones with `operate` may view tabs (D-1). */
export function isBrowserViewerCredential(credential: BrowserViewerCredentialLike): boolean {
  const scopes = credential.kind === 'internal-token' || credential.kind === 'root-session' ? ['admin'] : (credential.scopes ?? []);
  return scopeSatisfies(scopes, 'admin') || isPhoneWithOperate(credential);
}
