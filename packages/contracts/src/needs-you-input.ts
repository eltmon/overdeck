/**
 * What makes an agent or a conversation wait for the operator, and who waits (PAN-7283).
 *
 * The page and the server both read "Needs you" from here: the kinds and their labels, the row
 * `GET /api/conversations/pending-input` serves, and the one shape (`PendingInputSubject`) that both
 * turn into. `needs-you-list.ts` merges the subjects with everything else that needs the operator.
 */
import type { AgentSnapshot, ChannelPermissionRequestSnapshot } from './types';

export type PendingInputKind =
  | 'askUserQuestion'
  | 'permissionRequest'
  | 'exitPlanMode'
  | 'enterPlanMode'
  | 'sessionResume'
  | 'rateLimit'
  | 'paneChoice'
  /** PAN-5681 — Claude Code's usage-limit menu is up; the session waits for a choice. */
  | 'usageLimit'
  | 'agentTurnEnded'
  | 'paneQuestion'
  /** PAN-4596 — a `--hold` handoff whose kickoff was never sent. */
  | 'heldKickoff'
  /** PAN-4941 — an agent asked the operator for a secret (request_secret). */
  | 'secretRequest'
  /** PAN-4942 — an agent asked the operator to link a machine (link_machine). */
  | 'machineLink'
  /** PAN-7797 — an agent needs the operator to sign in on its tab in Overdeck's browser (request_sign_in). */
  | 'signInRequest'
  /** PAN-4946 — an MCP client is waiting on an OAuth sign-in approval decision. */
  | 'mcpSignIn'
  /** PAN-5686 — a bot asks this machine for access; root compares its code and approves or denies. */
  | 'connectorRequest'
  /** PAN-5093 — free disk on the Overdeck home's filesystem is below the warning threshold. */
  | 'diskLow'
  /** PAN-5093 — free disk is below the critical threshold; writes may fail soon. */
  | 'diskCritical'
  /** PAN-5111 — this machine could not fetch a linked machine's Needs-You. */
  | 'machineUnreachable'
  /** PAN-5108 — the daily background update of a coding-agent CLI failed. */
  | 'harnessUpdateFailed'
  /** PAN-7324 — planning files of a project no longer reach its upstream. */
  | 'planHomeDrift'
  /** PAN-6896 — the user's GitHub App lacks a permission or an event. */
  | 'githubAppIncomplete'
  /** PAN-5091: conversations stopped when the terminal backend restarted; PAN-5342: sessions `pan shutdown` stopped. */
  | 'backendRestart'
  /** PAN-5070 — a bot connector just paired with this machine. */
  | 'connectorConnected'
  /** PAN-7895 — the owner used Overdeck in a Slack channel or Google Chat space for the first time. */
  | 'chatPlace'
  /** PAN-6057 — a plan window at or above usage.warn_percent; nothing waits on it. */
  | 'planUsageAlert'
  /** PAN-6517 — a hard budget refused a work launch; an operator resumes it. */
  | 'budgetHold'
  /** PAN-7651 — the connection to Claude broke, and Overdeck could not get the session to go on. */
  | 'connectionBroke'
  /** PAN-7201 — an agent asked something and carried on. */
  | 'agentQuestion'
  /** PAN-7128 — push_policy is operator and the work waits for the operator's push. */
  | 'awaitingPush';

/** Short label for a single kind (used in tooltips, joined by comma). */
export const PENDING_INPUT_KIND_LABEL: Record<string, string> = {
  askUserQuestion: 'Question waiting',
  permissionRequest: 'Permission pending',
  exitPlanMode: 'Plan approval pending',
  enterPlanMode: 'Plan being drafted',
  sessionResume: 'Session resume waiting',
  rateLimit: 'Rate-limit modal — pick a model',
  paneChoice: 'Choice menu waiting — pick an option',
  usageLimit: 'Blocked on usage limit — pick an option',
  agentTurnEnded: 'Answer the agent',
  paneQuestion: 'Question in terminal — answer the agent',
  heldKickoff: 'Held handoff — kickoff not sent',
  secretRequest: 'Secret requested',
  machineLink: 'Machine link requested',
  signInRequest: 'Sign-in needed',
  mcpSignIn: 'MCP sign-in waiting',
  connectorRequest: 'Bot asks to connect',
  diskLow: 'Disk space low',
  diskCritical: 'Disk space critical',
  machineUnreachable: "Can't reach machine",
  harnessUpdateFailed: 'Coding agent update failed',
  planHomeDrift: 'Only saved on this computer',
  githubAppIncomplete: 'GitHub App is missing permissions',
  backendRestart: 'Stopped by a restart or shutdown',
  connectorConnected: 'Bot connected',
  chatPlace: 'People to allow',
  planUsageAlert: 'Plan near its usage limit',
  budgetHold: 'Budget paused',
  connectionBroke: 'Connection to Claude broke',
  agentQuestion: 'Question',
  awaitingPush: 'Waiting for your push',
};

/**
 * What a person can do about each kind (PAN-7478). "Needs you" holds only what a person has to do, so a kind
 * without an action (`null`) never makes an item, and a new kind does not compile without this decision.
 */
export const NEEDS_YOU_ACTION: Record<PendingInputKind, string | null> = {
  askUserQuestion: 'Answer the question',
  permissionRequest: 'Allow or deny the request',
  exitPlanMode: 'Approve the plan, or say what to change',
  // The agent is still writing its plan. It asks when the plan is ready (`exitPlanMode`).
  enterPlanMode: null,
  sessionResume: 'Choose how the session resumes',
  rateLimit: 'Pick a model',
  paneChoice: 'Pick an option from the menu',
  usageLimit: 'Wait for the reset, or pick another option',
  agentTurnEnded: 'Answer the agent',
  paneQuestion: 'Answer the question in the terminal',
  heldKickoff: 'Start the handoff, or archive it',
  secretRequest: 'Give the secret, or decline',
  machineLink: 'Link the machine, or decline',
  signInRequest: 'Sign in, or decline',
  mcpSignIn: 'Approve or deny the sign-in',
  connectorRequest: 'Compare the code, then approve or deny',
  diskLow: 'Free disk space',
  diskCritical: 'Free disk space now',
  machineUnreachable: 'Check that the machine is on and online',
  harnessUpdateFailed: 'Run the update command',
  planHomeDrift: 'Repair the planning files',
  githubAppIncomplete: 'Add the missing permissions',
  backendRestart: 'Choose what to resume',
  connectorConnected: 'Remove the bot if you do not know it',
  chatPlace: 'Allow people, or choose Not now',
  planUsageAlert: 'Switch the account, or pause work',
  budgetHold: 'Raise the limit and resume the work',
  connectionBroke: 'Send a message to go on',
  agentQuestion: 'Answer the question',
  awaitingPush: 'Push the branch',
};

/** The kinds that name an action. A kind that this version does not know stays: a newer machine may send it. */
export function actionableKinds(kinds: ReadonlyArray<string> | undefined): string[] {
  return (kinds ?? []).filter((kind) => (NEEDS_YOU_ACTION as Record<string, string | null | undefined>)[kind] !== null);
}

/** What a person can do about these kinds, or null when this version knows none of them. */
export function needsYouAction(kinds: ReadonlyArray<string>): string | null {
  const actions = kinds.flatMap((kind) => (NEEDS_YOU_ACTION as Record<string, string | null | undefined>)[kind] ?? []);
  return actions.length > 0 ? [...new Set(actions)].join('. ') : null;
}

/** PAN-4371 — replaces "Answer the agent" when Jev read the turn end with confidence. */
export const TURN_END_KIND_LABEL: Record<string, string> = {
  asks_operator: 'Asked you a question',
  reports_complete: 'Reported done',
  reports_blocked: 'Blocked',
};

/**
 * Human tooltip for a set of pending kinds. Falls back to a generic phrase when
 * the kinds array is empty (e.g. an agent flagged via the legacy
 * `hasPendingQuestion` boolean with no kinds populated yet).
 *
 * PAN-4371 — for the `agentTurnEnded` kind, a confident Jev turn-end reading
 * (`turnEnd`) replaces the generic "Answer the agent" label with why the agent
 * actually stopped.
 */
export function describePendingInput(
  kinds: ReadonlyArray<string> | undefined,
  turnEnd?: { kind: string } | null,
): string {
  if (!kinds || kinds.length === 0) return 'Waiting on your input';
  return kinds
    .map((k) => (k === 'agentTurnEnded' && turnEnd && TURN_END_KIND_LABEL[turnEnd.kind]) || PENDING_INPUT_KIND_LABEL[k] || k)
    .join(', ');
}

export function formatIssueRef(
  issueId?: string | null,
  title?: string | null,
): string | null {
  const id = issueId?.trim();
  if (!id) return null;

  const issueTitle = title?.trim();
  return issueTitle ? `${id} — ${issueTitle}` : id;
}

// ─── Permission prompts and pane menus ───────────────────────────────────────

/**
 * PAN-6195 — where a pending permission prompt is answered.
 *
 * A Claude Code permission prompt is either answered inline, from a card in
 * the conversation view (one click: Allow once / Allow always / Deny), or in
 * the session's terminal, where the operator reads it exactly as Claude Code
 * draws it. The card shows every row the pane drew — its command, its reason,
 * however long or wrapped — so a safety warning, a multi-line command, a
 * heredoc or box drawing no longer send the prompt to the terminal by
 * themselves. Only a prompt the server could not parse in full goes to the
 * terminal: unanswerable, unsigned, clipped (its title scrolled off the top),
 * or with zero detail lines (nothing but the hook's possibly-cut preview).
 *
 * An agent's prompt is never parsed (only a `tool_permission` flag reaches
 * the dashboard), so an agent always answers in the terminal.
 */

export type TerminalPermissionChoice = 'allow-once' | 'allow-always' | 'deny';

/** Mirror of the server's `PendingPermission` (src/lib/overdeck/conversation-permission.ts). */
export interface TerminalPendingPermission {
  signature: string | null;
  answerable: boolean;
  agentLabel: string;
  agentKey: string | null;
  toolName: string | null;
  header: string | null;
  clipped: boolean;
  inputPreview: string | null;
  detailLines: string[];
  reason: string | null;
  options: Array<{ choice: TerminalPermissionChoice; label: string }>;
  since: string;
}

export type PermissionPromptView = 'inline' | 'terminal';

/**
 * 'inline' when the card can show the whole prompt: on screen, signed, not
 * clipped, with at least one detail line. PAN-6195: a safety reason, a long or
 * multi-line command, a heredoc or box drawing no longer send it to the
 * terminal — the card shows every row the pane drew, and the reason, above
 * the answer buttons.
 */
export function permissionPromptView(permission: TerminalPendingPermission): PermissionPromptView {
  if (!permission.answerable || !permission.signature || permission.clipped) return 'terminal';
  if (permission.detailLines.length === 0) return 'terminal';
  return 'inline';
}

export interface PendingPaneChoiceOption {
  number: number;
  label: string;
  recommended: boolean;
}

export interface PendingPaneChoice {
  signature: string;
  title: string;
  contextLines: string[];
  options: PendingPaneChoiceOption[];
  selectedIndex: number;
  footerHint: string | null;
  confidence: 'high' | 'low';
  /**
   * PAN-5681 — set when the menu is Claude Code's usage-limit menu. `resetsAt`
   * is the reset time as the pane shows it ("Dec 3, 2pm (America/New_York)").
   */
  usageLimit?: { headline: string; resetsAt: string | null };
}

/** PAN-5681 — the usage-limit menu is a pane choice the operator should recognize as a limit. */
export function paneChoiceKind(choice: PendingPaneChoice): 'paneChoice' | 'usageLimit' {
  return choice.usageLimit ? 'usageLimit' : 'paneChoice';
}

// ─── Subjects ────────────────────────────────────────────────────────────────

export type PendingInputSource = 'agent' | 'conversation'

export interface PendingInputSubject {
  agentId: string
  /** Domain this subject came from, so consumers can route to it (PAN-3276). */
  source: PendingInputSource
  issueId?: string
  kinds: string[]
  /** AUQ payload when an AskUserQuestion is among the kinds (for the dialog). */
  pendingAskUserQuestion?: AgentSnapshot['pendingAskUserQuestion']
  /** Plan payload when an ExitPlanMode approval is among the kinds (FR-5 routing). */
  pendingProposedPlan?: AgentSnapshot['pendingProposedPlan']
  /** Outstanding permission requests for this agent (for routing/labels). */
  permissionRequestIds: string[]
  /** PAN-4278/PAN-4466 — "<agent> · <tool> · <next step>" for a conversation's terminal permission prompt. */
  permissionSummary?: string
  /** PAN-4466 — the command line to show under the summary. */
  permissionCommand?: string
  /**
   * PAN-6014 — where a pending permission prompt is answered: 'inline' from the
   * card in the conversation view, 'terminal' in the session's terminal. Absent
   * when no permission prompt is waiting. See lib/permissionPromptView.ts.
   */
  permissionView?: PermissionPromptView
  /** PAN-4466 — the conversation's title, for the Needs-you row label. */
  conversationTitle?: string
  /** Oldest blocking timestamp for stable ordering. */
  since: string
  /** The pending input prompt from the agent enrichment (for pending-input display). */
  pendingQuestionPrompt?: string
  /** The pending input reason from the agent enrichment (for classification). */
  pendingQuestionReason?: string
  /** PAN-4371 — advisory Jev reading of why a bare agentTurnEnded kind happened. */
  turnEndAssessment?: AgentSnapshot['turnEndAssessment']
  /** PAN-2355 — conversation harness; pi asks are answered by keystrokes. */
  harness?: string | null
  /** PAN-3113 — a blocking numbered-choice menu parsed from the pane. */
  pendingPaneChoice?: PendingPaneChoice
  /** PAN-4596 — the handoff focus of a held kickoff. */
  heldKickoffFocus?: string
}

/**
 * PAN-3051 — the supervisor-era evidence of an outstanding tool-permission
 * prompt. `channelPermissionRequestsById` is fed by the Claude Code Channels
 * bridge, which does not run when `experimental.claudeCodeChannelsMcp` is false
 * (the default now that the PTY supervisor is the primary transport). With
 * Channels off, that map is always empty and a permission prompt reached no
 * operator surface at all — agents sat frozen at `❯ Do you want to proceed?`
 * while the dashboard reported them healthy. The pane/runtime detection does see
 * the prompt and reports it as `pendingQuestionReason: 'tool_permission'`.
 *
 * Exported so the selector and the reopen router judge "still waiting" from the
 * same evidence; when they disagreed the operator was told the question was no
 * longer waiting while the agent was still parked on it.
 */
export function hasDetectedToolPermission(agent: AgentSnapshot | undefined): boolean {
  return agent?.hasPendingQuestion === true && agent.pendingQuestionReason === 'tool_permission'
}

/** The agents that wait on the operator, longest waiting first. */
export function agentPendingInputSubjects(
  agents: Iterable<AgentSnapshot>,
  perms: Iterable<Pick<ChannelPermissionRequestSnapshot, 'requestId' | 'agentId' | 'createdAt'>>,
): PendingInputSubject[] {
  const permByAgent = new Map<string, Pick<ChannelPermissionRequestSnapshot, 'requestId' | 'agentId' | 'createdAt'>[]>()
  for (const p of perms) {
    const list = permByAgent.get(p.agentId) ?? []
    list.push(p)
    permByAgent.set(p.agentId, list)
  }

  const subjects: PendingInputSubject[] = []
  for (const a of agents) {
    const jsonlKinds = actionableKinds(a.pendingInputKinds)
    const agentPerms = permByAgent.get(a.id) ?? []
    const kinds = [...jsonlKinds]
    // PAN-3051 — the Channels map is one of TWO sources for this kind now; see
    // hasDetectedToolPermission above for why the supervisor-era detection has
    // to be read here as well.
    if ((agentPerms.length > 0 || hasDetectedToolPermission(a)) && !kinds.includes('permissionRequest')) {
      kinds.push('permissionRequest')
    }
    // PAN-1591 — "Needs you" must be ACTIONABLE. Require a concrete pending
    // surface (askUserQuestion / plan-mode / sessionResume / permissionRequest);
    // do NOT trust the fuzzy `hasPendingQuestion` superset bool here. That bool
    // is set by generic pane/runtime/fallback detections (reason 'other') that
    // add no kind, no count, and no answerable payload — e.g. a stopped agent
    // whose `resolution: needs_input` lingers forever, or a live pane-scan
    // false-positive. Those surfaced phantom "Waiting on your input" rows that
    // said "no longer waiting" the moment you clicked them. An actionable wait
    // always carries a kind, so `kinds.length > 0` is the precise signal.
    // The PAN-3051 read above is not a walk-back of that: it consults the bool
    // only in conjunction with the specific `tool_permission` reason, which
    // names a concrete answerable prompt, never the generic 'other' fallbacks
    // PAN-1591 was about.
    const waiting = kinds.length > 0
    if (!waiting) continue
    const since =
      a.pendingAskUserQuestion?.askedAt ??
      a.pendingProposedPlan?.askedAt ??
      agentPerms.map((p) => p.createdAt).sort()[0] ??
      a.approvalWaitingSince ??
      ''
    subjects.push({
      agentId: a.id,
      source: 'agent',
      issueId: a.issueId,
      kinds,
      pendingAskUserQuestion: a.pendingAskUserQuestion,
      pendingProposedPlan: a.pendingProposedPlan,
      permissionRequestIds: agentPerms.map((p) => p.requestId),
      // PAN-6014: a pane-detected prompt is never parsed, so it is answered in the terminal.
      // A Channels request has its own dialog and needs no terminal.
      ...(agentPerms.length === 0 && hasDetectedToolPermission(a) ? { permissionView: 'terminal' as const } : {}),
      since,
      pendingQuestionPrompt: a.pendingQuestionPrompt,
      pendingQuestionReason: a.pendingQuestionReason,
      turnEndAssessment: a.turnEndAssessment,
    })
  }
  subjects.sort((x, y) =>
    x.since === y.since ? x.agentId.localeCompare(y.agentId) : x.since.localeCompare(y.since),
  )
  return subjects
}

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

/** Kinds a conversation row reports, derived when the REST door does not spell them out. */
function conversationKinds(c: ConversationPendingInputRow): string[] {
  const reported = actionableKinds(c.pendingInputKinds);
  if (reported.length > 0) return reported;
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

/** The conversations that wait on the operator, in the feed's order. */
export function conversationPendingInputSubjects(rows: readonly ConversationPendingInputRow[]): PendingInputSubject[] {
  const out: PendingInputSubject[] = [];
  for (const c of rows) {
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
      harness: c.harness ?? null,
      pendingPaneChoice: c.pendingPaneChoice,
      heldKickoffFocus: c.heldKickoff?.focus,
    });
  }
  return out;
}
