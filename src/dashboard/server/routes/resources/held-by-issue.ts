/**
 * PAN-5840: what each issue holds on this host, and the three groups beside it.
 *
 * `buildHeldResources` is pure: it takes every backend pane, the agent stats
 * memory, the Docker stacks and the paid Fly machines, and returns one row per
 * issue plus the Conversations, Finished and "terminal panes with no agent"
 * groups. The frontend only renders it.
 *
 * Every non-exited agent pane lands in exactly one list (D10): an issue row's
 * live agents, Conversations, or Finished. Finished holds only idle or done
 * panes of merged or closed issues (PAN-5845 D20): Herdr `done` alone only
 * means the turn ended, and a conversation is never finished. An issue row
 * counts its finished agents but lists them once, in Finished. A pane with no agent is listed in
 * its group and, when its cwd is inside an issue workspace, adds 1 to that
 * issue row's pane count (D11).
 */
import { isAgentPane, type AgentState, type BackendPane, type TerminalHandle } from '@overdeck/contracts';

import type { PaidMachine, PaidResourcesSnapshot } from './paid-resources.js';
import type { ResourceStack } from './stacks.js';
import { RALLY_ID } from '../../../../lib/issue-id-pattern.js';

export interface HeldAgent {
  paneId: string;
  agentId: string;
  issueId: string | null;
  /** `pane.role ?? 'agent'`. */
  role: string;
  state: AgentState;
  model: string;
  harness: string;
  workspace: string | null;
  /** ISO time from `pane.stateSince`. */
  lastActivity: string | null;
  /** Agent stats row for this pane id; null when none. */
  memoryBytes: number | null;
  /** Only for panes with no issue. */
  conversation: { id: number; name: string; title: string | null } | null;
}

export interface HeldIssue {
  issueId: string;
  title: string | null;
  liveAgents: HeldAgent[];
  finishedCount: number;
  finishedMemoryBytes: number;
  paneCount: number;
  stack: { composeProject: string; running: number; total: number } | null;
  flyMachine: { id: string; region: string; state: string; usdPerHour: number | null } | null;
  workspacePath: string | null;
  /** D17: remote work agents of this issue, which have no local pane. */
  remoteAgents: Array<{ agentId: string; model: string; status: 'starting' | 'running' }>;
  /** Sum of live agents' memory (null counts 0). */
  memoryBytes: number;
  /** The Fly machine's price when it is started, else null. */
  usdPerHour: number | null;
}

export interface UnmanagedPane {
  paneId: string;
  terminalId: TerminalHandle | null;
  cwd: string | null;
  state: AgentState;
  /** Attributed by the workspace-path rule. */
  issueId: string | null;
}

export interface HeldResources {
  issues: HeldIssue[];
  conversations: HeldAgent[];
  finished: HeldAgent[];
  unmanagedPanes: UnmanagedPane[];
  liveAgentCount: number;
}

export interface HeldInput {
  /** Every pane from getBackendPanes(), unfiltered. */
  panes: readonly BackendPane[];
  /** Agent stats rows: row.id → row.memoryBytes. */
  memoryByPaneId: ReadonlyMap<string, number>;
  stacks: readonly ResourceStack[];
  paidMachines: readonly PaidMachine[];
  remoteAgents: PaidResourcesSnapshot['remoteAgents'];
  issueTitle: (issueId: string) => string | null;
  conversationFor: (agentId: string) => { id: number; name: string; title: string | null } | null;
  /** PAN-5845 D20: upper-case ids of issues whose derived state is merged or closed. */
  closedIssueIds: ReadonlySet<string>;
}

export const ISSUE_WORKSPACE_PATTERN = new RegExp(`[\\\\/]workspaces[\\\\/]feature-(${RALLY_ID}|[a-z0-9]+-\\d+)(?:[\\\\/]|$)`, 'i');

interface IssueDraft extends HeldIssue {
  agentWorkspace: string | null;
  paneCwd: string | null;
}

function toHeldAgent(pane: BackendPane, input: HeldInput, issueId: string | null): HeldAgent {
  const agentId = pane.agentId ?? pane.id;
  return {
    paneId: pane.id,
    agentId,
    issueId,
    role: pane.role ?? 'agent',
    state: pane.state,
    model: pane.model,
    harness: pane.harness,
    workspace: pane.workspace ?? null,
    lastActivity: pane.stateSince === undefined ? null : new Date(pane.stateSince).toISOString(),
    memoryBytes: input.memoryByPaneId.get(pane.id) ?? null,
    conversation: issueId === null ? input.conversationFor(agentId) : null,
  };
}

function byLastActivityDesc(a: HeldAgent, b: HeldAgent): number {
  if (a.lastActivity === b.lastActivity) return 0;
  if (a.lastActivity === null) return 1;
  if (b.lastActivity === null) return -1;
  return b.lastActivity.localeCompare(a.lastActivity);
}

export function buildHeldResources(input: HeldInput): HeldResources {
  const rows = new Map<string, IssueDraft>();
  const rowFor = (issueId: string): IssueDraft => {
    let row = rows.get(issueId);
    if (!row) {
      row = {
        issueId,
        title: input.issueTitle(issueId),
        liveAgents: [],
        finishedCount: 0,
        finishedMemoryBytes: 0,
        paneCount: 0,
        stack: null,
        flyMachine: null,
        workspacePath: null,
        remoteAgents: [],
        memoryBytes: 0,
        usdPerHour: null,
        agentWorkspace: null,
        paneCwd: null,
      };
      rows.set(issueId, row);
    }
    return row;
  };

  const conversations: HeldAgent[] = [];
  const finished: HeldAgent[] = [];
  const unmanagedPanes: UnmanagedPane[] = [];

  for (const pane of input.panes) {
    if (pane.state === 'exited') continue;
    if (isAgentPane(pane)) {
      const issueId = pane.issue ? pane.issue.toUpperCase() : null;
      const agent = toHeldAgent(pane, input, issueId);
      if (issueId) {
        const row = rowFor(issueId);
        row.agentWorkspace ??= agent.workspace;
        // PAN-5845 D20: Herdr `done` only means the turn ended. A session is
        // finished when its issue's work is over and it sits at its prompt.
        if (input.closedIssueIds.has(issueId) && (pane.state === 'idle' || pane.state === 'done')) {
          finished.push(agent);
          row.finishedCount += 1;
          row.finishedMemoryBytes += agent.memoryBytes ?? 0;
        } else {
          row.liveAgents.push(agent);
        }
      } else {
        conversations.push(agent);
      }
      continue;
    }

    const cwd = pane.workspace ?? null;
    const match = cwd ? ISSUE_WORKSPACE_PATTERN.exec(cwd) : null;
    const issueId = match ? match[1].toUpperCase() : null;
    unmanagedPanes.push({ paneId: pane.id, terminalId: pane.terminalId ?? null, cwd, state: pane.state, issueId });
    if (issueId) {
      const row = rowFor(issueId);
      row.paneCount += 1;
      row.paneCwd ??= cwd;
    }
  }

  for (const stack of input.stacks) {
    if (!stack.issueId) continue;
    rowFor(stack.issueId.toUpperCase()).stack = {
      composeProject: stack.composeProject,
      running: stack.services.filter((service) => service.status === 'running').length,
      total: stack.serviceCount,
    };
  }

  for (const machine of input.paidMachines) {
    if (machine.owner.kind !== 'issue') continue;
    const row = rowFor(machine.owner.id);
    row.flyMachine = { id: machine.id, region: machine.region, state: machine.state, usdPerHour: machine.usdPerHour };
    row.usdPerHour = machine.state === 'started' ? machine.usdPerHour : null;
  }

  for (const remote of input.remoteAgents) {
    rowFor(remote.issueId.toUpperCase()).remoteAgents.push({
      agentId: remote.agentId,
      model: remote.model,
      status: remote.status,
    });
  }

  const issues: HeldIssue[] = [...rows.values()].map(({ agentWorkspace, paneCwd, ...row }) => ({
    ...row,
    workspacePath: agentWorkspace ?? paneCwd,
    memoryBytes: row.liveAgents.reduce((sum, agent) => sum + (agent.memoryBytes ?? 0), 0),
  }));
  issues.sort((a, b) => b.memoryBytes - a.memoryBytes || a.issueId.localeCompare(b.issueId));
  conversations.sort(byLastActivityDesc);
  finished.sort(byLastActivityDesc);
  unmanagedPanes.sort((a, b) => (a.cwd ?? '').localeCompare(b.cwd ?? ''));

  const liveAgentCount =
    issues.reduce((sum, row) => sum + row.liveAgents.length + row.remoteAgents.length, 0) + conversations.length;

  return { issues, conversations, finished, unmanagedPanes, liveAgentCount };
}

/** Stamp `ownerHasLiveAgent` on copies of the paid machines (FR-7). */
export function markPaidOwnersLive(machines: readonly PaidMachine[], held: HeldResources): PaidMachine[] {
  return machines.map((machine) => {
    const owner = machine.owner;
    const ownerHasLiveAgent =
      owner.kind === 'issue' &&
      (machine.remoteAgentLive ||
        held.issues.some((row) => row.issueId === owner.id && (row.liveAgents.length > 0 || row.remoteAgents.length > 0)));
    return { ...machine, ownerHasLiveAgent };
  });
}
