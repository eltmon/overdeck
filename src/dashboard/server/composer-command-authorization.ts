/**
 * PAN-6231: who may run a composer command (`/pan ...`, `/handoff`) sent to a
 * message route. The dashboard runs these commands itself, so they are for a
 * person at a composer: the dashboard, the phone app, or the operator on a
 * linked machine. An automated credential (an `odk_` bearer token without
 * `admin`, a connector, an agent on a linked machine) runs none, and neither does a
 * machine or app of somebody else, whatever its scopes (PAN-7886). A permitted
 * sender also needs the scope its command maps to.
 *
 * The two message routes pass the result to the command router as data, so
 * `src/lib/composer-commands/` imports nothing from the dashboard server.
 */
import type { HttpServerRequest } from 'effect/http';

import { scopeSatisfies, type AccessTokenScope } from '../../lib/access-tokens.js';
import type { ComposerCommandAuthorizer } from '../../lib/composer-commands/router.js';
import { credentialScopes, resolveRequestCredential, type DashboardCredential } from './routes/dashboard-auth.js';
import { foreignPeerOf } from './services/peer-owners.js';

/** The scope each command path needs; `null` needs none. A path not listed here needs `admin`. */
const COMPOSER_COMMAND_SCOPES: ReadonlyMap<string, AccessTokenScope | null> = new Map([
  ['help', null],
  ['reload', 'admin'],
  ['start', 'operate'],
  ['plan', 'operate'],
  ['tell', 'tell'],
  ['show', 'read:state'],
  ['status', 'read:state'],
  ['handoff', 'operate'],
  ['fork', 'operate'],
]);

/**
 * True when the credential belongs to a person at a composer. No credential
 * means the request gate admitted a trusted local caller.
 */
function isComposerSender(credential: DashboardCredential | null): boolean {
  if (credential === null) return true;
  if (foreignPeerOf(credential) !== null) return false;
  if (credential.kind === 'connector') return false;
  if (credential.kind === 'token') return scopeSatisfies(credential.scopes, 'admin');
  if (credential.kind === 'machine') return credential.actor === 'operator';
  return true;
}

/** True when `credential` may run the composer command at manifest path `path`. */
export function mayRunComposerCommand(credential: DashboardCredential | null, path: readonly string[]): boolean {
  if (!isComposerSender(credential)) return false;
  const key = path.join(' ');
  const required = COMPOSER_COMMAND_SCOPES.has(key) ? COMPOSER_COMMAND_SCOPES.get(key) ?? null : 'admin';
  if (required === null) return true;
  return scopeSatisfies(credential === null ? ['admin'] : credentialScopes(credential), required);
}

/** The router's `authorize` input for a credential: `undefined` for a sender that runs no composer command. */
export function composerCommandAuthorizer(credential: DashboardCredential | null): ComposerCommandAuthorizer | undefined {
  if (!isComposerSender(credential)) return undefined;
  return (path) => mayRunComposerCommand(credential, path);
}

export function composerCommandAuthorizerForRequest(
  request: HttpServerRequest.HttpServerRequest,
): ComposerCommandAuthorizer | undefined {
  return composerCommandAuthorizer(resolveRequestCredential(request));
}
