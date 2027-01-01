/**
 * Every kind of decision that waits for the operator, and the one place that makes them from the
 * feeds behind "Needs you" (PAN-7283). Pure: the page and the server call it with what each of them
 * read, so neither can know a decision kind that the other lacks.
 */
import type { BackendRestartRecoverySnapshot } from './backend-restart-recovery';
import type { DerivedIssueState, DerivedOperatorPush } from './derived-issue-state';
import type { DiskAlertSnapshot } from './disk-alert';
import { gitHubAppMissingCount, type GitHubAppView } from './github-app';
import type { HarnessAutoUpdateFailure, HarnessAutoUpdateSnapshot } from './harness-auto-update';
import {
  actionableKinds,
  type ConversationPendingInputRow,
  conversationPendingInputSubjects,
  formatIssueRef,
  type PendingInputSource,
  type PendingInputSubject,
  type PendingPaneChoice,
  type PermissionPromptView,
} from './needs-you-input';
import { type PlanHomeDrift, type PlanHomeDriftSnapshot, planHomeDriftTitle } from './plan-home-drift';
import type { PlanUsageSnapshot, PlanUsageWindow } from './plan-usage';
import { nearLimitWindows } from './plan-usage-limits';
import { connectionBreakSentence, type ConnectionBreakEntry, type ConnectionBreakSnapshot } from './connection-break.js';
import type { UsageLimitHoldSnapshot } from './usage-limit-hold';

/** Issue id to title. A `Map` is one; the server passes its issue cache. */
export type IssueTitles = Pick<ReadonlyMap<string, string>, 'get'>;

// ─── What the feeds hold ─────────────────────────────────────────────────────

/** A pending MCP OAuth sign-in. */
export interface McpSignInApproval {
  id: string;
  clientId: string;
  clientName: string;
  redirectHost: string;
  requestedLevel: string;
  createdAt: string;
  expiresAt: string;
  /** PAN-6240 D-8: the client registered through the shared address mcp.overdeck.ai. */
  sharedAddress: boolean;
  /** PAN-6231: how the sign-in reached the dashboard (`null` = a local request), and the caller's IP. */
  ingress: 'funnel' | 'relay' | 'gateway' | null;
  clientIp: string;
  /** PAN-6283: the server proved the caller is on this machine. */
  fromThisMachine: boolean;
}

export interface ConnectorAccessRequestRow {
  id: string;
  name: string;
  platform: string;
  scopes: string[];
  code: string;
  createdAt: string;
  expiresAt: string;
}

export interface ConnectorNoticeRow {
  id: string;
  connectorId: string;
  name: string;
  scopes: string[];
  pairedAt: string;
}

/** PAN-7895 — a channel or space where the owner used Overdeck and has not looked at the people yet. */
export interface ChatPlaceNoticeRow {
  provider: 'slack' | 'google-chat';
  workspaceId: string;
  place: string;
  /** The name of the place, written by other people; null when the service gave none. */
  label: string | null;
  offeredAt: string;
}

export type BudgetHoldScope = 'run' | 'project' | 'book';
export type BudgetHoldReason = 'spend-exhausted' | 'reservation-short' | 'time-exhausted' | 'retries-exhausted' | 'pricing-unknown' | 'limits-unreadable';

export interface BudgetHoldRow {
  id: string;
  issueId: string;
  projectKey: string;
  scope: BudgetHoldScope;
  scopeKey: string;
  reason: BudgetHoldReason;
  detail: { metric?: 'usd' | 'minutes' | 'retries'; settled?: number; inFlight?: number; limit?: number; estimate?: number; used?: number; field?: string; model?: string; launch?: string; launchRole?: string };
  createdAt: string;
}

/** PAN-7866 — the budget reservation of a worker or specialist launch, as `GET /api/budgets/holds` lists it. */
export interface BudgetReservationRow {
  id: string;
  agentId: string;
  issueId: string;
  role: string;
  /** What was reserved at launch: an estimate. */
  estimateUsd: number;
  /** What the agent recorded since then. Never add it to the estimate. */
  recordedUsd: number;
  /** The part of an open reservation that still counts against the budget. */
  heldUsd: number;
  status: 'open' | 'settled';
  settleReason: string | null;
  agentState: 'running' | 'stopped' | 'unknown';
  checkpoint: 'not-due' | 'requested' | 'undelivered' | 'reported' | 'stopped';
  checkpointAt: string | null;
  deadlineAt: string | null;
  reservedAt: string;
  settledAt: string | null;
}

/** PAN-7866 — a live worker's open reservation, as its waiting parent sees it. */
export interface WorkerReservation {
  reservedUsd: number;
  recordedUsd: number;
  checkpointRequestedAt: string | null;
}

/** PAN-7866 — what happens after an operator resumed a hold; `launchRole` is absent for a work agent. */
export function budgetResumeNextStep(launchRole?: string): string {
  switch (launchRole) {
    case undefined: return 'Start the issue again to continue.';
    case 'review': return 'Overdeck starts the review again by itself.';
    case 'worker': return 'Start the worker again.';
    default: return `The next ${launchRole} launch can start.`;
  }
}

/** PAN-8361 — where an answer goes once the asker has ended. The places are tried in this order. */
export interface AgentQuestionRoute {
  /** The asker can be woken. */
  wakes: boolean;
  /** Else the answer becomes a comment on this issue, which others can read. */
  issueId: string | null;
  /** The Flywheel runs, and gets what became a comment, or what no issue can take. */
  flywheel: boolean;
}

/** PAN-7201 — a question an agent asked without stopping. */
export interface AgentQuestion {
  id: string;
  askerKind: 'agent' | 'conversation';
  askerId: string;
  askerLabel: string;
  askerEnded: boolean;
  issueId: string | null;
  title: string;
  context: string;
  choices: Array<{ label: string; effect: string }>;
  recommended: number | null;
  careful: boolean;
  link: string | null;
  allowFreeAnswer: boolean;
  askedAt: string;
  status: 'open' | 'sending' | 'sent';
  answer: string | null;
  lastError: string | null;
  /** PAN-8359: Codex asked with its own tool and goes on working. Absent for a question from `pan ask`. */
  source?: 'codex';
  /**
   * The conversation has ended (its stored status), and an answer starts it again. Absent when an answer does not.
   * An answer also starts one whose status is active but whose process is gone; this field does not show that.
   */
  answerResumes?: boolean;
  /** PAN-8361: only when the asker has ended. Without it (an older server), nobody can take an answer. */
  answerRoute?: AgentQuestionRoute;
}

export interface AgentQuestionFeed {
  questions: AgentQuestion[];
  /** Questions that ended lately: an older mention of one is no longer open. */
  endedIds: string[];
}

const ISSUE_ID = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const QUESTION_ID = /\bq-[0-9a-f]{8}\b/g;

/** The issues a question is about: the asker's own, and any its title names. The Flywheel has none of its own. */
export function questionIssueIds(question: Pick<AgentQuestion, 'issueId' | 'title'>): string[] {
  return [...new Set([...(question.issueId ? [question.issueId.toUpperCase()] : []), ...(question.title.match(ISSUE_ID) ?? [])])];
}

/** The question ids a Flywheel needs-you item names that Overdeck knows, open or ended. Its card stands for the item. */
export function namedQuestionIds(text: string, feed: AgentQuestionFeed): string[] {
  return (text.match(QUESTION_ID) ?? []).filter((id) => feed.endedIds.includes(id) || feed.questions.some((q) => q.id === id));
}

/** PAN-4941, PAN-4942 — a pending agent request as `GET /api/agent-requests` serves it (never a value). */
export interface AgentRequestRow {
  id: string;
  kind: 'secret' | 'machine-link' | 'sign-in';
  agentId: string;
  agentKind: 'agent' | 'conversation';
  /** The caller's issue id, or null. */
  issueId?: string | null;
  label: string;
  /** The secret's name, or the site of a sign-in. */
  name?: string;
  /** What the secret is for, or why the agent needs the sign-in. */
  prompt?: string;
  /** Machine-link requests only. */
  hint?: string;
  /** Only for a sign-in in Overdeck's browser. */
  tabId?: string;
  /** PAN-7838: why that sign-in must be in Overdeck's browser. */
  why?: string;
  /** PAN-7838: the page to open in the person's own browser, of every other sign-in and of some secret requests. */
  url?: string;
  createdAt: string;
  expiresAt: string;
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

/** What the GitHub App check says, without what only its settings page shows. */
export type GitHubAppGap = Pick<GitHubAppView, 'check' | 'missingSince'>;

export interface PlanUsageAlert {
  provider: string;
  providerName: string;
  window: PlanUsageWindow;
}

// ─── The decision ────────────────────────────────────────────────────────────

interface AgentRequestAsker {
  agentId: string;
  agentKind: 'agent' | 'conversation';
}

/** One pending sign-in: in the person's own browser at `url` (PAN-7838), or on a tab of Overdeck's (PAN-7797). */
export interface NeedsYouSignIn extends AgentRequestAsker {
  id: string;
  site: string;
  reason: string;
  /** Empty for a sign-in in the person's own browser. */
  tabId: string;
  /** The page to open in the person's own browser, or null. */
  url: string | null;
  /** Why it must be in Overdeck's browser; null when it need not, and in a row from an older machine. */
  why: string | null;
}

/**
 * PAN-7797 — the pending sign-ins of one issue in one browser, or of one agent or conversation without an issue.
 * `id` names the group, so it stays the same when another sign-in joins; every other field is the oldest sign-in's.
 */
export interface NeedsYouSignInGroup extends AgentRequestAsker {
  id: string;
  kind: 'sign-in';
  /** Where the person signs in; every sign-in of a group is in the same place. */
  browser: 'own' | 'overdeck';
  issueId: string | null;
  expiresAt: string;
  /** Oldest first, never empty. */
  signIns: NeedsYouSignIn[];
}

/** The sign-in screen, its phone route and `isSignInGroupId` rely on it: a group with this prefix has tabs to show. */
const SIGN_IN_GROUP_PREFIX = 'sign-in:';
const OWN_SIGN_IN_GROUP_PREFIX = 'own-sign-in:';

/** Whether an agent request id names a group of sign-ins on tabs of Overdeck's browser. */
export function isSignInGroupId(id: string | null | undefined): id is string {
  return id?.startsWith(SIGN_IN_GROUP_PREFIX) ?? false;
}

/** Who waits for the answer: every asker of a group of sign-ins, else the one that asked. */
export function agentRequestAskers(request: NonNullable<NeedsYouDecision['agentRequest']>): readonly AgentRequestAsker[] {
  return request.kind === 'sign-in' ? request.signIns : [request];
}

export interface NeedsYouDecision {
  /** The subject id `requestReopen` routes on: an agent id or a conversation name. */
  id: string;
  source: PendingInputSource;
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
  /** PAN-4941, PAN-4942, PAN-7797 — set on an agent request row; DecisionCard renders AgentRequestCard for it. */
  agentRequest?:
    | { id: string; kind: 'secret'; name: string; prompt: string; url: string | null; agentId: string; agentKind: 'agent' | 'conversation'; issueId: string | null; expiresAt: string }
    | { id: string; kind: 'machine-link'; hint: string; agentId: string; agentKind: 'agent' | 'conversation'; issueId: string | null; expiresAt: string }
    | NeedsYouSignInGroup;
  /** PAN-4946 — set on an MCP OAuth sign-in waiting for a decision. */
  mcpSignIn?: McpSignInApproval;
  /** PAN-5093 — set on the disk alert decision; the card ignores `source`. */
  diskAlert?: DiskAlertSnapshot;
  /** PAN-5111: a linked machine this machine could not fetch Needs-You from. */
  unreachableMachine?: UnreachableMachineRow;
  /** PAN-5108 — set on a harness update failure; the card ignores `source`. */
  harnessUpdate?: HarnessAutoUpdateFailure;
  /** PAN-7324 — set on a plan home whose planning files no longer reach its upstream; the card ignores `source`. */
  planHomeDrift?: PlanHomeDrift;
  /** PAN-6896 — set when the GitHub App lacks something; the card ignores `source`. */
  githubApp?: GitHubAppGap;
  /** PAN-5091: set on the terminal-backend restart recovery offer; the card ignores `source`. */
  backendRestart?: BackendRestartRecoverySnapshot;
  /** PAN-5856: set on the one usage-limit hold decision; UsageLimitHoldCard renders it. */
  usageLimitHold?: UsageLimitHoldSnapshot;
  /** PAN-6057: a plan window at or above usage.warn_percent; PlanUsageAlertCard renders it. */
  planUsageAlert?: PlanUsageAlert;
  /** PAN-5070 — set on a connector-paired notice; the card ignores `source`. */
  connectorNotice?: ConnectorNoticeRow;
  /** PAN-7895 — set on a "People to allow" notice; the card ignores `source`. */
  chatPlace?: ChatPlaceNoticeRow;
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
  // PAN-7797 — the agent keeps off its tab until the operator signed in or declined.
  'signInRequest',
  // PAN-4946 — an MCP client cannot proceed until its sign-in is approved or denied.
  'mcpSignIn',
  // PAN-5686 — a bot's connector waits on this machine until root approves or denies its request.
  'connectorRequest',
  // PAN-5093 — free disk is critical; writes can fail mid-write soon.
  'diskCritical',
  // PAN-6517 — no work agent of the issue starts again until an operator resumes the budget.
  'budgetHold',
  // PAN-7651 — the session does nothing until somebody sends it a message.
  'connectionBroke',
  // PAN-7128 — nothing is reviewed until the operator pushes the branch.
  'awaitingPush',
]);

export function isBlockingDecision(kinds: ReadonlyArray<string>): boolean {
  return kinds.some((k) => BLOCKING_KINDS.has(k));
}

// ─── One builder per feed ────────────────────────────────────────────────────

/** "Sign in to Slack and GitHub for PAN-6604": each site once, and only their number from three on. */
function signInTitle(sites: readonly string[], who: string): string {
  const named = [...new Map(sites.map((site) => [site.toLowerCase(), site])).values()];
  return `Sign in to ${named.length > 2 ? `${named.length} sites` : named.join(' and ')} for ${who}`;
}

/** PAN-7797: one blocking decision per group of pending sign-ins. */
function signInDecisions(rows: ReadonlyArray<AgentRequestRow>): NeedsYouDecision[] {
  const groups = new Map<string, AgentRequestRow[]>();
  for (const row of [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const id = `${row.url ? OWN_SIGN_IN_GROUP_PREFIX : SIGN_IN_GROUP_PREFIX}${row.issueId ? row.issueId.toUpperCase() : `${row.agentKind}:${row.agentId}`}`;
    groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  return [...groups].map(([id, group]) => {
    const oldest = group[0]!;
    return {
      id,
      source: oldest.agentKind,
      label: signInTitle(group.map((row) => row.name ?? ''), oldest.issueId?.toUpperCase() ?? oldest.label),
      kinds: ['signInRequest'],
      since: oldest.createdAt,
      blocking: true,
      agentRequest: {
        id,
        kind: 'sign-in',
        browser: oldest.url ? 'own' : 'overdeck',
        agentId: oldest.agentId,
        agentKind: oldest.agentKind,
        issueId: oldest.issueId ?? null,
        expiresAt: oldest.expiresAt,
        signIns: group.map((row) => ({
          id: row.id,
          site: row.name ?? '',
          reason: row.prompt ?? '',
          tabId: row.tabId ?? '',
          url: row.url ?? null,
          why: row.why ?? null,
          agentId: row.agentId,
          agentKind: row.agentKind,
        })),
      },
    };
  });
}

/**
 * Pending agent requests as blocking decisions: one per secret and machine-link request (D-9), and one per
 * group of sign-ins (PAN-7797). Other kinds are skipped.
 */
export function agentRequestDecisions(rows: ReadonlyArray<AgentRequestRow>): NeedsYouDecision[] {
  const out: NeedsYouDecision[] = [];
  for (const row of rows) {
    const common: Omit<NeedsYouDecision, 'kinds' | 'agentRequest'> = {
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
          url: row.url ?? null,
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
  return [...out, ...signInDecisions(rows.filter((row) => row.kind === 'sign-in'))];
}

/** PAN-4946 — pending MCP OAuth sign-ins as blocking decisions, one row per approval. */
export function mcpSignInDecisions(rows: ReadonlyArray<McpSignInApproval>): NeedsYouDecision[] {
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
export function budgetHoldDecisions(rows: ReadonlyArray<BudgetHoldRow>): NeedsYouDecision[] {
  return rows.map((row) => ({
    id: `budget-hold:${row.id}`,
    source: 'agent',
    label: row.detail.launch === undefined ? `${row.issueId} paused by its ${row.scope} budget` : `${row.issueId} cannot start ${row.detail.launch}: ${row.scope} budget`,
    issueId: row.issueId,
    kinds: ['budgetHold'],
    since: row.createdAt,
    blocking: true,
    budgetHold: row,
  }));
}

/** PAN-7201 — one non-blocking decision per question; its id is the question's, never the asker's. */
export function agentQuestionDecisions(rows: ReadonlyArray<AgentQuestion>): NeedsYouDecision[] {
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
export function connectorRequestDecisions(rows: ReadonlyArray<ConnectorAccessRequestRow>): NeedsYouDecision[] {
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
export function connectorNoticeDecisions(rows: ReadonlyArray<ConnectorNoticeRow>): NeedsYouDecision[] {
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

/** PAN-7895 — one non-blocking notice per place. The label leaves the name out: agents can read it, and other people wrote the name. */
export function chatPlaceDecisions(rows: ReadonlyArray<ChatPlaceNoticeRow>): NeedsYouDecision[] {
  return rows.map((row) => ({
    id: `chat-place:${row.provider}:${row.workspaceId}:${row.place}`,
    source: 'agent',
    label: 'People to allow',
    kinds: ['chatPlace'],
    since: row.offeredAt,
    blocking: false,
    chatPlace: row,
  }));
}

/** PAN-5093 — the disk alert as one Needs-you item; none at level `ok` or missing. */
export function diskAlertDecisions(snapshot: DiskAlertSnapshot | null): NeedsYouDecision[] {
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
export function harnessUpdateDecisions(snapshot: HarnessAutoUpdateSnapshot | null): NeedsYouDecision[] {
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

/** PAN-7324 — one non-blocking item per plan home that drifts from its upstream. */
export function planHomeDriftDecisions(snapshot: PlanHomeDriftSnapshot | null): NeedsYouDecision[] {
  // As above: a body of another shape must not crash Needs you.
  if (!snapshot || !Array.isArray(snapshot.homes)) return [];
  return snapshot.homes.map((home: PlanHomeDrift) => ({
    id: `plan-home-drift:${home.project}`,
    source: 'agent',
    label: `${home.name}: ${planHomeDriftTitle(home)}`,
    kinds: ['planHomeDrift'],
    since: home.since,
    blocking: false,
    planHomeDrift: home,
  }));
}

/** PAN-6896 — one non-blocking item while the GitHub App, or an installation of it, lacks a required row. */
export function githubAppDecisions(view: GitHubAppGap | null): NeedsYouDecision[] {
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
 * PAN-5091: the restart recovery offer as one Needs-you item, shown while interrupted work waits for the operator.
 * PAN-5342: after `pan shutdown` it also counts the agents the drain stopped.
 * PAN-5803: an unclean restart of Overdeck (`reboot`) has its own label, and a
 * terminal-backend restart now offers work agents too, so it counts sessions.
 * PAN-6884: open conversations a shutdown stopped between turns are counted apart.
 * PAN-7478: those alone, or a run that is going, ask nothing of a person. The top bar's Resume control shows only the run (PAN-7512).
 */
export function backendRestartDecisions(snapshot: BackendRestartRecoverySnapshot | null): NeedsYouDecision[] {
  if (!snapshot || !Array.isArray(snapshot.conversations) || snapshot.run?.state === 'running') return [];
  // An older server sends no `agents` or `cause`.
  const count = snapshot.conversations.length + (Array.isArray(snapshot.agents) ? snapshot.agents.length : 0);
  if (count === 0) return [];
  const idle = Array.isArray(snapshot.idle) ? snapshot.idle.length : 0;
  const sessions = `${count} ${count === 1 ? 'session' : 'sessions'}`;
  const label = snapshot.cause === 'shutdown'
    ? `Resume the ${sessions} shutdown ${idle > 0 ? `interrupted (${idle} idle ${idle === 1 ? 'conversation' : 'conversations'} also stopped)` : 'stopped'}`
    : snapshot.cause === 'reboot'
      ? `${sessions} stopped by an unclean restart`
      : `${sessions} stopped when the terminal backend restarted`;
  return [{
    id: 'backend-restart',
    source: 'agent',
    label,
    kinds: ['backendRestart'],
    since: snapshot.lostAt ?? '',
    blocking: false,
    backendRestart: snapshot,
  }];
}

/**
 * PAN-5856: every session stopped at the usage-limit menu as one blocking
 * Needs-you item, shown while something is held or a resume run is in progress.
 */
export function usageLimitHoldDecisions(snapshot: UsageLimitHoldSnapshot | null): NeedsYouDecision[] {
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

/** PAN-7651: a session that Overdeck could not get to go on after the connection to Claude broke. */
export function connectionBreakDecisions(snapshot: ConnectionBreakSnapshot | null): NeedsYouDecision[] {
  if (!snapshot || !Array.isArray(snapshot.entries)) return [];
  return (snapshot.entries as readonly ConnectionBreakEntry[]).filter((entry) => entry.state === 'gave-up').map((entry) => ({
    id: entry.id,
    source: entry.kind,
    label: entry.label,
    ...(entry.issueId ? { issueId: entry.issueId } : {}),
    kinds: ['connectionBroke'],
    since: entry.since,
    blocking: true,
    pendingQuestionPrompt: connectionBreakSentence(entry),
  }));
}

export function formatResetTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const MINUTE_MS = 60_000;

function windowText(snapshot: UsageLimitHoldSnapshot): string {
  const windows = new Set(snapshot.entries.map((entry) => entry.window));
  if (windows.size === 1) {
    const [window] = windows;
    if (window === 'weekly' || window === 'session') return `the ${window} usage limit`;
  }
  return 'a usage limit';
}

function resetText(snapshot: UsageLimitHoldSnapshot): string {
  const known = snapshot.entries
    .map((entry) => (entry.resetsAt ? Date.parse(entry.resetsAt) : Number.NaN))
    .filter((ms) => !Number.isNaN(ms))
    .map((ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS);
  if (known.length === 0) return 'reset time unknown';
  const earliest = new Date(Math.min(...known)).toISOString();
  const oneReset = new Set(known).size === 1 && known.length === snapshot.entries.length;
  return `${oneReset ? 'resets' : 'first resets'} ${formatResetTime(earliest)}`;
}

/** D10: "17 agents stopped on the weekly usage limit, resets Sat, Dec 6, 8:00 PM". */
export function usageLimitHoldLabel(snapshot: UsageLimitHoldSnapshot): string {
  const count = snapshot.entries.length;
  if (count === 0 && snapshot.run?.state === 'running') return 'Resuming agents after the usage limit';
  return `${count} ${count === 1 ? 'agent' : 'agents'} stopped on ${windowText(snapshot)}, ${resetText(snapshot)}`;
}

/**
 * D9: the kinds a held session keeps as its own Needs-you row. While its pane
 * shows the usage-limit menu, every pane- or runtime-derived kind (paneQuestion,
 * permissionRequest, rateLimit, agentTurnEnded, usageLimit…) describes that
 * menu, which the hold row already shows; only kinds with their own structured
 * payload stay.
 */
const HELD_SUBJECT_KINDS = new Set(['askUserQuestion', 'exitPlanMode', 'secretRequest', 'machineLink', 'signInRequest']);

export function heldSubjectKinds(kinds: ReadonlyArray<string>): string[] {
  return kinds.filter((kind) => HELD_SUBJECT_KINDS.has(kind));
}

/** PAN-5111 — one non-blocking "Can't reach" item per unreachable linked machine. */
export function unreachableMachineDecisions(rows: ReadonlyArray<UnreachableMachineRow>): NeedsYouDecision[] {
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
export function fleetDecisions(machines: ReadonlyArray<FleetNeedsYouMachine>): NeedsYouDecision[] {
  const out: NeedsYouDecision[] = [];
  for (const machine of machines) {
    const onMachine = { machineLabel: machine.label, remote: true };
    for (const subject of conversationPendingInputSubjects(rowsOf(machine.conversations))) {
      out.push({ ...subjectDecision(subject), id: `@${machine.environmentId}/${subject.agentId}`, ...onMachine });
    }
    for (const agent of rowsOf(machine.agents)) {
      // An older machine still reports a plan that is being drafted (PAN-7478).
      const kinds = actionableKinds(agent.pendingInputKinds);
      if (kinds.length === 0) continue;
      out.push({
        id: `@${machine.environmentId}/${agent.id}`,
        source: 'agent',
        label: formatIssueRef(agent.issueId ?? undefined, undefined) ?? agent.id,
        issueId: agent.issueId ?? undefined,
        kinds,
        since: '',
        blocking: isBlockingDecision(kinds),
        ...onMachine,
      });
    }
  }
  return out;
}

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

function windowWords(window: PlanUsageWindow): string {
  return window.kind === 'scoped' || window.kind === 'pool' ? window.label : window.label.toLowerCase();
}

/** "Claude weekly at 84%". */
export function planUsageAlertTitle(alert: PlanUsageAlert): string {
  return `${alert.providerName} ${windowWords(alert.window)} at ${Math.round(alert.window.usedPercent)}%`;
}

export function planUsageAlertDecisions(
  snapshot: PlanUsageSnapshot | null,
  warnPercent: number,
  dismissed: ReadonlySet<string>,
): NeedsYouDecision[] {
  return nearLimitWindows(snapshot, warnPercent)
    .filter((near) => !dismissed.has(near.id))
    .map((near) => {
      const planUsageAlert = { provider: near.provider, providerName: PROVIDER_NAMES[near.provider] ?? near.provider, window: near.window };
      return {
        id: near.id,
        source: 'agent' as const,
        label: planUsageAlertTitle(planUsageAlert),
        kinds: ['planUsageAlert'],
        since: snapshot?.generatedAt ?? '',
        blocking: false as const,
        planUsageAlert,
      };
    });
}

export const OPERATOR_PUSH_KIND = 'awaitingPush';

/** One blocking decision per issue whose derived state carries an operator-push wait. */
export function operatorPushDecisions(
  states: Readonly<Record<string, Pick<DerivedIssueState, 'operatorPush'> | undefined>>,
  titles: IssueTitles,
): NeedsYouDecision[] {
  const out: NeedsYouDecision[] = [];
  for (const [issueId, state] of Object.entries(states)) {
    const wait = state?.operatorPush;
    if (!wait) continue;
    const issueTitle = titles.get(issueId);
    out.push({
      id: `operator-push:${issueId}`,
      source: 'agent',
      label: formatIssueRef(issueId, issueTitle) ?? issueId,
      issueId,
      ...(issueTitle ? { issueTitle } : {}),
      kinds: [OPERATOR_PUSH_KIND],
      since: wait.at,
      blocking: true,
      operatorPush: wait,
    });
  }
  return out;
}

/** The decision that a waiting agent or conversation is. */
export function subjectDecision(subject: PendingInputSubject, titles?: IssueTitles): NeedsYouDecision {
  const issueTitle = subject.issueId ? titles?.get(subject.issueId) : undefined;
  return {
    id: subject.agentId,
    source: subject.source,
    label: subject.source === 'conversation'
      ? subject.conversationTitle || subject.agentId
      : formatIssueRef(subject.issueId, issueTitle) ?? subject.agentId,
    issueId: subject.issueId,
    issueTitle,
    kinds: subject.kinds,
    harness: subject.harness,
    pendingAskUserQuestion: subject.pendingAskUserQuestion,
    pendingProposedPlan: subject.pendingProposedPlan,
    pendingPaneChoice: subject.pendingPaneChoice,
    permissionSummary: subject.permissionSummary,
    permissionCommand: subject.permissionCommand,
    permissionView: subject.permissionView,
    since: subject.since,
    blocking: isBlockingDecision(subject.kinds),
    pendingQuestionPrompt: subject.pendingQuestionPrompt,
    pendingQuestionReason: subject.pendingQuestionReason,
    turnEndAssessment: subject.turnEndAssessment,
    heldKickoffFocus: subject.heldKickoffFocus,
  };
}

/**
 * PAN-5856 D9: the subjects as they read while the usage-limit hold is up. A held session keeps only
 * the kinds with their own payload; the hold's own decision stands for the menu.
 */
export function subjectsBesideHold(subjects: readonly PendingInputSubject[], hold: UsageLimitHoldSnapshot | null | undefined): PendingInputSubject[] {
  const held = new Set(rowsOf(hold?.entries).map((entry) => entry.id));
  if (held.size === 0) return [...subjects];
  return subjects.flatMap((subject) => {
    if (!held.has(subject.agentId)) return [subject];
    const kinds = heldSubjectKinds(subject.kinds);
    return kinds.length > 0 ? [{ ...subject, kinds, pendingPaneChoice: undefined }] : [];
  });
}

/** What the decisions besides the waiting agents and conversations are made from. A feed that is absent has none. */
export interface NeedsYouDecisionFeeds {
  readonly fleet?: FleetNeedsYou | null;
  readonly agentRequests?: readonly AgentRequestRow[];
  readonly questions?: readonly AgentQuestion[];
  readonly mcpSignIns?: readonly McpSignInApproval[];
  readonly connectorRequests?: readonly ConnectorAccessRequestRow[];
  readonly connectorNotices?: readonly ConnectorNoticeRow[];
  readonly chatPlaces?: readonly ChatPlaceNoticeRow[];
  readonly budgetHolds?: readonly BudgetHoldRow[];
  readonly usageLimitHold?: UsageLimitHoldSnapshot | null;
  readonly connectionBreaks?: ConnectionBreakSnapshot | null;
  readonly backendRestart?: BackendRestartRecoverySnapshot | null;
  readonly diskAlert?: DiskAlertSnapshot | null;
  readonly harnessAutoUpdate?: HarnessAutoUpdateSnapshot | null;
  readonly planHomeDrift?: PlanHomeDriftSnapshot | null;
  readonly githubApp?: GitHubAppGap | null;
  readonly planUsage?: { readonly snapshot: PlanUsageSnapshot | null; readonly warnPercent: number };
  readonly derived?: Readonly<Record<string, Pick<DerivedIssueState, 'operatorPush'> | undefined>>;
}

/** A body of another shape (an older peer, a catch-all route) must not crash "Needs you". */
function rowsOf<T>(rows: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(rows) ? rows : [];
}

/** Every decision that no waiting agent or conversation stands for. */
export function feedDecisions(feeds: NeedsYouDecisionFeeds, titles: IssueTitles): NeedsYouDecision[] {
  return [
    ...fleetDecisions(rowsOf(feeds.fleet?.machines)),
    ...unreachableMachineDecisions(rowsOf(feeds.fleet?.unreachable)),
    ...agentRequestDecisions(rowsOf(feeds.agentRequests)),
    ...agentQuestionDecisions(rowsOf(feeds.questions)),
    ...diskAlertDecisions(feeds.diskAlert ?? null),
    ...harnessUpdateDecisions(feeds.harnessAutoUpdate ?? null),
    ...planHomeDriftDecisions(feeds.planHomeDrift ?? null),
    ...githubAppDecisions(feeds.githubApp ?? null),
    ...backendRestartDecisions(feeds.backendRestart ?? null),
    ...usageLimitHoldDecisions(feeds.usageLimitHold ?? null),
    ...connectionBreakDecisions(feeds.connectionBreaks ?? null),
    ...(feeds.planUsage ? planUsageAlertDecisions(feeds.planUsage.snapshot, feeds.planUsage.warnPercent, NOTHING_DISMISSED) : []),
    ...operatorPushDecisions(feeds.derived ?? {}, titles),
    ...mcpSignInDecisions(rowsOf(feeds.mcpSignIns)),
    ...connectorRequestDecisions(rowsOf(feeds.connectorRequests)),
    ...connectorNoticeDecisions(rowsOf(feeds.connectorNotices)),
    ...chatPlaceDecisions(rowsOf(feeds.chatPlaces)),
    ...budgetHoldDecisions(rowsOf(feeds.budgetHolds)),
  ];
}

const NOTHING_DISMISSED: ReadonlySet<string> = new Set();
