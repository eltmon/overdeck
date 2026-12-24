/**
 * useDecisions — the one enumeration of everything waiting on the operator.
 *
 * Decisions live in two domains that never met. Agents (and their permission
 * requests) arrive through the event store into the Zustand read model.
 * Conversations arrive over REST from `/api/conversations/pending-input`, and
 * until now only `usePendingInputDialogs` consumed them — to feed the modal and
 * nothing else. `selectPendingInputSubjects` reads `agentsById` alone, so the
 * "Needs you" list could not see a conversation, and neither could anything
 * built on it. The conversation domain is genuinely separate (conversations are
 * not rows in the agents table — verified: no live `conv-*` session appears in
 * listRunningAgents), so the join has to happen here, above both doors.
 *
 * Everything that shows the operator a decision reads this hook, so a question
 * cannot be visible in one surface and missing from another.
 */
import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  useDashboardStore,
  selectIssues,
  selectPendingInputSubjects,
  selectPlanUsage,
  type PendingInputSubject,
  type PendingInputSource,
} from './store';
import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';
import { usePageStatusPolling } from './pageStatusPush';
import { useConnectionPhase, useConnectionState } from './connectionState';
import { DISK_ALERT_QUERY_KEY, fetchDiskAlert } from './diskAlert';
import { fetchHarnessAutoUpdate, HARNESS_AUTO_UPDATE_QUERY_KEY } from './harnessAutoUpdate';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY, fetchBackendRestartRecovery } from './backendRestartRecovery';
import { fetchUsageLimitHold, heldSubjectKinds, USAGE_LIMIT_HOLD_QUERY_KEY, usageLimitHoldLabel } from './usageLimitHold';
import { publishUsageLimitHold } from './useUsageLimitHoldEntry';
import { BUDGET_HOLDS_QUERY_KEY, type BudgetHoldRow, fetchBudgetHolds } from './budgetHolds';
import { operatorPushDecisions } from './operatorPush';
import { planUsageAlertDecisions, useDismissedPlanUsageAlerts, type PlanUsageAlert } from './planUsageAlerts';
import type { SettingsConfig } from '../components/Settings/types';
import {
  gitHubAppMissingCount,
  type BackendRestartRecoverySnapshot,
  type DerivedOperatorPush,
  type DiskAlertSnapshot,
  type GitHubAppView,
  type HarnessAutoUpdateFailure,
  type HarnessAutoUpdateSnapshot,
  type UsageLimitHoldSnapshot,
} from '@overdeck/contracts';
import { formatIssueRef } from './issueLabel';
import { type AgentQuestion, useAgentQuestionFeed } from './agentQuestions';
import type { PendingPaneChoice } from './paneChoice';
import { permissionPromptView, type PermissionPromptView, type TerminalPendingPermission } from './permissionPromptView';
import { GITHUB_APP_QUERY_KEY, loadGitHubApp } from '../components/Settings/sections/githubAppApi';
import {
  ANYWHERE_STATUS_QUERY_KEY,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  fetchMcpSignInApprovals,
  loadAnywhereStatus,
  type McpSignInApproval,
} from '../components/Settings/anywhere/anywhereApi';
import {
  BOTS_ACCESS_REQUESTS_QUERY_KEY,
  BOTS_CONNECTOR_NOTICES_QUERY_KEY,
  fetchConnectorAccessRequests,
  fetchConnectorNotices,
  type ConnectorAccessRequestRow,
  type ConnectorNoticeRow,
} from '../components/Settings/anywhere/botsApi';

/** A conversation with an open blocking surface, as served by the REST door. */
export interface ConversationPendingInputRow {
  name: string;
  title?: string | null;
  issueId?: string | null;
  /** PAN-2355 — conversation harness; pi asks are answered by keystrokes. */
  harness?: string | null;
  pendingInputKinds?: ReadonlyArray<string>;
  pendingAskUserQuestion?: PendingInputSubject['pendingAskUserQuestion'];
  pendingProposedPlan?: PendingInputSubject['pendingProposedPlan'];
  /** PAN-3113 — a blocking numbered-choice menu parsed from the pane. */
  pendingPaneChoice?: PendingPaneChoice;
  /** PAN-4278 — a Claude Code terminal permission prompt blocking the conversation. */
  pendingPermission?: TerminalPendingPermission;
  /** PAN-4596 — a `--hold` handoff whose kickoff was never sent (alive or ended). */
  heldKickoff?: { since: string; focus?: string };
}

/** PAN-5681 — the usage-limit menu is a pane choice the operator should recognize as a limit. */
export function paneChoiceKind(choice: PendingPaneChoice): 'paneChoice' | 'usageLimit' {
  return choice.usageLimit ? 'usageLimit' : 'paneChoice';
}

/** Kinds a conversation row reports, derived when the REST door does not spell them out. */
function conversationKinds(c: ConversationPendingInputRow): string[] {
  if (c.pendingInputKinds?.length) return [...c.pendingInputKinds];
  return [
    ...(c.pendingAskUserQuestion ? ['askUserQuestion'] : []),
    ...(c.pendingProposedPlan ? ['exitPlanMode'] : []),
    ...(c.pendingPaneChoice ? [paneChoiceKind(c.pendingPaneChoice)] : []),
    ...(c.pendingPermission ? ['permissionRequest'] : []),
    ...(c.heldKickoff ? ['heldKickoff'] : []),
  ];
}

/** PAN-4278/PAN-4466 (D8) — "who asked · for what · next step", shown as the row detail. */
function permissionSummary(c: ConversationPendingInputRow): string | undefined {
  const p = c.pendingPermission;
  if (!p) return undefined;
  // PAN-6014: a prompt the inline card can't show is answered in the terminal.
  const nextStep = permissionPromptView(p) === 'inline' ? 'click to answer' : 'answer in the terminal';
  return p.toolName ? `${p.agentLabel} · ${p.toolName} · ${nextStep}` : `${p.agentLabel} · ${nextStep}`;
}

/** PAN-4466 (D9) — the command line a row shows: inputPreview's start, else the pane's first detail line. */
function permissionCommand(c: ConversationPendingInputRow): string | undefined {
  const p = c.pendingPermission;
  if (!p) return undefined;
  const previewLine = p.inputPreview?.split('\n').find((line) => line.trim() !== '')?.trim();
  if (previewLine) return previewLine;
  return p.detailLines[0]?.trim() || undefined;
}

/** PAN-6014 — inline card or terminal, for a conversation's pending permission. */
function conversationPermissionView(c: ConversationPendingInputRow): PermissionPromptView | undefined {
  return c.pendingPermission ? permissionPromptView(c.pendingPermission) : undefined;
}

function conversationSince(c: ConversationPendingInputRow): string {
  return c.pendingPermission?.since ?? c.pendingAskUserQuestion?.askedAt ?? c.pendingProposedPlan?.askedAt ?? c.heldKickoff?.since ?? '';
}

/** One definition, shared with `PendingInputSubject` so the two never drift. */
export type DecisionSource = PendingInputSource;

export interface Decision {
  /** The subject id `requestReopen` routes on: an agent id or a conversation name. */
  id: string;
  source: DecisionSource;
  /** What the operator recognizes this as — issue id, conversation title, or the raw id. */
  label: string;
  issueId?: string;
  issueTitle?: string;
  kinds: ReadonlyArray<string>;
  /** PAN-2355 — conversation harness, so the phone can route pi answers. */
  harness?: string | null;
  pendingAskUserQuestion?: PendingInputSubject['pendingAskUserQuestion'];
  pendingProposedPlan?: PendingInputSubject['pendingProposedPlan'];
  /** PAN-3113 — parsed pane choice menu, present on the paneChoice kind. */
  pendingPaneChoice?: PendingPaneChoice;
  /** PAN-4278/PAN-4466 — "<agent> · <tool> · <next step>" for a pending terminal permission prompt. */
  permissionSummary?: string;
  /** PAN-4466 (D9) — the command line to show under the summary. */
  permissionCommand?: string;
  /** PAN-6014 — where the pending permission prompt is answered (see lib/permissionPromptView.ts). */
  permissionView?: PermissionPromptView;
  /** Oldest blocking timestamp — drives ordering and the age column. */
  since: string;
  /**
   * True when an agent has stopped until this is answered, as opposed to work
   * continuing around it. This is what the operator triages on, so it groups the
   * list. A rate-limit modal, a question, or a permission prompt halts the turn
   * outright; a plan review does not necessarily.
   */
  blocking: boolean;
  /** The pending input prompt from the agent enrichment (for pending-input display). */
  pendingQuestionPrompt?: PendingInputSubject['pendingQuestionPrompt'];
  /** The pending input reason from the agent enrichment (for classification). */
  pendingQuestionReason?: PendingInputSubject['pendingQuestionReason'];
  /** PAN-4371 — advisory Jev reading of why a bare agentTurnEnded kind happened. */
  turnEndAssessment?: PendingInputSubject['turnEndAssessment'];
  /** PAN-4596 — the handoff focus of a held kickoff, shown as its prompt. */
  heldKickoffFocus?: string;
  /** PAN-4651 D-4651-15 — set on a row from a linked machine: its label, shown as "on <label>". */
  machineLabel?: string;
  /** PAN-4651 — the subject lives on a linked machine: open it there; no inline answer here. */
  remote?: boolean;
  /** PAN-4941, PAN-4942 — set on an agent request row; DecisionCard renders AgentRequestCard for it. */
  agentRequest?:
    | { id: string; kind: 'secret'; name: string; prompt: string; agentId: string; agentKind: 'agent' | 'conversation'; issueId: string | null; expiresAt: string }
    | { id: string; kind: 'machine-link'; hint: string; agentId: string; agentKind: 'agent' | 'conversation'; issueId: string | null; expiresAt: string };
  /** PAN-4946 — set on an MCP OAuth sign-in waiting for a decision. */
  mcpSignIn?: McpSignInApproval;
  /** PAN-5093 — set on the disk alert decision; the card ignores `source`. */
  diskAlert?: DiskAlertSnapshot;
  /** PAN-5111: a linked machine this machine could not fetch Needs-You from. */
  unreachableMachine?: UnreachableMachineRow;
  /** PAN-5108 — set on a harness update failure; the card ignores `source`. */
  harnessUpdate?: HarnessAutoUpdateFailure;
  /** PAN-6896 — set when the GitHub App lacks something; the card ignores `source`. */
  githubApp?: GitHubAppView;
  /** PAN-5091: set on the terminal-backend restart recovery offer; the card ignores `source`. */
  backendRestart?: BackendRestartRecoverySnapshot;
  /** PAN-5856: set on the one usage-limit hold decision; UsageLimitHoldCard renders it. */
  usageLimitHold?: UsageLimitHoldSnapshot;
  /** PAN-6057: a plan window at or above usage.warn_percent; PlanUsageAlertCard renders it. */
  planUsageAlert?: PlanUsageAlert;
  /** PAN-5070 — set on a connector-paired notice; the card ignores `source`. */
  connectorNotice?: ConnectorNoticeRow;
  /** PAN-5686 — set on a bot's access request waiting for root's decision. */
  connectorRequest?: ConnectorAccessRequestRow;
  /** PAN-6517 — a work launch refused by a hard budget; BudgetHoldCard renders it. */
  budgetHold?: BudgetHoldRow;
  /** PAN-7201 — a question the agent asked without stopping; AgentQuestionCard renders it. */
  agentQuestion?: AgentQuestion;
  /** PAN-7128 — an operator-push wait from the derived issue state; OperatorPushCard renders it. */
  operatorPush?: DerivedOperatorPush;
}

/**
 * Kinds that mean the agent has actually stopped and cannot proceed.
 *
 * PAN-3051 added `permissionRequest`. It was excluded on the reasoning that a
 * permission request "does not necessarily" halt the turn, which held while the
 * Channels bridge could answer one out-of-band. Under the PTY supervisor the
 * agent is parked on the `❯ Do you want to proceed?` modal in its own pane and
 * cannot advance a single tool call until a human picks an option — that is the
 * definition of blocking, and treating it as non-blocking sorted five frozen
 * agents below work that was still moving.
 */
const BLOCKING_KINDS = new Set([
  'askUserQuestion',
  'rateLimit',
  'sessionResume',
  // A pane choice menu (session-resume gate et al.) owns the session's input
  // loop — nothing advances until a human picks an option.
  'paneChoice',
  // PAN-5681 — the usage-limit menu holds the session until a choice is made.
  'usageLimit',
  'agentTurnEnded',
  'permissionRequest',
  // PAN-3233 review fix — a paneQuestion (terminal prompt with no structured
  // payload) halts the turn exactly like an askUserQuestion; omitting it here
  // sorted these genuinely frozen agents into the non-blocking "Waiting" group.
  'paneQuestion',
  // PAN-4941 — the agent is parked in secret_wait until the operator answers.
  'secretRequest',
  // PAN-4942 — the agent is parked in link_machine_wait until the operator links or dismisses.
  'machineLink',
  // PAN-4946 — an MCP client cannot proceed until its sign-in is approved or denied.
  'mcpSignIn',
  // PAN-5686 — a bot's connector waits on this machine until root approves or denies its request.
  'connectorRequest',
  // PAN-5093 — free disk is critical; writes can fail mid-write soon.
  'diskCritical',
  // PAN-6517 — no work agent of the issue starts again until an operator resumes the budget.
  'budgetHold',
  // PAN-7128 — nothing is reviewed until the operator pushes the branch.
  'awaitingPush',
]);

export function isBlockingDecision(kinds: ReadonlyArray<string>): boolean {
  return kinds.some((k) => BLOCKING_KINDS.has(k));
}

/** PAN-6220 FR-1: a non-OK response, a timeout, a network error, or a 200 body that is not an array all throw, so react-query keeps the last good rows and never records a success (the PAN-5541 D12 pattern). */
export async function fetchConversationPendingInput(signal?: AbortSignal): Promise<ConversationPendingInputRow[]> {
  const res = await fetchWithTimeout('/api/conversations/pending-input', { signal });
  if (!res.ok) throw new Error(`pending-input fetch failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error('pending-input fetch: malformed body');
  return body as ConversationPendingInputRow[];
}

/** PAN-4941, PAN-4942 — a pending agent request as `GET /api/agent-requests` serves it (never a value). */
export interface AgentRequestRow {
  id: string;
  kind: 'secret' | 'machine-link';
  agentId: string;
  agentKind: 'agent' | 'conversation';
  /** The caller's issue id, or null. */
  issueId?: string | null;
  label: string;
  /** Secret requests only. */
  name?: string;
  /** Secret requests only. */
  prompt?: string;
  /** Machine-link requests only. */
  hint?: string;
  createdAt: string;
  expiresAt: string;
}

/** PAN-5541 D12: a non-OK response, a timeout, a network error, or a 200 body whose `requests` is not an array all throw, so react-query keeps the last good rows instead of answering []. */
export function fetchAgentRequests(signal?: AbortSignal): Promise<AgentRequestRow[]> {
  return fetchWithTimeout('/api/agent-requests', { signal }).then(async (res) => {
    if (!res.ok) throw new Error(`agent-requests fetch failed: ${res.status}`);
    const body: { requests?: unknown } = await res.json();
    if (!Array.isArray(body?.requests)) throw new Error('agent-requests fetch: malformed body');
    return body.requests as AgentRequestRow[];
  });
}

/** Pending secret and machine-link requests as blocking decisions, one row per request (D-9). Other kinds are skipped. */
export function agentRequestDecisions(rows: ReadonlyArray<AgentRequestRow>): Decision[] {
  const out: Decision[] = [];
  for (const row of rows) {
    const common: Omit<Decision, 'kinds' | 'agentRequest'> = {
      id: row.id,
      source: row.agentKind === 'conversation' ? 'conversation' : 'agent',
      label: row.label,
      since: row.createdAt,
      blocking: true,
    };
    if (row.kind === 'secret') {
      out.push({
        ...common,
        kinds: ['secretRequest'],
        agentRequest: {
          id: row.id,
          kind: 'secret',
          name: row.name ?? '',
          prompt: row.prompt ?? '',
          agentId: row.agentId,
          agentKind: row.agentKind,
          issueId: row.issueId ?? null,
          expiresAt: row.expiresAt,
        },
      });
    } else if (row.kind === 'machine-link') {
      out.push({
        ...common,
        kinds: ['machineLink'],
        agentRequest: {
          id: row.id,
          kind: 'machine-link',
          hint: row.hint ?? '',
          agentId: row.agentId,
          agentKind: row.agentKind,
          issueId: row.issueId ?? null,
          expiresAt: row.expiresAt,
        },
      });
    }
  }
  return out;
}

/** PAN-5541: pending agent requests as decisions, from the shared ['agent-requests'] query. */
export function usePendingAgentRequestDecisions(): { decisions: Decision[]; isFetched: boolean } {
  const polling = useNeedsYouPolling();
  const { data: rows = [], isFetched } = useQuery({
    queryKey: ['agent-requests'],
    queryFn: ({ signal }) => fetchAgentRequests(signal),
    ...polling,
    retry: false,
  });
  const decisions = agentRequestDecisions(Array.isArray(rows) ? rows : []);
  return { decisions, isFetched };
}

/** PAN-5541 D9: the conversation rows with each pending agent request's kind folded in, for local list sectioning only. */
export function withPendingAgentRequests<C extends { name: string; pendingInputCount?: number; pendingInputKinds?: ReadonlyArray<string> }>(
  conversations: readonly C[],
  requests: readonly Decision[],
): C[] {
  const kindsByOwner = new Map<string, Set<string>>();
  for (const decision of requests) {
    const request = decision.agentRequest;
    if (!request || request.agentKind !== 'conversation') continue;
    const kind = request.kind === 'secret' ? 'secretRequest' : 'machineLink';
    const set = kindsByOwner.get(request.agentId) ?? new Set<string>();
    set.add(kind);
    kindsByOwner.set(request.agentId, set);
  }
  return conversations.map((conversation) => {
    const added = kindsByOwner.get(conversation.name);
    if (!added) return conversation;
    const existing = conversation.pendingInputKinds ?? [];
    const kinds = [...new Set([...existing, ...added])];
    if (kinds.length === existing.length) return conversation;
    return { ...conversation, pendingInputKinds: kinds, pendingInputCount: kinds.length };
  });
}

/**
 * PAN-5681: the conversation rows with each pane choice menu from the
 * pending-input feed folded in as `paneChoice` or `usageLimit`, for local list
 * sectioning and the row indicator. The list read carries no pane read, so
 * without this a conversation held by the usage-limit menu looked idle.
 *
 * PAN-7057: and each permission prompt as `permissionRequest` with the time it
 * began waiting. The server folds it too; the feed here is up to a poll newer.
 */
export function withPendingPaneChoices<C extends { name: string; pendingInputCount?: number; pendingInputKinds?: ReadonlyArray<string>; approvalWaitingSince?: string }>(
  conversations: readonly C[],
  feedRows: readonly ConversationPendingInputRow[],
): C[] {
  const byName = new Map(feedRows.filter((row) => row.pendingPaneChoice || row.pendingPermission).map((row) => [row.name, row]));
  if (byName.size === 0) return [...conversations];
  return conversations.map((conversation) => {
    const row = byName.get(conversation.name);
    if (!row) return conversation;
    const existing = conversation.pendingInputKinds ?? [];
    const kinds = [...new Set([
      ...existing,
      ...(row.pendingPaneChoice ? [paneChoiceKind(row.pendingPaneChoice)] : []),
      ...(row.pendingPermission ? ['permissionRequest'] : []),
    ])];
    const since = row.pendingPermission?.since ?? conversation.approvalWaitingSince;
    if (kinds.length === existing.length && since === conversation.approvalWaitingSince) return conversation;
    return { ...conversation, pendingInputKinds: kinds, pendingInputCount: kinds.length, ...(since ? { approvalWaitingSince: since } : {}) };
  });
}

/** The shared pending-input feed rows (same query key as the decision surfaces, so no extra poll). */
export function useConversationPendingInputRows(): ConversationPendingInputRow[] {
  const polling = useNeedsYouPolling();
  const { data } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });
  return Array.isArray(data) ? data : EMPTY_PENDING_INPUT_ROWS;
}

const EMPTY_PENDING_INPUT_ROWS: ConversationPendingInputRow[] = [];

/** PAN-4946 — pending MCP OAuth sign-ins as blocking decisions, one row per approval. */
export function mcpSignInDecisions(rows: ReadonlyArray<McpSignInApproval>): Decision[] {
  return rows.map((row) => ({
    id: row.id,
    source: 'agent',
    label: row.clientName,
    kinds: ['mcpSignIn'],
    since: row.createdAt,
    blocking: true,
    mcpSignIn: row,
  }));
}

/** PAN-6517 — one blocking decision per open budget hold. */
export function budgetHoldDecisions(rows: ReadonlyArray<BudgetHoldRow>): Decision[] {
  return rows.map((row) => ({
    id: `budget-hold:${row.id}`,
    source: 'agent',
    label: `${row.issueId} paused by its ${row.scope} budget`,
    issueId: row.issueId,
    kinds: ['budgetHold'],
    since: row.createdAt,
    blocking: true,
    budgetHold: row,
  }));
}

/** PAN-7201 — one non-blocking decision per question; its id is the question's, never the asker's. */
export function agentQuestionDecisions(rows: ReadonlyArray<AgentQuestion>): Decision[] {
  return rows.map((row) => ({
    id: row.id,
    source: row.askerKind,
    label: row.title,
    // No issueId: a decision with one stands for the issue's own row. The question carries its issue.
    kinds: ['agentQuestion'],
    since: row.askedAt,
    blocking: false,
    agentQuestion: row,
  }));
}

/** PAN-5686 — one blocking decision per bot access request waiting for root. */
export function connectorRequestDecisions(rows: ReadonlyArray<ConnectorAccessRequestRow>): Decision[] {
  return rows.map((row) => ({
    id: `connector-request:${row.id}`,
    source: 'agent',
    label: `${row.name} asks to connect`,
    kinds: ['connectorRequest'],
    since: row.createdAt,
    blocking: true,
    connectorRequest: row,
  }));
}

/** PAN-5070 — one non-blocking notice per bot that paired in the last 24 h. */
export function connectorNoticeDecisions(rows: ReadonlyArray<ConnectorNoticeRow>): Decision[] {
  return rows.map((row) => ({
    id: `connector-notice:${row.id}`,
    source: 'agent',
    label: `${row.name} connected`,
    kinds: ['connectorConnected'],
    since: row.pairedAt,
    blocking: false,
    connectorNotice: row,
  }));
}

/** PAN-5093 — the disk alert as one Needs-you item; none at level `ok` or missing. */
export function diskAlertDecisions(snapshot: DiskAlertSnapshot | null): Decision[] {
  // Only a known level is an alert: `{}` from an older peer or a catch-all route must not crash Needs you.
  if (snapshot?.level !== 'warning' && snapshot?.level !== 'critical') return [];
  const critical = snapshot.level === 'critical';
  return [{
    id: 'disk-alert',
    source: 'agent',
    label: critical ? 'Disk critical' : 'Disk low',
    kinds: [critical ? 'diskCritical' : 'diskLow'],
    since: snapshot.since ?? snapshot.checkedAt ?? '',
    blocking: critical,
    diskAlert: snapshot,
  }];
}

/** PAN-5108 — one non-blocking Needs-you item per CLI whose last daily background update failed. */
export function harnessUpdateDecisions(snapshot: HarnessAutoUpdateSnapshot | null): Decision[] {
  // A server that answers in another shape (an older peer, a catch-all route) must not crash Needs you.
  if (!snapshot || !Array.isArray(snapshot.failures)) return [];
  return snapshot.failures.map((failure) => ({
    id: `harness-update:${failure.binary}`,
    source: 'agent',
    label: `${failure.label} update failed`,
    kinds: ['harnessUpdateFailed'],
    since: failure.failedAt,
    blocking: false,
    harnessUpdate: failure,
  }));
}

/** PAN-6896 — one non-blocking item while the GitHub App, or an installation of it, lacks a required row. */
export function githubAppDecisions(view: GitHubAppView | null): Decision[] {
  const check = view?.check;
  // As above: a body of another shape must not crash Needs you.
  if (!view || !check || !Array.isArray(check.missing) || !Array.isArray(check.installations)) return [];
  if (gitHubAppMissingCount(check) === 0) return [];
  return [{
    id: 'github-app',
    source: 'agent',
    label: 'GitHub App needs an update',
    kinds: ['githubAppIncomplete'],
    since: view.missingSince ?? check.checkedAt,
    blocking: false,
    githubApp: view,
  }];
}

/**
 * PAN-5091: the restart recovery offer as one Needs-you item, shown while there is something to resume or a run is in progress.
 * PAN-5342: after `pan shutdown` it also counts the agents the drain stopped.
 * PAN-5803: an unclean restart of Overdeck (`reboot`) has its own label, and a
 * terminal-backend restart now offers work agents too, so it counts sessions.
 * PAN-6884: open conversations a shutdown stopped between turns are counted apart.
 */
export function backendRestartDecisions(snapshot: BackendRestartRecoverySnapshot | null): Decision[] {
  if (!snapshot || !Array.isArray(snapshot.conversations)) return [];
  const running = snapshot.run?.state === 'running';
  // An older server sends no `agents` or `cause`.
  const count = snapshot.conversations.length + (Array.isArray(snapshot.agents) ? snapshot.agents.length : 0);
  const idle = Array.isArray(snapshot.idle) ? snapshot.idle.length : 0;
  if (count === 0 && idle === 0 && !running) return [];
  const idleSessions = `${idle} idle ${idle === 1 ? 'conversation' : 'conversations'}`;
  const sessions = `${count} ${count === 1 ? 'session' : 'sessions'}`;
  let label: string;
  if (!running && count === 0) {
    label = `Shutdown stopped ${idleSessions}`;
  } else if (running && count === 0) {
    label = snapshot.cause === 'shutdown'
      ? 'Resuming the sessions shutdown stopped'
      : snapshot.cause === 'reboot'
        ? 'Resuming the sessions an unclean restart stopped'
        : 'Resuming sessions after a terminal-backend restart';
  } else {
    label = snapshot.cause === 'shutdown'
      ? `Resume the ${sessions} shutdown ${idle > 0 ? 'interrupted' : 'stopped'}${idle > 0 ? ` (${idleSessions} also stopped)` : ''}`
      : snapshot.cause === 'reboot'
        ? `${sessions} stopped by an unclean restart`
        : `${sessions} stopped when the terminal backend restarted`;
  }
  return [{
    id: 'backend-restart',
    source: 'agent',
    label,
    kinds: ['backendRestart'],
    since: snapshot.lostAt ?? snapshot.run?.startedAt ?? '',
    blocking: false,
    backendRestart: snapshot,
  }];
}

/**
 * PAN-5856: every session stopped at the usage-limit menu as one blocking
 * Needs-you item, shown while something is held or a resume run is in progress.
 */
export function usageLimitHoldDecisions(snapshot: UsageLimitHoldSnapshot | null): Decision[] {
  if (!snapshot || !Array.isArray(snapshot.entries)) return [];
  const running = snapshot.run?.state === 'running';
  if (snapshot.entries.length === 0 && !running) return [];
  const since = snapshot.entries.map((entry) => entry.since).sort()[0] ?? snapshot.run?.startedAt ?? '';
  return [{
    id: 'usage-limit-hold',
    source: 'agent',
    label: usageLimitHoldLabel(snapshot),
    kinds: ['usageLimit'],
    since,
    blocking: true,
    usageLimitHold: snapshot,
  }];
}

/** PAN-4651 D-4651-15 — `GET /api/fleet/needs-you`: what waits on the operator on each online linked machine. */
export interface FleetNeedsYouMachine {
  environmentId: string;
  label: string;
  conversations: ConversationPendingInputRow[];
  agents: Array<{ id: string; issueId: string | null; pendingInputKinds: string[] }>;
}

/** PAN-5111 — a linked machine whose Needs-You this machine could not fetch within the last hour. */
export interface UnreachableMachineRow {
  environmentId: string;
  label: string;
  since: string;
  reason: string;
}

export interface FleetNeedsYou {
  machines: FleetNeedsYouMachine[];
  unreachable: UnreachableMachineRow[];
}

const EMPTY_FLEET: FleetNeedsYou = { machines: [], unreachable: [] };

export function fetchFleetNeedsYou(signal?: AbortSignal): Promise<FleetNeedsYou> {
  return fetchWithTimeout('/api/fleet/needs-you', { signal })
    .then((res) => (res.ok ? res.json() : EMPTY_FLEET))
    .then((body: { machines?: unknown; unreachable?: unknown }) => ({
      machines: Array.isArray(body?.machines) ? body.machines as FleetNeedsYouMachine[] : [],
      unreachable: Array.isArray(body?.unreachable) ? body.unreachable as UnreachableMachineRow[] : [],
    }))
    .catch(() => EMPTY_FLEET);
}

/** PAN-5111 — one non-blocking "Can't reach" item per unreachable linked machine. */
export function unreachableMachineDecisions(rows: ReadonlyArray<UnreachableMachineRow>): Decision[] {
  return rows.map((row) => ({
    id: `unreachable:${row.environmentId}`,
    source: 'agent',
    label: `Can't reach ${row.label}`,
    kinds: ['machineUnreachable'],
    since: row.since,
    blocking: false,
    machineLabel: row.label,
    unreachableMachine: row,
  }));
}

/** Linked machines' rows as decisions: names become `@<env>/<name>`, each labelled with its machine. */
export function fleetDecisions(machines: ReadonlyArray<FleetNeedsYouMachine>): Decision[] {
  const out: Decision[] = [];
  for (const machine of machines) {
    for (const c of Array.isArray(machine.conversations) ? machine.conversations : []) {
      const kinds = conversationKinds(c);
      if (kinds.length === 0) continue;
      out.push({
        id: `@${machine.environmentId}/${c.name}`,
        source: 'conversation',
        label: c.title || c.name,
        issueId: c.issueId ?? undefined,
        kinds,
        harness: c.harness ?? null,
        pendingAskUserQuestion: c.pendingAskUserQuestion,
        pendingProposedPlan: c.pendingProposedPlan,
        pendingPaneChoice: c.pendingPaneChoice,
        permissionSummary: permissionSummary(c),
        permissionCommand: permissionCommand(c),
        permissionView: conversationPermissionView(c),
        since: conversationSince(c),
        blocking: isBlockingDecision(kinds),
        heldKickoffFocus: c.heldKickoff?.focus,
        machineLabel: machine.label,
        remote: true,
      });
    }
    for (const agent of Array.isArray(machine.agents) ? machine.agents : []) {
      if (agent.pendingInputKinds.length === 0) continue;
      out.push({
        id: `@${machine.environmentId}/${agent.id}`,
        source: 'agent',
        label: formatIssueRef(agent.issueId ?? undefined, undefined) ?? agent.id,
        issueId: agent.issueId ?? undefined,
        kinds: agent.pendingInputKinds,
        since: '',
        blocking: isBlockingDecision(agent.pendingInputKinds),
        machineLabel: machine.label,
        remote: true,
      });
    }
  }
  return out;
}

/**
 * The same union in `PendingInputSubject` shape, as a drop-in for every consumer
 * of `selectPendingInputSubjects`. Those consumers carry real dedup and
 * answered/dismissed logic that must keep working — the only defect is that the
 * selector cannot see conversations, so widen the source rather than rewrite them.
 */
export function usePendingInputSubjects(): PendingInputSubject[] {
  const polling = useNeedsYouPolling();
  const agentSubjects = useDashboardStore(selectPendingInputSubjects);
  const { data: convRows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });

  return useMemo(() => {
    const out: PendingInputSubject[] = [...agentSubjects];
    // The REST door can hand back a non-array (error body served with 200, a
    // shape change upstream). Iterating that throws inside a useMemo and takes
    // down every surface built on this hook, so coerce before the loop.
    for (const c of Array.isArray(convRows) ? convRows : []) {
      const kinds = conversationKinds(c);
      if (kinds.length === 0) continue;
      out.push({
        agentId: c.name,
        source: 'conversation',
        issueId: c.issueId ?? undefined,
        kinds,
        pendingAskUserQuestion: c.pendingAskUserQuestion,
        pendingProposedPlan: c.pendingProposedPlan,
        permissionRequestIds: [],
        permissionSummary: permissionSummary(c),
        permissionCommand: permissionCommand(c),
        permissionView: conversationPermissionView(c),
        conversationTitle: c.title ?? undefined,
        since: conversationSince(c),
      });
    }
    return out;
  }, [agentSubjects, convRows]);
}

export function useDecisions(): Decision[] {
  const polling = useNeedsYouPolling();
  const agentSubjects = useDashboardStore(selectPendingInputSubjects);
  const issues = useDashboardStore(selectIssues);
  const titleByIssueId = useMemo(() => {
    const titles = new Map<string, string>();
    for (const issue of issues as Array<{ id?: string; title?: string }>) {
      if (issue?.id && issue.title) titles.set(issue.id, issue.title);
    }
    return titles;
  }, [issues]);

  // Same query key as usePendingInputDialogs so react-query dedupes the poll
  // rather than doubling it.
  const { data: convRows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });

  // PAN-4651 D-4651-15 — linked machines' rows, served from this machine's cache (no cross-machine poll).
  const { data: fleet = EMPTY_FLEET } = useQuery({
    queryKey: ['fleet-needs-you'],
    queryFn: ({ signal }) => fetchFleetNeedsYou(signal),
    ...polling,
  });

  // PAN-4941 — pending agent requests (secret requests), never a value.
  // PAN-5541 D12: retry false, so a failed refetch keeps the last good rows
  // rather than retrying into a visible gap.
  const { data: agentRequestRows = [] } = useQuery({
    queryKey: ['agent-requests'],
    queryFn: ({ signal }) => fetchAgentRequests(signal),
    ...polling,
    retry: false,
  });

  // PAN-5093 — fetchDiskAlert throws on failure, so a rejected refetch keeps
  // the last successful snapshot instead of hiding an active alert.
  const { data: diskAlert } = useQuery({
    queryKey: DISK_ALERT_QUERY_KEY,
    queryFn: ({ signal }) => fetchDiskAlert(signal),
    ...usePageStatusPolling('diskAlert', 10_000),
    retry: false,
  });

  // PAN-5108 — like the disk alert, a rejected refetch keeps the last snapshot.
  const { data: harnessAutoUpdate } = useQuery({
    queryKey: HARNESS_AUTO_UPDATE_QUERY_KEY,
    queryFn: ({ signal }) => fetchHarnessAutoUpdate(signal),
    ...usePageStatusPolling('harnessAutoUpdate', 60_000),
    retry: false,
  });

  // PAN-6896: the same query as Settings → GitHub.
  const { data: githubApp } = useQuery({
    queryKey: GITHUB_APP_QUERY_KEY,
    queryFn: ({ signal }) => loadGitHubApp(signal),
    refetchInterval: 60_000,
    retry: false,
  });

  // PAN-5091: like the disk alert, a rejected refetch keeps the last snapshot.
  const { data: backendRestart } = useQuery({
    queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY,
    queryFn: ({ signal }) => fetchBackendRestartRecovery(signal),
    ...polling,
    retry: false,
  });

  // PAN-5856: like the restart offer, a rejected refetch keeps the last snapshot.
  const { data: usageLimitHold } = useQuery({
    queryKey: USAGE_LIMIT_HOLD_QUERY_KEY,
    queryFn: ({ signal }) => fetchUsageLimitHold(signal),
    ...polling,
    retry: false,
  });
  useEffect(() => publishUsageLimitHold(usageLimitHold), [usageLimitHold]); // PAN-6057: rows' Limited marks
  // PAN-6057 D-9: near-limit rows from the snapshot; warn_percent from the cached settings (no fetch here).
  const planUsage = useDashboardStore(selectPlanUsage);
  const { data: settingsData } = useQuery<SettingsConfig>({ queryKey: ['settings'], enabled: false });
  const warnPercent = settingsData?.usage?.warn_percent ?? 80;
  const dismissedAlerts = useDismissedPlanUsageAlerts();

  // PAN-4946 — only a root viewer (this machine's own session or the internal
  // token) can decide an MCP sign-in; a paired device never polls for one.
  const { data: anywhereStatus } = useQuery({
    queryKey: ANYWHERE_STATUS_QUERY_KEY,
    queryFn: loadAnywhereStatus,
    staleTime: 60_000,
    retry: false,
  });
  const canSeeMcpSignIns = anywhereStatus?.viewer?.kind === 'root-session' || anywhereStatus?.viewer?.kind === 'internal-token';
  const { data: mcpSignInApprovals = [] } = useQuery({
    queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY,
    queryFn: ({ signal }) => fetchMcpSignInApprovals(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });
  // PAN-5686 — bot access requests, root only like MCP sign-ins.
  const { data: connectorAccessRequests = [] } = useQuery({
    queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectorAccessRequests(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });
  // PAN-5070 — same stale-cache reason as the MCP sign-in block above.
  const { data: connectorNotices = [] } = useQuery({
    queryKey: BOTS_CONNECTOR_NOTICES_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectorNotices(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });

  // PAN-6517 — budget holds, root only: both budget routes refuse every other credential.
  const { data: budgetHolds = [] } = useQuery({
    queryKey: BUDGET_HOLDS_QUERY_KEY,
    queryFn: ({ signal }) => fetchBudgetHolds(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });

  const { questions } = useAgentQuestionFeed();
  const derivedIssueStates = useDashboardStore((s) => s.derivedIssueStateByIssueId);

  return useMemo(() => {
    const out: Decision[] = [...fleetDecisions(fleet.machines), ...unreachableMachineDecisions(fleet.unreachable)];
    // PAN-5856 D9: a held session keeps only the kinds with their own payload;
    // the usage-limit hold row stands for the menu.
    const heldIds = new Set((Array.isArray(usageLimitHold?.entries) ? usageLimitHold.entries : []).map((entry) => entry.id));
    const ownKinds = (id: string, kinds: ReadonlyArray<string>): ReadonlyArray<string> =>
      (heldIds.has(id) ? heldSubjectKinds(kinds) : kinds);

    for (const s of agentSubjects) {
      const kinds = ownKinds(s.agentId, s.kinds);
      if (kinds.length === 0) continue;
      const issueTitle = s.issueId ? titleByIssueId.get(s.issueId) : undefined;
      out.push({
        id: s.agentId,
        source: 'agent',
        label: formatIssueRef(s.issueId, issueTitle) ?? s.agentId,
        issueId: s.issueId,
        issueTitle,
        kinds,
        pendingAskUserQuestion: s.pendingAskUserQuestion,
        pendingProposedPlan: s.pendingProposedPlan,
        since: s.since,
        blocking: isBlockingDecision(kinds),
        pendingQuestionPrompt: s.pendingQuestionPrompt,
        pendingQuestionReason: s.pendingQuestionReason,
        turnEndAssessment: s.turnEndAssessment,
        permissionView: s.permissionView,
      });
    }

    for (const c of convRows) {
      // The REST door may report a payload without spelling out its kind; derive
      // the kind so a conversation is never dropped for lacking one.
      const kinds = ownKinds(c.name, conversationKinds(c));
      if (kinds.length === 0) continue;
      const issueTitle = c.issueId ? titleByIssueId.get(c.issueId) : undefined;
      out.push({
        id: c.name,
        source: 'conversation',
        label: c.title || c.name,
        issueId: c.issueId ?? undefined,
        issueTitle,
        kinds,
        harness: c.harness ?? null,
        pendingAskUserQuestion: c.pendingAskUserQuestion,
        pendingProposedPlan: c.pendingProposedPlan,
        pendingPaneChoice: heldIds.has(c.name) ? undefined : c.pendingPaneChoice,
        permissionSummary: permissionSummary(c),
        permissionCommand: permissionCommand(c),
        permissionView: conversationPermissionView(c),
        since: conversationSince(c),
        blocking: isBlockingDecision(kinds),
        heldKickoffFocus: c.heldKickoff?.focus,
      });
    }

    out.push(...agentRequestDecisions(Array.isArray(agentRequestRows) ? agentRequestRows : []));
    out.push(...agentQuestionDecisions(questions));
    out.push(...diskAlertDecisions(diskAlert ?? null));
    out.push(...harnessUpdateDecisions(harnessAutoUpdate ?? null));
    out.push(...githubAppDecisions(githubApp ?? null));
    out.push(...backendRestartDecisions(backendRestart ?? null));
    out.push(...usageLimitHoldDecisions(usageLimitHold ?? null));
    out.push(...planUsageAlertDecisions(planUsage, warnPercent, dismissedAlerts));
    out.push(...operatorPushDecisions(derivedIssueStates, titleByIssueId));
    // PAN-4946 review — a disabled query still returns its last cached rows
    // (`enabled: false` only stops refetching), so a viewer that just dropped
    // from root to device could otherwise still see a stale approval's detail.
    if (canSeeMcpSignIns) {
      out.push(...mcpSignInDecisions(Array.isArray(mcpSignInApprovals) ? mcpSignInApprovals : []));
      out.push(...connectorRequestDecisions(Array.isArray(connectorAccessRequests) ? connectorAccessRequests : []));
      out.push(...connectorNoticeDecisions(Array.isArray(connectorNotices) ? connectorNotices : []));
      out.push(...budgetHoldDecisions(Array.isArray(budgetHolds) ? budgetHolds : []));
    }

    // Blocking first, then oldest first — the longest-stalled agent is the one
    // costing the most.
    out.sort((a, b) => {
      if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
      if (a.since === b.since) return a.id.localeCompare(b.id);
      return a.since.localeCompare(b.since);
    });
    return out;
  }, [agentSubjects, convRows, fleet, agentRequestRows, questions, mcpSignInApprovals, connectorAccessRequests, connectorNotices, budgetHolds, canSeeMcpSignIns, titleByIssueId, diskAlert, harnessAutoUpdate, githubApp, backendRestart, usageLimitHold, planUsage, warnPercent, dismissedAlerts, derivedIssueStates]);
}

/** PAN-6220 FR-2: whether the decision feeds have answered, so a phone screen can tell loading from empty. */
export interface DecisionsFreshness {
  /** This page's live snapshot has applied and the conversation feed has succeeded at least once. */
  loaded: boolean;
  /** The `/ws/rpc` stream is live now. */
  live: boolean;
  /** Epoch ms of the conversation feed's last success; 0 before one. */
  conversationsAt: number;
  /** Refetch the conversation feed now. */
  refresh(): void;
}

export function useDecisionsFreshness(): DecisionsFreshness {
  const polling = useNeedsYouPolling();
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot);
  const live = useConnectionPhase() === 'live';
  const { dataUpdatedAt, refetch } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });
  // cancelRefetch false: never cancel a first fetch that is still in flight (react-query's default cancels it).
  // The React Compiler memoizes this hook; no manual useCallback (lint:manual-memo).
  const refresh = (): void => { void refetch({ cancelRefetch: false }); };
  return { loaded: liveSnapshot && dataUpdatedAt > 0, live, conversationsAt: dataUpdatedAt, refresh };
}
