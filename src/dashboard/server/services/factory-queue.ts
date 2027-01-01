/**
 * The shared queue and the claim door of shared projects (PRD PAN-6520 D-2..D-10, D-18..D-20).
 *
 * A shared project is one `team-links.json` links to an org. Each of its open issues is a task, and each task has
 * an owner who answers its decisions (agent AskUserQuestion sets and `pan ask` decisions, D-1/D-4): a teammate, the
 * host operator, or nobody. This module is the one door for everything that reads or changes that:
 *
 * - `buildQueue` projects a shared project's tasks, their effective ownership and their open decisions (the shared
 *   queue, FR-1). It carries question text and options only, never transcripts, tool output, plans or diffs. For a
 *   member it also lists their own requests that wait for the owner and the last decided ones (PAN-7885).
 * - `submitDecisionAnswer` accepts exactly one answer per decision (FR-4) in the seven steps of D-5: (1, sync)
 *   authorize; (2, sync) refuse an answered (`decision-closed`) or in-flight (`decision-busy`) decision, else mark
 *   it in flight; (3) the decision must still be pending; (4) check the ownership revision and owner; (5) await the
 *   intent audit line; (6) `claimDecision`, a compare-and-set that makes the answerer the owner of an unowned task
 *   (or one whose teammate owner is `inactive`); (7) deliver through the answer door and append the outcome line.
 *   Steps 1-2 run before the first `await`, so two answers started together always resolve to one `decision-busy`.
 * - `checkDecisionAnswer` (PAN-7885) runs steps 1, 3 and 4 and marks, claims and delivers nothing: a teammate's answer
 *   passes it before it waits for the owner. After the yes, `submitDecisionAnswer` runs all seven steps.
 * - `transferOwnership` is the explicit release, hand-off, claim and reassignment door (D-8, D-9).
 * - `teamDecisionRef` and `isQuestionRoutedToTeammate` let the host operator's answer route and the Needs-you push
 *   service tell a shared project's decision from any other (NFR-1: elsewhere they keep the `main` path).
 *
 * Effective ownership: the stored record when one exists; else the teammate who started the issue's work agent
 * (`startedBy` = `operator:member:<userId>`) at revision 0; else unowned at revision 0. Owner status (D-18): the host
 * operator is `active`; a teammate is `inactive` with no live member credential or when a fresh membership snapshot
 * shows the project unlinked or the teammate below `editor`, `unknown` when a credential is live but its org's
 * snapshot is stale, else `active`. Only an `inactive` owner is taken over by an answer; only an `active` teammate
 * owner keeps a question off the host's devices.
 *
 * Failure rules: a peer dashboard process refuses every shared-project path with `503 team-primary-only` and writes
 * nothing (D-19, NFR-4); an unreadable ownership file answers `503 ownership-unavailable` and an unwritable intent
 * audit line `503 audit-unavailable`, and neither delivers (D-20). The audit never holds answer or question text.
 *
 * `answered` and `inFlight` are process-local. An answered id stays closed while its agent still lists it; it is
 * forgotten only after `ANSWERED_DECISION_TTL_MS` once the agent no longer lists it or stops running. Every door is
 * injectable through `FactoryQueueDeps` (`liveFactoryQueueDeps()` binds the live ones). This module imports no route
 * module (D-15): the answer door is passed in as `deliver`.
 */
import { randomUUID } from 'node:crypto';

import { getAgentPendingQuestions, type PendingQuestion } from '../../../lib/agent-enrichment.js';
import { getAgentState, listAgentStatesSync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { memberOfStartedBy } from '../../../lib/agents/provenance.js';
import { listActiveRecordsOfKind } from '../../../lib/access-tokens.js';
import { readAccount } from '../../../lib/account/store.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { isOperatorDecisionToolId } from '../../../lib/cloister/operator-decision.js';
import { DEFT_ESCALATION_TOOL_ID_PREFIX, DEFT_MENU_TOOL_ID_PREFIX } from '../../../lib/deft/pending.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { appendTeamAudit, type TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { readTeamLinks, type TeamLink } from '../../../lib/teams/team-links.js';
import {
  peekWorkOwnership,
  readProjectWorkOwnership,
  readWorkOwnership,
  updateWorkOwnership,
  workOwnershipPath,
  type WorkOwner,
  type WorkOwnershipRecord,
} from '../../../lib/teams/work-ownership.js';
import { authorizeWorkspace, type AccessRole, type Principal, type TeamAccessDeps, type TeamDenyReason } from '../team-access.js';
import { liveTeamAccessDeps } from '../team-access-live.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { teamMessagesOf, type TeamMember, type TeamMessage } from './team-door.js';
import { teamMembership, type TeamMembership } from './team-membership.js';

export type QueueActor = Principal;
export interface DecisionRef { projectKey: string; issueId: string; agentId: string; decisionId: string }
export type QueueOwner = { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };
export type OwnerStatus = 'active' | 'inactive' | 'unknown';
/** `ownerStatus` is null when `owner` is null. */
export interface QueueOwnership { owner: QueueOwner | null; ownerRevision: number; ownerStatus: OwnerStatus | null }
export type ConflictReason = 'owned-by-other' | 'stale-revision' | 'decision-closed' | 'decision-busy';
export type ForbiddenReason = TeamDenyReason | 'team-unavailable' | 'ownership-unavailable' | 'audit-unavailable' | 'team-primary-only';
export type ClaimResult =
  | { kind: 'accepted'; ownership: QueueOwnership; claimed: boolean }
  | { kind: 'conflict'; status: 409; reason: ConflictReason; ownership: QueueOwnership | null; answeringBy?: QueueOwner }
  | { kind: 'forbidden'; status: 403 | 503; reason: ForbiddenReason };

/** D-19: the 503 body every shared-project path answers in a peer dashboard process. */
export const TEAM_PRIMARY_ONLY_BODY = { error: 'This project is shared with a team. Answer it from the primary dashboard.', code: 'team-primary-only' } as const;

/** How long an answered decision id is kept before it may be forgotten (only once its agent no longer lists it). */
export const ANSWERED_DECISION_TTL_MS = 15 * 60_000;

export interface FactoryQueueDeps {
  accessDeps(): TeamAccessDeps;
  membership(): TeamMembership;
  liveMemberRecords(): Array<{ id: string; memberUserId: string; orgId: string }>;
  readTeamLinks(): Promise<Record<string, TeamLink>>;
  hostLogin(): Promise<string | null>;
  openIssues(): Array<{ identifier?: string; title?: string; status?: string; state?: string; labels?: string[] }>;
  issueProject(issueId: string, labels?: string[]): string | null;
  listAgents(): AgentState[];
  agentState(agentId: string): AgentState | null;
  pendingQuestions(agentId: string): Promise<PendingQuestion[]>;
  /** The member's own requests at the approval gate. */
  messagesOf(member: TeamMember, projectKey: string): TeamMessage[];
  readOwnership: typeof readWorkOwnership;
  /** One read of every record of a project (the queue projection). */
  readProjectOwnership: typeof readProjectWorkOwnership;
  peekOwnership: typeof peekWorkOwnership;
  updateOwnership: typeof updateWorkOwnership;
  appendTeamAudit(entry: TeamAuditEntry): Promise<void>;
  now(): number;
  /** D-19: true in a peer dashboard process. */
  isPeer(): boolean;
}

export interface QueueDecision {
  decisionId: string;
  agentId: string;
  kind: 'question' | 'operator-decision';
  askedAt: string;
  questions: Array<{ question: string; header: string; context?: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }>;
}

export interface QueueTask {
  issueId: string;
  title: string;
  state: string;
  owner: QueueOwner | null;
  ownerRevision: number;
  ownerStatus: OwnerStatus | null;
  agents: Array<{ agentId: string; role: string; status: string }>;
  decisions: QueueDecision[];
}

export interface QueueBody {
  projectKey: string;
  /** The caller, so `/team` can tell its own tasks. */
  principal: { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };
  role: AccessRole | 'operator';
  canAnswer: boolean;
  generatedAt: string;
  assignees: Array<{ userId: string; login: string }>;
  tasks: QueueTask[];
  /** The caller's own requests that wait for the owner, and the last decided ones; empty for the operator (PAN-7885). */
  messages: TeamMessage[];
}

type Reply = { status: number; body: Record<string, unknown> };

export function liveFactoryQueueDeps(): FactoryQueueDeps {
  return {
    accessDeps: liveTeamAccessDeps,
    membership: teamMembership,
    liveMemberRecords: () =>
      listActiveRecordsOfKind('member').flatMap((record) =>
        record.memberUserId && record.orgId ? [{ id: record.id, memberUserId: record.memberUserId, orgId: record.orgId }] : [],
      ),
    readTeamLinks,
    hostLogin: async () => {
      try {
        return (await readAccount())?.githubLogin ?? null;
      } catch {
        return null;
      }
    },
    openIssues: () => getSharedIssueService().getIssues({ includeCompleted: false }) as ReturnType<FactoryQueueDeps['openIssues']>,
    issueProject: (issueId, labels) => resolveProjectFromIssueSync(issueId, labels ?? [])?.projectKey ?? null,
    listAgents: listAgentStatesSync,
    agentState: (agentId) => {
      try {
        return getAgentState(agentId);
      } catch {
        return null;
      }
    },
    pendingQuestions: getAgentPendingQuestions,
    messagesOf: teamMessagesOf,
    readOwnership: readWorkOwnership,
    readProjectOwnership: readProjectWorkOwnership,
    peekOwnership: peekWorkOwnership,
    updateOwnership: updateWorkOwnership,
    appendTeamAudit,
    now: () => Date.now(),
    isPeer: () => isPeerDashboardProcess(),
  };
}

/** Decisions currently being delivered, with who is answering each. */
const inFlight = new Map<string, QueueOwner>();
/** Decisions answered successfully, with when (from `deps.now()`) and the agent that asked. */
const answered = new Map<string, { at: number; agentId: string }>();

export function _resetFactoryQueueForTests(): void {
  inFlight.clear();
  answered.clear();
}

/**
 * Forgets answered ids older than the TTL whose agent is no longer running, or (when `pendingOf` knows the agent's
 * current list) no longer lists them. An id the agent still lists is never forgotten, so it is never answered twice.
 */
function pruneAnswered(now: number, deps: FactoryQueueDeps, pendingOf?: { agentId: string; toolIds: ReadonlySet<string> }): void {
  for (const [decisionId, entry] of answered) {
    if (now - entry.at <= ANSWERED_DECISION_TTL_MS) continue;
    if (pendingOf && pendingOf.agentId === entry.agentId) {
      if (!pendingOf.toolIds.has(decisionId)) answered.delete(decisionId);
      continue;
    }
    if (deps.agentState(entry.agentId)?.status !== 'running') answered.delete(decisionId);
  }
}

/** D-4: Deft escalation and menu ids are never queue decisions. */
export function isDeftToolId(toolId: string): boolean {
  return toolId.startsWith(DEFT_ESCALATION_TOOL_ID_PREFIX) || toolId.startsWith(DEFT_MENU_TOOL_ID_PREFIX);
}

function logError(what: string, error: unknown): void {
  console.error(`[factory-queue] ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Ownership facts
// ---------------------------------------------------------------------------------------------------------------

interface Effective { owner: WorkOwner | null; revision: number }

/** The stored record, else the teammate who started the issue's work agent at revision 0, else unowned at 0. */
function effectiveOf(record: WorkOwnershipRecord | null, issueId: string, deps: FactoryQueueDeps): Effective {
  if (record) return { owner: record.owner, revision: record.revision };
  const userId = memberOfStartedBy(deps.agentState(`agent-${issueId.toLowerCase()}`)?.startedBy);
  return { owner: userId === null ? null : { kind: 'member', userId }, revision: 0 };
}

/** D-18, synchronous: the membership snapshot carries each org's links, so no team-links read is needed. */
function memberStatus(userId: string, projectKey: string, deps: FactoryQueueDeps): OwnerStatus {
  const records = deps.liveMemberRecords().filter((record) => record.memberUserId === userId);
  if (records.length === 0) return 'inactive';
  let unknown = false;
  for (const record of records) {
    const access = deps.membership().effectiveRole(record.orgId, userId, projectKey);
    if (!access.fresh) {
      unknown = true;
      continue;
    }
    if (access.linked && (access.role === 'editor' || access.role === 'owner')) return 'active';
  }
  return unknown ? 'unknown' : 'inactive';
}

function ownerStatusOf(owner: WorkOwner, projectKey: string, deps: FactoryQueueDeps): OwnerStatus {
  return owner.kind === 'operator' ? 'active' : memberStatus(owner.userId, projectKey, deps);
}

function isActor(actor: QueueActor, owner: WorkOwner): boolean {
  return owner.kind === 'operator' ? actor.kind === 'operator' : actor.kind === 'member' && actor.userId === owner.userId;
}

function actorOwner(actor: QueueActor): WorkOwner {
  return actor.kind === 'member' ? { kind: 'member', userId: actor.userId } : { kind: 'operator' };
}

function sameOwner(a: WorkOwner | null, b: WorkOwner | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'operator' || b.kind === 'operator') return a.kind === b.kind;
  return a.userId === b.userId;
}

function newOwnerText(owner: WorkOwner | null): string {
  if (owner === null) return 'none';
  return owner.kind === 'operator' ? 'operator' : `member:${owner.userId}`;
}

interface Context { orgId: string | null; hostLogin: string | null }

function memberLogin(userId: string, ctx: Context, deps: FactoryQueueDeps, actor?: QueueActor): string {
  if (actor?.kind === 'member' && actor.userId === userId) return actor.login;
  const orgIds = [ctx.orgId, ...deps.liveMemberRecords().filter((record) => record.memberUserId === userId).map((record) => record.orgId)];
  for (const orgId of orgIds) {
    if (orgId === null) continue;
    const login = deps.membership().loginOf(orgId, userId);
    if (login) return login;
  }
  return userId;
}

function queueOwner(owner: WorkOwner, ctx: Context, deps: FactoryQueueDeps, actor?: QueueActor): QueueOwner {
  return owner.kind === 'operator'
    ? { kind: 'operator', login: ctx.hostLogin }
    : { kind: 'member', userId: owner.userId, login: memberLogin(owner.userId, ctx, deps, actor) };
}

function queueOwnership(effective: Effective, projectKey: string, ctx: Context, deps: FactoryQueueDeps, actor?: QueueActor): QueueOwnership {
  if (effective.owner === null) return { owner: null, ownerRevision: effective.revision, ownerStatus: null };
  return {
    owner: queueOwner(effective.owner, ctx, deps, actor),
    ownerRevision: effective.revision,
    ownerStatus: ownerStatusOf(effective.owner, projectKey, deps),
  };
}

function actorAsOwner(actor: QueueActor, hostLogin: string | null): QueueOwner {
  return actor.kind === 'member' ? { kind: 'member', userId: actor.userId, login: actor.login } : { kind: 'operator', login: hostLogin };
}

async function loadContext(projectKey: string, deps: FactoryQueueDeps): Promise<Context & { linked: boolean }> {
  const [links, hostLogin] = await Promise.all([deps.readTeamLinks(), deps.hostLogin()]);
  const link = links[projectKey];
  return { linked: link !== undefined, orgId: link?.orgId ?? null, hostLogin };
}

// ---------------------------------------------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------------------------------------------

function loginText(owner: QueueOwner | null | undefined): string {
  if (owner?.kind === 'member') return owner.login;
  return owner?.login ?? 'The host operator';
}

function conflictReply(reason: ConflictReason | 'owner-not-eligible', actor: QueueActor, ownership: QueueOwnership | null, answeringBy?: QueueOwner): Reply {
  let error: string;
  switch (reason) {
    case 'owned-by-other':
      error = actor.kind === 'operator'
        ? `Owned by ${loginText(ownership?.owner)}. Reassign it to yourself in Project team → Shared queue first.`
        : `${loginText(ownership?.owner)} owns this task now.`;
      break;
    case 'stale-revision':
      error = 'This task changed hands. The queue was refreshed.';
      break;
    case 'decision-closed':
      error = 'This question was already answered or withdrawn.';
      break;
    case 'decision-busy':
      error = `${loginText(answeringBy)} is answering this question now.`;
      break;
    case 'owner-not-eligible':
      error = 'That person cannot own this task: an owner needs a live member credential and editor access to the project.';
      break;
  }
  return { status: 409, body: { error, code: reason, ownership, ...(answeringBy ? { answeringBy } : {}) } };
}

function forbiddenReply(status: 403 | 503, reason: ForbiddenReason | 'not-owner'): Reply {
  switch (reason) {
    case 'team-unavailable':
      return { status: 503, body: { error: 'team-unavailable', code: 'team-unavailable' } };
    case 'ownership-unavailable':
      return { status: 503, body: { error: `Team ownership cannot be read (${workOwnershipPath()}). Move the file aside to reset ownership.`, code: reason } };
    case 'audit-unavailable':
      return { status: 503, body: { error: 'The team audit log cannot be written.', code: reason } };
    case 'team-primary-only':
      return { status: 503, body: { ...TEAM_PRIMARY_ONLY_BODY } };
    default:
      return { status, body: { error: 'team-forbidden', reason } };
  }
}

function claimReply(result: Exclude<ClaimResult, { kind: 'accepted' }>, actor: QueueActor): Reply {
  return result.kind === 'conflict' ? conflictReply(result.reason, actor, result.ownership, result.answeringBy) : forbiddenReply(result.status, result.reason);
}

// ---------------------------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------------------------

function auditEntry(actor: QueueActor, action: 'queue.answer' | 'queue.owner', task: { projectKey: string; issueId: string; agentId?: string; decisionId?: string }, extra: Partial<TeamAuditEntry> & Pick<TeamAuditEntry, 'outcome'>): TeamAuditEntry {
  return {
    actor: actor.kind === 'member' ? { kind: 'member', userId: actor.userId, login: actor.login } : { kind: 'operator' },
    action,
    projectKey: task.projectKey,
    issueId: task.issueId,
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(task.decisionId ? { decisionId: task.decisionId } : {}),
    ...(actor.kind === 'member' ? { tokenId: actor.tokenId } : {}),
    ...extra,
  };
}

/** Awaited, so lines land in order; a failed write is logged (a refusal or outcome line changes nothing). */
async function appendLogged(entry: TeamAuditEntry, deps: FactoryQueueDeps): Promise<void> {
  await deps.appendTeamAudit(entry).catch((error: unknown) => logError('team audit write failed', error));
}

// ---------------------------------------------------------------------------------------------------------------
// The claim door
// ---------------------------------------------------------------------------------------------------------------

/**
 * D-5 step 6: one compare-and-set on the task's ownership. Refuses a stale revision or a task owned by another
 * principal whose status is `active` or `unknown`; makes the answerer the owner of an unowned task or one whose
 * teammate owner is `inactive` (appending one `queue.owner` line); keeps the actor's own task unchanged.
 */
export async function claimDecision(actor: QueueActor, ref: DecisionRef, ownerRevision: number | null, deps: FactoryQueueDeps): Promise<ClaimResult> {
  if (deps.isPeer()) return { kind: 'forbidden', status: 503, reason: 'team-primary-only' };
  let ctx: Context;
  try {
    ctx = await loadContext(ref.projectKey, deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return { kind: 'forbidden', status: 503, reason: 'team-unavailable' };
  }
  type Decided =
    | { kind: 'conflict'; reason: 'stale-revision' | 'owned-by-other'; effective: Effective }
    | { kind: 'kept'; effective: Effective }
    | { kind: 'claimed'; reason: 'claimed' | 'took-over-inactive'; effective: Effective };
  let decided: Decided;
  try {
    decided = await deps.updateOwnership<Decided>(ref.projectKey, ref.issueId, (current) => {
      const effective = effectiveOf(current, ref.issueId, deps);
      if (ownerRevision !== null && ownerRevision !== effective.revision) return { next: null, result: { kind: 'conflict', reason: 'stale-revision', effective } };
      if (effective.owner !== null && isActor(actor, effective.owner)) return { next: null, result: { kind: 'kept', effective } };
      let reason: 'claimed' | 'took-over-inactive' = 'claimed';
      if (effective.owner !== null) {
        if (ownerStatusOf(effective.owner, ref.projectKey, deps) !== 'inactive') return { next: null, result: { kind: 'conflict', reason: 'owned-by-other', effective } };
        reason = 'took-over-inactive';
      }
      const owner = actorOwner(actor);
      return { next: { owner }, result: { kind: 'claimed', reason, effective: { owner, revision: effective.revision + 1 } } };
    });
  } catch (error) {
    logError('ownership update failed', error);
    return { kind: 'forbidden', status: 503, reason: 'ownership-unavailable' };
  }
  const ownership = queueOwnership(decided.effective, ref.projectKey, ctx, deps, actor);
  if (decided.kind === 'conflict') return { kind: 'conflict', status: 409, reason: decided.reason, ownership };
  if (decided.kind === 'claimed') {
    void deps.appendTeamAudit(auditEntry(actor, 'queue.owner', ref, {
      outcome: 'allowed',
      status: 200,
      reason: decided.reason,
      newOwner: newOwnerText(decided.effective.owner),
      ownerRevision: decided.effective.revision,
    })).catch((error: unknown) => logError('team audit write failed', error));
  }
  return { kind: 'accepted', ownership, claimed: decided.kind === 'claimed' };
}

interface Refusal { readonly reply: Reply; readonly reason: string }

function answerLine(actor: QueueActor, ref: DecisionRef, input: { ownerRevision: number | null; requestPath: string }, extra: Partial<TeamAuditEntry> & Pick<TeamAuditEntry, 'outcome'>): TeamAuditEntry {
  return auditEntry(actor, 'queue.answer', ref, { method: 'POST', path: input.requestPath, ...(input.ownerRevision !== null ? { ownerRevision: input.ownerRevision } : {}), ...extra });
}

/** Synchronous: step 1, and an id that is closed already. */
function refusalAtOnce(actor: QueueActor, ref: DecisionRef, deps: FactoryQueueDeps): Refusal | null {
  if (actor.kind === 'member') {
    const decision = authorizeWorkspace(actor, { kind: 'agent', projectKey: ref.projectKey, agentId: ref.agentId }, 'act', deps.accessDeps());
    if (!decision.ok) return { reply: forbiddenReply(decision.status, decision.reason), reason: decision.reason };
    if ((deps.agentState(ref.agentId)?.issueId ?? '').toUpperCase() !== ref.issueId.toUpperCase()) {
      return { reply: forbiddenReply(403, 'no-project-context'), reason: 'no-project-context' };
    }
  }
  // D-1, D-4: a Deft escalation or menu is host-operator-only; it is never claimed, gated or delivered here.
  if (isDeftToolId(ref.decisionId) || answered.has(ref.decisionId)) return { reply: conflictReply('decision-closed', actor, null), reason: 'decision-closed' };
  return null;
}

/** Steps 3 and 4: the decision is still pending, exactly as named, and nobody else owns the task. */
async function openDecision(
  actor: QueueActor,
  ref: DecisionRef,
  input: { ownerRevision: number | null; answerCount?: number },
  deps: FactoryQueueDeps,
): Promise<Refusal | { readonly questions: PendingQuestion['questions']; readonly hostLogin: string | null }> {
  const pending = await deps.pendingQuestions(ref.agentId).catch((error: unknown) => {
    logError('cannot read pending questions', error);
    return [] as PendingQuestion[];
  });
  const matched = pending.find((question) => question.toolId === ref.decisionId);
  if (!matched) return { reply: conflictReply('decision-closed', actor, null), reason: 'decision-closed' };
  // The operator too: the agent must work on the path's task, so a claim and its audit line name the right task.
  if (actor.kind === 'operator' && (deps.agentState(ref.agentId)?.issueId ?? '').toUpperCase() !== ref.issueId.toUpperCase()) {
    return { reply: forbiddenReply(403, 'no-project-context'), reason: 'no-project-context' };
  }
  if (input.answerCount !== undefined && input.answerCount !== matched.questions.length) {
    return { reply: { status: 400, body: { error: `This question set needs ${matched.questions.length} answers, one per question.`, code: 'answer-count' } }, reason: 'answer-count' };
  }

  let ctx: Context;
  let record: WorkOwnershipRecord | null;
  try {
    ctx = await loadContext(ref.projectKey, deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return { reply: forbiddenReply(503, 'team-unavailable'), reason: 'team-unavailable' };
  }
  try {
    record = await deps.readOwnership(ref.projectKey, ref.issueId);
  } catch (error) {
    logError('cannot read task ownership', error);
    return { reply: forbiddenReply(503, 'ownership-unavailable'), reason: 'ownership-unavailable' };
  }
  const effective = effectiveOf(record, ref.issueId, deps);
  const ownership = queueOwnership(effective, ref.projectKey, ctx, deps, actor);
  if (input.ownerRevision !== null && input.ownerRevision !== effective.revision) {
    return { reply: conflictReply('stale-revision', actor, ownership), reason: 'stale-revision' };
  }
  if (effective.owner !== null && !isActor(actor, effective.owner) && ownership.ownerStatus !== 'inactive') {
    return { reply: conflictReply('owned-by-other', actor, ownership), reason: 'owned-by-other' };
  }
  return { questions: matched.questions, hostLogin: ctx.hostLogin };
}

/**
 * May this answer be given now (PAN-7885)? Gives the questions, or the refusal that `submitDecisionAnswer` would give,
 * with the same denied audit line. It marks and claims nothing.
 */
export async function checkDecisionAnswer(
  actor: QueueActor,
  ref: DecisionRef,
  input: { ownerRevision: number | null; requestPath: string; answerCount: number },
  deps: FactoryQueueDeps,
): Promise<{ readonly refused: Reply } | { readonly questions: PendingQuestion['questions'] }> {
  if (deps.isPeer()) return { refused: forbiddenReply(503, 'team-primary-only') };
  pruneAnswered(deps.now(), deps);
  const checked = refusalAtOnce(actor, ref, deps) ?? await openDecision(actor, ref, input, deps);
  if ('questions' in checked) return { questions: checked.questions };
  await appendLogged(answerLine(actor, ref, input, { outcome: 'denied', status: checked.reply.status, reason: checked.reason }), deps);
  return { refused: checked.reply };
}

/** D-5: accept exactly one answer per decision of a shared project. See the module header for the seven steps. */
export async function submitDecisionAnswer(
  actor: QueueActor,
  ref: DecisionRef,
  input: {
    ownerRevision: number | null;
    requestPath: string;
    deliver: () => Promise<{ status?: number; body: Record<string, unknown> }>;
    /** When given, the answer must carry one entry per question of the set (the team paths). */
    answerCount?: number;
  },
  deps: FactoryQueueDeps,
): Promise<Reply> {
  // Everything up to the in-flight mark is synchronous: two answers started together cannot both pass step 2.
  if (deps.isPeer()) return forbiddenReply(503, 'team-primary-only');
  pruneAnswered(deps.now(), deps);
  const line = (extra: Partial<TeamAuditEntry> & Pick<TeamAuditEntry, 'outcome'>) => answerLine(actor, ref, input, extra);
  const refuse = async ({ reply, reason }: Refusal): Promise<Reply> => {
    await appendLogged(line({ outcome: 'denied', status: reply.status, reason }), deps);
    return reply;
  };

  // Step 1: authorize. Step 2: one answer per decision.
  const refusal = refusalAtOnce(actor, ref, deps);
  if (refusal !== null) return refuse(refusal);
  const busy = inFlight.get(ref.decisionId);
  if (busy) {
    const answeringBy = busy.kind === 'operator' && busy.login === null ? { kind: 'operator' as const, login: await deps.hostLogin().catch(() => null) } : busy;
    return refuse({ reply: conflictReply('decision-busy', actor, null, answeringBy), reason: 'decision-busy' });
  }
  inFlight.set(ref.decisionId, actorAsOwner(actor, null));
  try {
    // Steps 3 and 4: the decision is still pending, and nobody else owns the task.
    const open = await openDecision(actor, ref, input, deps);
    if ('reply' in open) return await refuse(open);
    inFlight.set(ref.decisionId, actorAsOwner(actor, open.hostLogin));

    // Step 5: the intent line is on disk before anything acts.
    const requestId = randomUUID();
    const intent = line({ requestId, outcome: 'pending' });
    const written = await deps.appendTeamAudit(intent).then(() => true, (error: unknown) => {
      logError('team audit write failed', error);
      return false;
    });
    if (!written) return forbiddenReply(503, 'audit-unavailable');

    // Step 6: the compare-and-set claim.
    const claim = await claimDecision(actor, ref, input.ownerRevision, deps);
    if (claim.kind !== 'accepted') {
      const reply = claimReply(claim, actor);
      await appendLogged({ ...intent, outcome: claim.kind === 'conflict' ? 'denied' : 'failed', status: reply.status, reason: claim.reason }, deps);
      return reply;
    }

    // Step 7: deliver through the answer door.
    let delivered: { status?: number; body: Record<string, unknown> };
    try {
      delivered = await input.deliver();
    } catch (error) {
      logError('answer delivery failed', error);
      delivered = { status: 500, body: { error: 'internal error' } };
    }
    const status = delivered.status ?? 200;
    if (status < 400) answered.set(ref.decisionId, { at: deps.now(), agentId: ref.agentId });
    await appendLogged({ ...intent, outcome: status < 400 ? 'allowed' : 'failed', status }, deps);
    return { status, body: { ...delivered.body, ownership: claim.ownership } };
  } finally {
    inFlight.delete(ref.decisionId);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Explicit ownership changes
// ---------------------------------------------------------------------------------------------------------------

/** D-8, D-9: release, hand off, claim or reassign a task explicitly. */
export async function transferOwnership(
  actor: QueueActor,
  task: { projectKey: string; issueId: string },
  input: { expectedRevision: number; owner: WorkOwner | null; requestPath: string },
  deps: FactoryQueueDeps,
): Promise<Reply> {
  if (deps.isPeer()) return forbiddenReply(503, 'team-primary-only');
  const line = (extra: Partial<TeamAuditEntry> & Pick<TeamAuditEntry, 'outcome'>) =>
    auditEntry(actor, 'queue.owner', task, { method: 'POST', path: input.requestPath, newOwner: newOwnerText(input.owner), ...extra });
  const refuse = async (reply: Reply, reason: string): Promise<Reply> => {
    await appendLogged(line({ outcome: 'denied', status: reply.status, reason }), deps);
    return reply;
  };

  let role: AccessRole | 'operator' = 'operator';
  if (actor.kind === 'member') {
    const decision = authorizeWorkspace(actor, { kind: 'issue', projectKey: task.projectKey, issueId: task.issueId }, 'act', deps.accessDeps());
    if (!decision.ok) return refuse(forbiddenReply(decision.status, decision.reason), decision.reason);
    role = decision.role;
  }

  let ctx: Context & { linked: boolean };
  try {
    ctx = await loadContext(task.projectKey, deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return refuse(forbiddenReply(503, 'team-unavailable'), 'team-unavailable');
  }
  if (!ctx.linked) {
    if (actor.kind === 'operator') return { status: 404, body: { error: 'project-not-shared' } };
    return refuse(forbiddenReply(403, 'not-shared'), 'not-shared');
  }
  let record: WorkOwnershipRecord | null;
  try {
    record = await deps.readOwnership(task.projectKey, task.issueId);
  } catch (error) {
    logError('cannot read task ownership', error);
    return refuse(forbiddenReply(503, 'ownership-unavailable'), 'ownership-unavailable');
  }
  const effective = effectiveOf(record, task.issueId, deps);
  const ownership = queueOwnership(effective, task.projectKey, ctx, deps, actor);
  if (input.expectedRevision !== effective.revision) return refuse(conflictReply('stale-revision', actor, ownership), 'stale-revision');
  if (sameOwner(effective.owner, input.owner)) return { status: 200, body: { ownership, changed: false } };

  // D-8: the operator and a project-owner member may change anything; an editor may give away or release a task it
  // owns, and may claim (for itself) an unowned task or one whose owner is inactive.
  if (actor.kind === 'member' && role !== 'owner') {
    const ownsIt = effective.owner !== null && isActor(actor, effective.owner);
    const claimable = effective.owner === null || ownership.ownerStatus === 'inactive';
    const claimsForSelf = input.owner !== null && isActor(actor, input.owner);
    if (!ownsIt && !(claimable && claimsForSelf)) return refuse(forbiddenReply(403, 'not-owner'), 'not-owner');
  }
  if (input.owner?.kind === 'member' && memberStatus(input.owner.userId, task.projectKey, deps) !== 'active') {
    return refuse(conflictReply('owner-not-eligible', actor, ownership), 'owner-not-eligible');
  }

  const requestId = randomUUID();
  const intent = line({ requestId, outcome: 'pending', ownerRevision: effective.revision });
  const written = await deps.appendTeamAudit(intent).then(() => true, (error: unknown) => {
    logError('team audit write failed', error);
    return false;
  });
  if (!written) return forbiddenReply(503, 'audit-unavailable');

  let next: Effective | 'stale' | 'not-eligible';
  try {
    next = await deps.updateOwnership<Effective | 'stale' | 'not-eligible'>(task.projectKey, task.issueId, (current) => {
      const now = effectiveOf(current, task.issueId, deps);
      // Compare-and-set on the revision and on the owner the checks above judged (a start can derive an owner at 0).
      if (now.revision !== input.expectedRevision || !sameOwner(now.owner, effective.owner)) return { next: null, result: 'stale' };
      if (input.owner?.kind === 'member' && memberStatus(input.owner.userId, task.projectKey, deps) !== 'active') return { next: null, result: 'not-eligible' };
      return { next: { owner: input.owner }, result: { owner: input.owner, revision: now.revision + 1 } };
    });
  } catch (error) {
    logError('ownership update failed', error);
    const reply = forbiddenReply(503, 'ownership-unavailable');
    await appendLogged({ ...intent, outcome: 'failed', status: reply.status, reason: 'ownership-unavailable' }, deps);
    return reply;
  }
  if (next === 'stale' || next === 'not-eligible') {
    const reason = next === 'stale' ? 'stale-revision' : 'owner-not-eligible';
    const reply = conflictReply(reason, actor, ownership);
    await appendLogged({ ...intent, outcome: 'denied', status: 409, reason }, deps);
    return reply;
  }
  await appendLogged({ ...intent, outcome: 'allowed', status: 200, ownerRevision: next.revision }, deps);
  return { status: 200, body: { ownership: queueOwnership(next, task.projectKey, ctx, deps, actor), changed: true } };
}

// ---------------------------------------------------------------------------------------------------------------
// The shared queue
// ---------------------------------------------------------------------------------------------------------------

function queueDecision(agentId: string, pending: PendingQuestion): QueueDecision {
  return {
    decisionId: pending.toolId,
    agentId,
    kind: isOperatorDecisionToolId(pending.toolId) ? 'operator-decision' : 'question',
    askedAt: pending.timestamp,
    questions: pending.questions.map((question) => ({
      question: question.question,
      header: question.header,
      ...(question.context ? { context: question.context } : {}),
      multiSelect: question.multiSelect,
      options: question.options.map((option) => ({ label: option.label, description: option.description })),
    })),
  };
}

function askedAtMs(task: QueueTask): number {
  return Math.min(...task.decisions.map((decision) => {
    const ms = Date.parse(decision.askedAt);
    return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
  }));
}

/** D-2: the authorized projection of a shared project's tasks, ownership and open decisions. */
export async function buildQueue(actor: QueueActor, projectKey: string, deps: FactoryQueueDeps): Promise<{ status: number; body: QueueBody | Record<string, unknown> }> {
  if (deps.isPeer()) return forbiddenReply(503, 'team-primary-only');
  let role: AccessRole | 'operator' = 'operator';
  if (actor.kind === 'member') {
    const decision = authorizeWorkspace(actor, { kind: 'project', projectKey }, 'read', deps.accessDeps());
    if (!decision.ok) return forbiddenReply(decision.status, decision.reason);
    role = decision.role;
  }
  let ctx: Context & { linked: boolean };
  try {
    ctx = await loadContext(projectKey, deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return forbiddenReply(503, 'team-unavailable');
  }
  if (!ctx.linked) return actor.kind === 'operator' ? { status: 404, body: { error: 'project-not-shared' } } : forbiddenReply(403, 'not-shared');

  const agentsByIssue = new Map<string, AgentState[]>();
  for (const agent of deps.listAgents()) {
    if (!agent.issueId) continue;
    const key = agent.issueId.toUpperCase();
    agentsByIssue.set(key, [...(agentsByIssue.get(key) ?? []), agent]);
  }
  const issues = deps.openIssues().filter((issue) => issue.identifier && deps.issueProject(issue.identifier, issue.labels) === projectKey);
  let records: Record<string, WorkOwnershipRecord>;
  try {
    records = await deps.readProjectOwnership(projectKey);
  } catch (error) {
    logError('cannot read task ownership', error);
    return forbiddenReply(503, 'ownership-unavailable');
  }
  const now = deps.now();

  let tasks: Array<QueueTask | null>;
  try {
    tasks = await Promise.all(issues.map(async (issue): Promise<QueueTask | null> => {
      const issueId = (issue.identifier ?? '').toUpperCase();
      const agents = agentsByIssue.get(issueId) ?? [];
      const record = records[issueId] ?? null;
      const live = agents.some((agent) => agent.status === 'starting' || agent.status === 'running');
      if (!live && !(record && record.owner !== null)) return null;
      const ownership = queueOwnership(effectiveOf(record, issueId, deps), projectKey, ctx, deps, actor);
      const decisions: QueueDecision[] = [];
      for (const agent of agents) {
        if (agent.status !== 'running') continue;
        const pending = await deps.pendingQuestions(agent.id).catch((error: unknown) => {
          logError('cannot read pending questions', error);
          return [] as PendingQuestion[];
        });
        pruneAnswered(now, deps, { agentId: agent.id, toolIds: new Set(pending.map((question) => question.toolId)) });
        for (const question of pending) {
          if (isDeftToolId(question.toolId) || answered.has(question.toolId)) continue;
          decisions.push(queueDecision(agent.id, question));
        }
      }
      return {
        issueId: issue.identifier ?? issueId,
        title: issue.title ?? '',
        state: issue.status ?? issue.state ?? '',
        ...ownership,
        agents: agents.map((agent) => ({ agentId: agent.id, role: String(agent.role), status: agent.status })),
        decisions,
      };
    }));
  } catch (error) {
    logError('cannot read task ownership', error);
    return forbiddenReply(503, 'ownership-unavailable');
  }

  const listed = tasks.filter((task): task is QueueTask => task !== null).sort((a, b) => {
    if (a.decisions.length > 0 !== b.decisions.length > 0) return a.decisions.length > 0 ? -1 : 1;
    if (a.decisions.length > 0) {
      const byAsked = askedAtMs(a) - askedAtMs(b);
      if (byAsked !== 0) return byAsked;
    }
    return a.issueId.localeCompare(b.issueId);
  });

  const assignees = new Map<string, { userId: string; login: string }>();
  for (const record of deps.liveMemberRecords()) {
    if (record.orgId !== ctx.orgId || assignees.has(record.memberUserId)) continue;
    if (memberStatus(record.memberUserId, projectKey, deps) !== 'active') continue;
    assignees.set(record.memberUserId, { userId: record.memberUserId, login: memberLogin(record.memberUserId, ctx, deps, actor) });
  }

  const body: QueueBody = {
    projectKey,
    principal: actor.kind === 'member' ? { kind: 'member', userId: actor.userId, login: actor.login } : { kind: 'operator', login: ctx.hostLogin },
    role,
    canAnswer: role === 'operator' || role === 'editor' || role === 'owner',
    generatedAt: new Date(deps.now()).toISOString(),
    assignees: [...assignees.values()].sort((a, b) => a.login.localeCompare(b.login)),
    tasks: listed,
    messages: actor.kind === 'member' ? deps.messagesOf(actor, projectKey) : [],
  };
  return { status: 200, body };
}

// ---------------------------------------------------------------------------------------------------------------
// Routing helpers for the operator answer route and the push service
// ---------------------------------------------------------------------------------------------------------------

/** For the push service and the operator gate; null when the agent's project is not shared (caller keeps the main-branch path). */
export async function teamDecisionRef(agentId: string, toolUseId: string | undefined, deps: FactoryQueueDeps): Promise<DecisionRef | null> {
  const issueId = deps.agentState(agentId)?.issueId;
  if (!issueId) return null;
  const projectKey = deps.issueProject(issueId);
  if (projectKey === null) return null;
  let links: Record<string, TeamLink>;
  try {
    links = await deps.readTeamLinks();
  } catch (error) {
    logError('cannot read the team links', error);
    return null;
  }
  if (!Object.hasOwn(links, projectKey)) return null;
  let decisionId = toolUseId;
  if (decisionId === undefined) {
    const pending = await deps.pendingQuestions(agentId).catch(() => [] as PendingQuestion[]);
    decisionId = pending.find((question) => !isDeftToolId(question.toolId))?.toolId;
  }
  if (decisionId === undefined || isDeftToolId(decisionId)) return null;
  return { projectKey, issueId: issueId.toUpperCase(), agentId, decisionId };
}

/** Sync: true when the issue's task is owned by a teammate whose status is `active`. False on any missing fact, `unknown` or `inactive` (fail toward the operator). */
export function isQuestionRoutedToTeammate(issueId: string, deps: FactoryQueueDeps = liveFactoryQueueDeps()): boolean {
  try {
    const projectKey = deps.issueProject(issueId);
    if (projectKey === null) return false;
    const record = deps.peekOwnership(projectKey, issueId);
    if (record === undefined) return false;
    const owner = effectiveOf(record, issueId, deps).owner;
    return owner?.kind === 'member' && memberStatus(owner.userId, projectKey, deps) === 'active';
  } catch (error) {
    logError('cannot route a question', error);
    return false;
  }
}
