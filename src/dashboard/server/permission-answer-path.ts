/**
 * PAN-7057: the path a permission answer came through, from the request's
 * credential, in the words the activity record shows.
 */
import type { HttpServerRequest } from 'effect/unstable/http';

import { type DashboardCredential, resolveRequestCredential } from './routes/dashboard-auth.js';
import { getHeaderFromMap, type HeaderMap } from './routes/origin-validation.js';

export function permissionAnswerPath(credential: DashboardCredential | null, fromBrowser: boolean): string {
  switch (credential?.kind) {
    case undefined:
      return fromBrowser ? 'the dashboard' : 'a local request';
    case 'root-session':
      return 'the dashboard';
    case 'internal-token':
      return 'the pan CLI';
    case 'device':
      return `the paired device ${credential.deviceId}`;
    case 'phone':
      return 'the phone';
    case 'machine':
      return `the linked machine ${credential.environmentId}${credential.actor === 'operator' ? '' : ` (agent ${credential.actor.agentId})`}`;
    case 'connector':
      return `the connected bot ${credential.clientId}`;
    case 'member':
      return `the team member ${credential.login}`;
    case 'token':
      if (credential.agentId !== undefined) return `the ${credential.agentKind ?? 'agent'} ${credential.agentId}`;
      return credential.oauthClientId !== undefined ? `the MCP client ${credential.oauthClientId}` : `the access token ${credential.tokenId}`;
  }
}

export function permissionAnswerPathOf(request: HttpServerRequest.HttpServerRequest): string {
  const headers = request.headers as HeaderMap;
  return permissionAnswerPath(
    resolveRequestCredential(request),
    Boolean(getHeaderFromMap(headers, 'sec-fetch-site') ?? getHeaderFromMap(headers, 'origin')),
  );
}
