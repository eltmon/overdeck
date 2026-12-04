/**
 * PAN-5754: filesystem locations and env var names for agent isolation.
 * A dependency leaf: it imports only `node:path` and `../paths.js`.
 */
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

/** Path of the calling agent's own token file; set only for isolated launches (D-3). */
export const OVERDECK_AGENT_TOKEN_FILE = 'OVERDECK_AGENT_TOKEN_FILE';
/** Path of the agent socket the isolated CLI connects to (D-6). */
export const OVERDECK_DASHBOARD_SOCKET = 'OVERDECK_DASHBOARD_SOCKET';
/** `1` in an isolated launch's environment. */
export const OVERDECK_ISOLATED = 'OVERDECK_ISOLATED';

export type AgentIsolationOwnerKind = 'agent' | 'conversation';

/** `<home>/agent-tokens`: every agent token lives below it (D-4). */
export function agentTokensDir(): string {
  return join(getOverdeckHome(), 'agent-tokens');
}

/** `<home>/agent-tokens/<kind>/<id>`: one owner's token directory. */
export function agentTokenDir(kind: AgentIsolationOwnerKind, id: string): string {
  return join(agentTokensDir(), kind, id);
}

/** `<home>/agent-caches/<kind>/<id>`: an isolated owner's private package caches (the shared ones are read-only). */
export function agentCacheDir(kind: AgentIsolationOwnerKind, id: string): string {
  return join(getOverdeckHome(), 'agent-caches', kind, id);
}

/** `<home>/isolation`: rendered policies, settings files and the root registry. */
export function isolationDir(): string {
  return join(getOverdeckHome(), 'isolation');
}

/** `<home>/isolation/<kind>/<id>`: one owner's rendered isolation files. */
export function isolationOwnerDir(kind: AgentIsolationOwnerKind, id: string): string {
  return join(isolationDir(), kind, id);
}

/** `<home>/isolation/roots`: one `<agentId>.json` per live isolated launcher (D-10). */
export function isolationRootsDir(): string {
  return join(isolationDir(), 'roots');
}

/** `<home>/agent-api/dashboard.sock`: the dashboard's credential-only Unix socket (D-6). */
export function agentApiSocketPath(): string {
  return join(getOverdeckHome(), 'agent-api', 'dashboard.sock');
}
