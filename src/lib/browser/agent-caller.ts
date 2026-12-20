/**
 * Who calls an agent browser route (PAN-6042 D-3, D-4, D-10, D-15).
 *
 * The caller comes from the request's credential, never from its body:
 *   1. a `token` credential with `agentId` → that agent or conversation;
 *   2. a root credential (internal token or root session) with the header
 *      `x-overdeck-browser-agent: <agentId>` naming an existing agent or
 *      conversation → that caller (root already holds admin, so the header
 *      grants nothing new; the CLI sends it from `OVERDECK_AGENT_ID`);
 *   3. a root credential without the header → the operator;
 *   4. no credential on a request the gate passed as a trusted local caller →
 *      the operator (the header is ignored);
 *   5. anything else (device, phone, machine, connector, a token without an
 *      agent such as a bot token) → `browser_agent_only`.
 *
 * An issue agent reaches its issue's tabs; a conversation reaches its own tabs
 * and, when it has an issue, that issue's tabs. Floating tabs are never in an
 * agent's scope. Upload paths must sit inside the caller's roots.
 */
import path from 'node:path';

import type { BrowserTabOwner } from '@overdeck/contracts';

import { getAgentState } from '../agents/agent-state-read.js';
import { getOverdeckHome } from '../paths.js';

export const BROWSER_AGENT_HEADER = 'x-overdeck-browser-agent';

export type BrowserCaller =
  | {
      readonly kind: 'agent';
      readonly agentId: string;
      readonly agentKind: 'agent' | 'conversation';
      /** "<ISSUE-ID> · <role>" or the conversation's title. */
      readonly label: string;
      /** The owner scopes it reaches; the first is the owner of tabs it opens. */
      readonly scopes: readonly BrowserTabOwner[];
      readonly projectKey: string | null;
      readonly uploadRoots: readonly string[];
      /**
       * PAN-6047 D-25: a bridged caller (an agent on a linked machine) reaches only tabs that browse
       * through its own machine, and the tabs it opens run there.
       */
      readonly requiredHost?: { readonly kind: 'linked'; readonly environmentId: string; readonly label: string };
    }
  | { readonly kind: 'operator'; readonly label: 'Operator' };

export type AgentBrowserCaller = Extract<BrowserCaller, { kind: 'agent' }>;

export type BrowserCallerRefusal = { readonly refused: 'browser_agent_only' | 'browser_no_scope'; readonly message: string };

/** The credential fields the resolver reads (`DashboardCredential` satisfies it). */
export type BrowserCallerCredential =
  | { readonly kind: 'internal-token' | 'root-session' }
  | { readonly kind: 'token'; readonly agentId?: string; readonly agentKind?: 'agent' | 'conversation' }
  | { readonly kind: 'device' | 'machine' | 'phone' | 'connector' | 'member' };

export interface BrowserCallerDeps {
  readonly agentState: (agentId: string) => { readonly issueId: string; readonly role: string; readonly workspace: string } | null;
  /** The conversation an agent id names, with or without its `conv-` prefix. */
  readonly conversation: (agentId: string) => {
    readonly name: string;
    readonly title: string | null;
    readonly issueId: string | null;
    readonly projectKey: string | null;
    readonly cwd: string;
  } | null;
  readonly projectForIssue: (issueId: string) => string | null;
  readonly overdeckTmpDir: () => string;
}

export const AGENT_ONLY_MESSAGE = 'Only Overdeck agents and the operator can drive the browser.';
const OPERATOR: BrowserCaller = { kind: 'operator', label: 'Operator' };

async function defaultDeps(): Promise<BrowserCallerDeps> {
  const [{ getConversationByAgentId }, { resolveProjectFromIssueSync }] = await Promise.all([
    import('../overdeck/conversations.js'),
    import('../projects.js'),
  ]);
  return {
    agentState: (agentId) => getAgentState(agentId),
    conversation: (agentId) => getConversationByAgentId(agentId),
    projectForIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
    overdeckTmpDir: () => path.join(getOverdeckHome(), 'tmp'),
  };
}

/** The stored name of a conversation caller, from its conversation scope; null for any other caller. */
export function callerConversationName(caller: Pick<AgentBrowserCaller, 'agentKind' | 'scopes'>): string | null {
  if (caller.agentKind !== 'conversation') return null;
  const scope = caller.scopes.find((owner) => owner.kind === 'conversation');
  return scope?.kind === 'conversation' ? scope.name : null;
}

function agentCaller(agentId: string, deps: BrowserCallerDeps): AgentBrowserCaller | BrowserCallerRefusal {
  const state = deps.agentState(agentId);
  if (!state?.issueId) {
    return { refused: 'browser_no_scope', message: `Agent ${agentId} has no issue, so it has no browser tabs to reach.` };
  }
  return {
    kind: 'agent',
    agentId,
    agentKind: 'agent',
    label: `${state.issueId} · ${state.role}`,
    scopes: [{ kind: 'issue', issueId: state.issueId }],
    projectKey: deps.projectForIssue(state.issueId),
    uploadRoots: [state.workspace, deps.overdeckTmpDir()].filter((root) => root !== ''),
  };
}

function conversationCaller(agentId: string, deps: BrowserCallerDeps): AgentBrowserCaller | BrowserCallerRefusal {
  const conversation = deps.conversation(agentId);
  if (!conversation) {
    return { refused: 'browser_no_scope', message: `Conversation ${agentId} was not found, so it has no browser tabs to reach.` };
  }
  const scopes: BrowserTabOwner[] = [{ kind: 'conversation', name: conversation.name }];
  if (conversation.issueId) scopes.push({ kind: 'issue', issueId: conversation.issueId });
  return {
    kind: 'agent',
    agentId,
    agentKind: 'conversation',
    label: conversation.title?.trim() || conversation.name,
    scopes,
    projectKey: conversation.projectKey ?? (conversation.issueId ? deps.projectForIssue(conversation.issueId) : null),
    uploadRoots: [conversation.cwd, deps.overdeckTmpDir()].filter((root) => root !== ''),
  };
}

export async function resolveBrowserCaller(
  input: {
    readonly credential: BrowserCallerCredential | null;
    readonly agentHeader: string | undefined;
    /** The gate passed the request as a trusted local caller (it has operator rights). */
    readonly trustedLocal: boolean;
  },
  deps?: BrowserCallerDeps,
): Promise<BrowserCaller | BrowserCallerRefusal> {
  const { credential } = input;
  if (credential === null) {
    return input.trustedLocal ? OPERATOR : { refused: 'browser_agent_only', message: AGENT_ONLY_MESSAGE };
  }
  if (credential.kind === 'token') {
    if (!credential.agentId) return { refused: 'browser_agent_only', message: AGENT_ONLY_MESSAGE };
    const resolved = deps ?? (await defaultDeps());
    return credential.agentKind === 'conversation'
      ? conversationCaller(credential.agentId, resolved)
      : agentCaller(credential.agentId, resolved);
  }
  if (credential.kind === 'internal-token' || credential.kind === 'root-session') {
    const header = input.agentHeader?.trim();
    if (!header) return OPERATOR;
    const resolved = deps ?? (await defaultDeps());
    if (resolved.agentState(header)) return agentCaller(header, resolved);
    if (resolved.conversation(header)) return conversationCaller(header, resolved);
    return { refused: 'browser_no_scope', message: `No agent or conversation is named ${header}.` };
  }
  return { refused: 'browser_agent_only', message: AGENT_ONLY_MESSAGE };
}

const sameOwner = (a: BrowserTabOwner, b: BrowserTabOwner) =>
  (a.kind === 'issue' && b.kind === 'issue' && a.issueId.toUpperCase() === b.issueId.toUpperCase()) ||
  (a.kind === 'conversation' && b.kind === 'conversation' && a.name === b.name);

/** Whether the caller may reach a tab of `owner`. The operator reaches every tab. */
export function callerReaches(
  caller: BrowserCaller,
  owner: BrowserTabOwner,
  tab?: { readonly executionHost?: { readonly kind: string; readonly environmentId?: string } },
): boolean {
  if (caller.kind === 'operator') return true;
  // D-25: a bridged caller never reaches a tab on another machine (a tab without a host is local).
  if (caller.requiredHost && (tab?.executionHost?.kind !== 'linked' || tab.executionHost.environmentId !== caller.requiredHost.environmentId)) {
    return false;
  }
  return caller.scopes.some((scope) => sameOwner(scope, owner));
}

/** Whether `realPath` (already resolved) lies inside one of the caller's upload roots. */
export function insideUploadRoots(caller: BrowserCaller, realPath: string, realRoots: readonly string[]): boolean {
  if (caller.kind === 'operator') return true;
  return realRoots.some((root) => {
    const relative = path.relative(root, realPath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}
