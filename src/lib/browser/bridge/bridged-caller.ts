/**
 * Home's caller for a bridged browser call (PAN-6047 WI-20, §5.9 "On home", D-19, D-25).
 *
 * The linked machine only names who asked; reach comes from home's own records:
 * - conversation scope `@<env>/<name>` when home caches that linked conversation and it is not
 *   released;
 * - issue scope from a linked remote agent state on home (`environmentId` and `conversationName`
 *   match), else the cached conversation row's `issueId`;
 * - no scope answers 403 `browser_no_scope`.
 * The caller carries `requiredHost` (its own machine), so it reaches only tabs that browse through
 * that machine and opens its tabs there. With `linked_routing: local` (or the machine excepted)
 * home browses that machine's workspaces locally, so every bridged call is refused
 * `browser_bridge_routing_local`.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';

import type { AgentBrowserCaller, BrowserCallerRefusal } from '../agent-caller.js';
import type { BridgeCallerInfo } from './bridge-protocol.js';

export interface BridgedCallerDeps {
  /** Home's cached linked conversation, or null. */
  readonly linkedConversation: (
    environmentId: string,
    name: string,
  ) => { readonly title: string | null; readonly issueId: string | null; readonly projectKey: string | null; readonly releasedTo: string | null } | null;
  /** Home's remote agent states (work agents it started on linked machines); `fresh` skips a cache. */
  readonly remoteAgents: (options?: { readonly fresh?: boolean }) => ReadonlyArray<{
    readonly issueId: string;
    readonly linked?: true;
    readonly environmentId?: string;
    readonly conversationName?: string;
    readonly projectKey?: string;
  }>;
  readonly projectForIssue: (issueId: string) => string | null;
}

export const BRIDGE_LABEL_MAX = 60;

/** `remote:<env first 8>:<agentId>`: a bridged agent never shares an id with a local one. */
export const bridgedAgentId = (environmentId: string, agentId: string) => `remote:${environmentId.slice(0, 8)}:${agentId}`;

export function bridgeRoutingRefusal(
  environmentId: string,
  linkLabel: string,
  network: { readonly linkedRouting: 'local' | 'linked' | string; readonly linkedRoutingExceptions: readonly string[] },
): { readonly status: 403; readonly body: { readonly error: 'browser_bridge_routing_local'; readonly message: string } } | null {
  if (network.linkedRouting !== 'local' && !network.linkedRoutingExceptions.includes(environmentId)) return null;
  return {
    status: 403,
    body: {
      error: 'browser_bridge_routing_local',
      message: `Agents on ${linkLabel} can use this browser only for tabs that browse through ${linkLabel}, and this machine browses ${linkLabel}'s workspaces locally (Settings → Browser → Network).`,
    },
  };
}

export function bridgedCaller(
  environmentId: string,
  linkLabel: string,
  info: BridgeCallerInfo,
  uploadRoot: string,
  deps: BridgedCallerDeps,
): AgentBrowserCaller | BrowserCallerRefusal {
  const name = info.conversation;
  const row = name === null ? null : deps.linkedConversation(environmentId, name);
  const scopes: BrowserTabOwner[] = [];
  if (name !== null && row !== null && !row.releasedTo) scopes.push({ kind: 'conversation', name: `@${environmentId}/${name}` });
  const matches = (state: { readonly linked?: true; readonly environmentId?: string; readonly conversationName?: string }) =>
    state.linked === true && state.environmentId === environmentId && state.conversationName === name;
  // A miss reads again without the cache, so an agent that just started is never refused.
  const agent = name === null ? undefined : (deps.remoteAgents().find(matches) ?? deps.remoteAgents({ fresh: true }).find(matches));
  const issueId = agent?.issueId ?? (row !== null && !row.releasedTo ? row.issueId : null);
  if (issueId) scopes.push({ kind: 'issue', issueId: issueId.toUpperCase() });
  if (scopes.length === 0) {
    return { refused: 'browser_no_scope', message: `${info.label} asked for a conversation this machine does not know.` };
  }
  return {
    kind: 'agent',
    agentId: bridgedAgentId(environmentId, info.agentId),
    agentKind: 'conversation',
    label: `${info.label.slice(0, BRIDGE_LABEL_MAX)} on ${linkLabel}`,
    scopes,
    projectKey: row?.projectKey ?? agent?.projectKey ?? (issueId ? deps.projectForIssue(issueId) : null),
    uploadRoots: [uploadRoot],
    requiredHost: { kind: 'linked', environmentId, label: linkLabel },
  };
}
