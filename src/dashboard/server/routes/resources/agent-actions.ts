/**
 * PAN-5845 WI-4: the agent handlers of the resource action door —
 * `agent-stop`, `agent-release` and `finished-release-all`.
 *
 * Issue agents stop through the operator stop door (`operatorStopAgentProgram`).
 * Stop stops the issue's Docker stack only when no other agent of the issue
 * still has a pane, which is `pan kill`'s rule; Release never touches a stack,
 * so releasing a finished reviewer cannot stop the stack a live work agent
 * uses (D5). Panes with no issue stop through the conversation door, which
 * keeps the conversation row and its transcript (D6). A wrong-kind target is
 * refused, never converted (D7). The server builds every word the dialog and
 * the CLI show (D11).
 */
import { Cause, Effect } from 'effect';
import type { ResourceActionId, ResourceActionRequestItem } from '@overdeck/contracts';

import { handleConversationStop } from '../../../../lib/overdeck/conversation-runtime.js';
import type { CloseAgentPaneResult } from '../../../../lib/terminal-backends/launch.js';
import { operatorStopAgentProgram, type OperatorStopOptions } from '../agents/lifecycle-stop.js';
import {
  TargetNotShownError,
  type ResolvedActionItem,
  type ResourceActionExecuteOutcome,
  type ResourceActionHandler,
  type ResourceActionHandlers,
} from './action-door.js';
import type { HeldAgent, HeldIssue, HeldResources } from './held-by-issue.js';

export interface AgentActionDeps {
  stopAgentProgram: (agentId: string, options: OperatorStopOptions) => Effect.Effect<CloseAgentPaneResult, unknown>;
  /** The conversation door; resolves the HTTP status and the error text of a failed stop. */
  stopConversation: (name: string) => Promise<{ status: number; error?: string }>;
}

async function stopConversationThroughDoor(name: string): Promise<{ status: number; error?: string }> {
  const response = await handleConversationStop(name, {
    resolveSessionFileForCleanup: (conv) => (conv as { sessionFile?: string | null }).sessionFile ?? null,
  });
  if (response.status < 400) return { status: response.status };
  const raw = (response.body as { body?: unknown } | null)?.body;
  const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : typeof raw === 'string' ? raw : '';
  let error = `conversation stop returned HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === 'string') error = parsed.error;
  } catch {
    // Keep the status-only message.
  }
  return { status: response.status, error };
}

const DEFAULT_DEPS: AgentActionDeps = {
  stopAgentProgram: operatorStopAgentProgram,
  stopConversation: stopConversationThroughDoor,
};

let deps: AgentActionDeps = DEFAULT_DEPS;

export function setAgentActionDepsForTests(partial: Partial<AgentActionDeps>): void {
  deps = { ...DEFAULT_DEPS, ...partial };
}

export function resetAgentActionDepsForTests(): void {
  deps = DEFAULT_DEPS;
}

// ─── Words (D10, D11) ────────────────────────────────────────────────────────

/** A server-side copy of the frontend's `formatDecimalBytes` (resourceFormat.ts): decimal units. */
export function formatDecimalBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}

/** A server-side copy of the frontend's `agentStateText` (resourceFormat.ts). */
function agentStateText(state: string): string {
  return state === 'blocked' ? 'waiting on you' : state;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** The RAM line; omitted when no item can run. */
function ramLine(items: readonly ResolvedActionItem[]): string[] {
  const runnable = items.filter((item) => item.refusal === null);
  if (runnable.length === 0) return [];
  const measured = runnable.filter((item) => item.ramBytes !== null);
  if (measured.length === 0) return ['RAM freed: not measured'];
  const total = measured.reduce((sum, item) => sum + (item.ramBytes ?? 0), 0);
  const unmeasured = runnable.length - measured.length;
  return [`Frees ${formatDecimalBytes(total)} RAM${unmeasured > 0 ? ` (${unmeasured} not measured)` : ''}`];
}

function conversationText(agent: HeldAgent): string {
  return agent.conversation?.title ?? agent.conversation?.name ?? agent.agentId;
}

function labelFor(agent: HeldAgent, targetClass: 'live' | 'finished'): string {
  const pane = `  (pane ${agent.paneId})`;
  if (!agent.issueId) return `${conversationText(agent)} · ${agentStateText(agent.state)} · ${agent.model}${pane}`;
  if (targetClass === 'finished') return `${agent.issueId} ${agent.role} session · finished · ${agent.model}${pane}`;
  return `${agent.issueId} ${agent.role} agent · ${agentStateText(agent.state)} · ${agent.model}${pane}`;
}

// ─── Resolution (D3, D6, D7) ─────────────────────────────────────────────────

function liveAgentsOf(held: HeldResources): HeldAgent[] {
  return [...held.issues.flatMap((row) => row.liveAgents), ...held.conversations];
}

/** D3: a pane id, then an agent id, then a conversation name. */
function findTarget(list: readonly HeldAgent[], target: string): HeldAgent | undefined {
  return list.find((agent) => agent.paneId === target)
    ?? list.find((agent) => agent.agentId === target)
    ?? list.find((agent) => agent.conversation?.name === target);
}

function toItem(action: ResourceActionId, agent: HeldAgent, targetClass: 'live' | 'finished', refusal: string | null): ResolvedActionItem {
  const noConversation = !agent.issueId && agent.conversation === null;
  return {
    action,
    targetId: agent.paneId,
    paneId: agent.paneId,
    agentId: agent.agentId,
    issueId: agent.issueId,
    conversationName: agent.conversation?.name ?? null,
    label: labelFor(agent, targetClass),
    ramBytes: agent.memoryBytes,
    diskBytes: null,
    lastActivity: agent.lastActivity,
    targetClass,
    refusal: refusal ?? (noConversation ? 'Refused: no conversation record matches this pane' : null),
  };
}

function notShown(target: string | undefined): TargetNotShownError {
  return new TargetNotShownError(`${target ?? '(no target)'} is not shown on the Resources page`);
}

function findHeldAgent(paneId: string, held: HeldResources): HeldAgent | undefined {
  return [...liveAgentsOf(held), ...held.finished].find((agent) => agent.paneId === paneId);
}

function issueRow(issueId: string, held: HeldResources | null): HeldIssue | undefined {
  return held?.issues.find((row) => row.issueId === issueId);
}

/** D5: the issue's other agents that still have a pane (live, finished, remote). */
function otherAgentsWithPane(item: ResolvedActionItem, row: HeldIssue): number {
  return row.liveAgents.filter((agent) => agent.paneId !== item.paneId).length + row.finishedCount + row.remoteAgents.length;
}

function dockerLine(item: ResolvedActionItem, held: HeldResources): string[] {
  const row = item.issueId ? issueRow(item.issueId, held) : undefined;
  if (!row?.stack) return [];
  const { composeProject, running, total } = row.stack;
  const others = otherAgentsWithPane(item, row);
  if (others === 0) {
    return [`Also stops the Docker stack ${composeProject} (${running} of ${total} containers running): no other agent of ${row.issueId} has a pane`];
  }
  const who = plural(others, `1 other agent of ${row.issueId} still has`, `${others} other agents of ${row.issueId} still have`);
  return [`The Docker stack ${composeProject} keeps running: ${who} a pane`];
}

function subjectOf(item: ResolvedActionItem, held: HeldResources): string {
  if (!item.issueId) return item.conversationName ?? item.agentId ?? item.label;
  return `${item.issueId} ${findHeldAgent(item.paneId ?? '', held)?.role ?? 'agent'}`;
}

// ─── Execute (D5, D6) ────────────────────────────────────────────────────────

function failureMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

function stopIssueAgent(item: ResolvedActionItem, stopDocker: boolean): Effect.Effect<ResourceActionExecuteOutcome> {
  // Agent items always carry an agent id; a non-pane item never reaches this handler.
  if (item.agentId === null) return Effect.succeed({ outcome: 'failed', error: 'no agent matches this pane' });
  return deps.stopAgentProgram(item.agentId, { lifecycleEvent: 'agent.stop_requested', stopDocker }).pipe(
    Effect.map((close): ResourceActionExecuteOutcome => (
      close.outcome === 'failed' ? { outcome: 'failed', error: close.reason } : { outcome: 'done' }
    )),
    Effect.catchCause((cause) => Effect.succeed<ResourceActionExecuteOutcome>({ outcome: 'failed', error: failureMessage(cause) })),
  );
}

function stopConversation(item: ResolvedActionItem): Effect.Effect<ResourceActionExecuteOutcome> {
  const name = item.conversationName;
  if (!name) return Effect.succeed({ outcome: 'failed', error: 'no conversation record matches this pane' });
  return Effect.promise(async (): Promise<ResourceActionExecuteOutcome> => {
    try {
      const result = await deps.stopConversation(name);
      return result.status >= 400
        ? { outcome: 'failed', error: result.error ?? `conversation stop returned HTTP ${result.status}` }
        : { outcome: 'done' };
    } catch (error) {
      return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** Release: a finished session; never touches a Docker stack (D5). */
function releaseItem(item: ResolvedActionItem): Effect.Effect<ResourceActionExecuteOutcome> {
  return item.issueId ? stopIssueAgent(item, false) : stopConversation(item);
}

// ─── Handlers ────────────────────────────────────────────────────────────────

const agentStop: ResourceActionHandler = {
  resolve(request: ResourceActionRequestItem, held) {
    const live = findTarget(liveAgentsOf(held), request.target ?? '');
    if (live) return [toItem('agent-stop', live, 'live', null)];
    const finished = findTarget(held.finished, request.target ?? '');
    if (finished) return [toItem('agent-stop', finished, 'finished', 'Refused: already finished; use Release session')];
    throw notShown(request.target);
  },
  title(items, held) {
    const item = items[0];
    if (!item) return 'Stop agent';
    if (!item.issueId) return `Stop conversation ${subjectOf(item, held)}`;
    return `Stop the ${findHeldAgent(item.paneId ?? '', held)?.role ?? 'agent'} agent of ${item.issueId}`;
  },
  confirmLabel(items) {
    return items[0] && !items[0].issueId ? 'Stop' : 'Stop agent';
  },
  whatHappens(items, held) {
    const item = items[0];
    if (!item) return [];
    if (!item.issueId) return ['The conversation is kept and can be resumed later; its transcript is kept', ...ramLine(items)];
    return ['Workspace and branch are kept (same as pan kill)', ...dockerLine(item, held), ...ramLine(items)];
  },
  execute(item, held) {
    if (!item.issueId) return stopConversation(item);
    // D5 at execute time: stop the stack only when no other agent of the issue still has a pane.
    const row = issueRow(item.issueId, held);
    return stopIssueAgent(item, row ? otherAgentsWithPane(item, row) === 0 : false);
  },
};

const agentRelease: ResourceActionHandler = {
  resolve(request, held) {
    const finished = findTarget(held.finished, request.target ?? '');
    if (finished) return [toItem('agent-release', finished, 'finished', null)];
    const live = findTarget(liveAgentsOf(held), request.target ?? '');
    if (live) return [toItem('agent-release', live, 'live', 'Refused: still live; use Stop')];
    throw notShown(request.target);
  },
  title(items, held) {
    const item = items[0];
    return item ? `Release finished session ${subjectOf(item, held)}` : 'Release finished session';
  },
  confirmLabel() {
    return 'Release session';
  },
  whatHappens(items) {
    return [
      ...ramLine(items),
      'The transcript is kept; the session can be resumed later',
      ...(items[0]?.issueId ? ['The Docker stack is not touched'] : []),
    ];
  },
  execute: (item) => releaseItem(item),
};

const finishedReleaseAll: ResourceActionHandler = {
  resolve(_request, held) {
    return held.finished.map((agent) => toItem('finished-release-all', agent, 'finished', null));
  },
  title(items) {
    if (items.length === 0) return 'No finished sessions';
    return items.length === 1 ? 'Release the finished session' : `Release all ${items.length} finished sessions`;
  },
  confirmLabel(items) {
    return items.length === 1 ? 'Release session' : `Release ${items.length} sessions`;
  },
  whatHappens(items) {
    const refused = items.filter((item) => item.refusal !== null).length;
    return [
      ...ramLine(items),
      'Transcripts are kept',
      ...(refused > 0
        ? [`${refused} ${plural(refused, 'session of an issue with a merge run in progress is left as it is', 'sessions of issues with a merge run in progress are left as they are')}`]
        : []),
    ];
  },
  execute: (item) => releaseItem(item),
};

export const AGENT_ACTION_HANDLERS: ResourceActionHandlers = {
  'agent-stop': agentStop,
  'agent-release': agentRelease,
  'finished-release-all': finishedReleaseAll,
};
