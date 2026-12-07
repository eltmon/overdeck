/**
 * The active remote agents that run on linked machines, for the browser's request paths
 * (PAN-6047: D-10 execution-host defaults, linked dev-server machines, bridged callers).
 *
 * `listActiveRemoteAgentStates` reads every agent directory synchronously, which costs tens of
 * milliseconds on a machine with thousands of agent directories. The browser asks on many requests
 * (every owner-filtered tab list, every tab open, every dev-server list), so it reads the list at
 * most once per {@link LINKED_REMOTE_AGENTS_TTL_MS}. `fresh` reads again, for a caller that must
 * not miss an agent that just started (a bridged call whose conversation is not in the list).
 */
import { listActiveRemoteAgentStates, type RemoteAgentState } from '../remote/remote-agents.js';

export const LINKED_REMOTE_AGENTS_TTL_MS = 2_000;

export interface LinkedRemoteAgentsDeps {
  readonly read: () => readonly RemoteAgentState[];
  readonly now: () => number;
}

const defaultDeps: LinkedRemoteAgentsDeps = { read: () => listActiveRemoteAgentStates(), now: () => Date.now() };

/** A reader of the linked remote agents, cached for LINKED_REMOTE_AGENTS_TTL_MS. */
export function createLinkedRemoteAgents(deps: LinkedRemoteAgentsDeps = defaultDeps) {
  let cached: { readonly at: number; readonly agents: readonly RemoteAgentState[] } | null = null;
  return (options: { readonly fresh?: boolean } = {}): readonly RemoteAgentState[] => {
    const now = deps.now();
    if (options.fresh !== true && cached !== null && now - cached.at < LINKED_REMOTE_AGENTS_TTL_MS) return cached.agents;
    const agents = deps.read().filter((state) => state.linked === true && typeof state.environmentId === 'string' && state.environmentId !== '');
    cached = { at: now, agents };
    return agents;
  };
}

/** The server's shared reader. */
export const linkedRemoteAgents = createLinkedRemoteAgents();
