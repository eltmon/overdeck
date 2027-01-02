/**
 * The Linear Agent Session mirror's pure mapping (PAN-6148 WI-4, FR-1, FR-2, FR-4 to FR-7).
 *
 * `mirrorLinear` takes what Overdeck knows about one issue (`MirrorFacts`: derived state, plan,
 * pending questions, pending pipeline errors, the last agent activity) and what the mirror ledger
 * says was already written to the target session (`MirrorEntry`), and returns the ops the session
 * still needs, in D-5 order: pull request link, plan, questions, errors, state thought, progress,
 * keepalive, and the terminal response last. It reads no clock, file or network; the service
 * (`linear-mirror-service.ts`) supplies the facts and posts the ops.
 *
 * - One-shot ops carry a mark key (`pr:<url>`, `q:<toolUseId>:<index>`, `edge:<type>:<at>`); a key
 *   already in the ledger is never emitted again (D-4).
 * - Each question is one elicitation that ends with `ANSWER_HINT`: a reply in the session answers
 *   it (PAN-6149, `factory-linearReply.ts`), or the operator answers in the dashboard. Without `showQuestions`
 *   (PAN-7892, PAN-8481) the session hears nothing for 4 hours, and then one sentence per question set
 *   (`question-places.ts`). Its key is not a question's key, so a reply to it answers nothing.
 * - The plan is the top-level xBRIEF items, mapped by the D-8 status table and sent only when its
 *   hash changed. A progress op is an ephemeral `action`, at most once a minute and never while a
 *   question is open (D-7). A keepalive is an ephemeral thought after 20 minutes without a post
 *   while work runs (D-9). A state thought marks each pipeline move (D-10); the ones that only say that
 *   work goes on are ephemeral too (PAN-8484).
 * - Terminal (D-11): a live `merge.completed`, or derived `merged` / `closed`, posts one final
 *   `response`. Derived triggers apply only when the ledger saw the issue unfinished first, so a
 *   session that starts on an already-merged issue gets no false "done".
 *
 * Text a tool description may carry (a URL, a search pattern) is sent only for `Bash`, `Agent` and
 * `Task`, whose description is the agent's own summary (D-7).
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import type { AgentEnrichmentChangedEvent, DerivedIssueState, DerivedPrState } from '@overdeck/contracts';

import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { readWorkspacePlanSync } from '../../../lib/xbrief/io.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';
import { type LinearActivity, type LinearExternalUrl, type LinearPlanStep, passing } from './linear-agent-api.js';
import type { MirrorEntry } from './linear-mirror-ledger.js';
import { isQuestionOverdue, WAITS_FOR_OPERATOR } from './question-places.js';

export const PLAN_MAX_STEPS = 50;
export const PLAN_STEP_MAX_CHARS = 200;
export const ELICITATION_MAX_CHARS = 2000;
export const SELECT_MAX_OPTIONS = 10;
export const PROGRESS_MIN_INTERVAL_MS = 60_000;
export const KEEPALIVE_MS = 20 * 60_000;
export const WORK_ACTIVE_WINDOW_MS = 25 * 60_000;
export const DESCRIPTION_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Agent', 'Task']);
/** PAN-6149 D-15: the line that ends each question; a reply in the session answers it (factory-linearReply.ts). */
export const ANSWER_HINT = 'Reply here to answer, or answer in the Overdeck dashboard on this machine.';

export type MirrorErrorKind =
  | 'merge.failed'
  | 'review.stall-escalated'
  | 'conflict.repair-escalated'
  | 'merge.refusal-escalated'
  | 'verification.deferral-escalated'
  | 'planning.failed';

export interface MirrorQuestion {
  readonly key: string;
  readonly askedAt: string;
  readonly question: string;
  readonly context?: string;
  readonly multiSelect: boolean;
  readonly options: readonly string[];
}

export interface MirrorError {
  readonly key: string;
  readonly at: string;
  readonly kind: MirrorErrorKind;
}

export interface MirrorActivity {
  readonly activity: 'working' | 'thinking' | 'waiting' | 'idle' | 'stopped';
  readonly tool: string | null;
  readonly description: string | null;
  readonly at: number;
}

export interface MirrorFacts {
  /** Uppercase issue identifier. */
  readonly issueId: string;
  readonly derived: DerivedIssueState | null;
  /** The session plan, or null when there is none or this pass does not read it (D-2). */
  readonly plan: readonly LinearPlanStep[] | null;
  /** Pending questions now, ordered. */
  readonly questions: readonly MirrorQuestion[];
  /** The owner started the run and wants questions in shared places, so they may be posted. */
  readonly showQuestions: boolean;
  /** Pending pipeline errors, oldest first. */
  readonly errors: readonly MirrorError[];
  /** The last activity of `agent-<id>` or `planning-<id>`. */
  readonly activity: MirrorActivity | null;
  /** A live `merge.completed` journal entry was seen (D-11 a). */
  readonly mergeCompleted: boolean;
}

export interface ProgressMemo {
  readonly signature: string | null;
  readonly postedAt: number | null;
}

export type MirrorOp =
  | { readonly kind: 'pr'; readonly key: string; readonly url: LinearExternalUrl }
  | { readonly kind: 'plan'; readonly hash: string; readonly steps: readonly LinearPlanStep[] }
  | { readonly kind: 'question'; readonly key: string; readonly activity: LinearActivity }
  | { readonly kind: 'error'; readonly key: string; readonly activity: LinearActivity }
  | { readonly kind: 'state'; readonly state: string; readonly activity: LinearActivity | null }
  | { readonly kind: 'progress'; readonly signature: string; readonly activity: LinearActivity }
  | { readonly kind: 'keepalive'; readonly activity: LinearActivity }
  | { readonly kind: 'terminal'; readonly activity: LinearActivity };

type PrLike = Pick<DerivedPrState, 'url' | 'number'>;

/** `!<n>` for a GitLab merge request, else `#<n>`. */
export function prRef(pr: PrLike): string {
  return pr.url.includes('/-/merge_requests/') ? `!${pr.number}` : `#${pr.number}`;
}

/** `Merge request !<n>` or `Pull request #<n>`: the external URL label. */
export function prLabel(pr: PrLike): string {
  return pr.url.includes('/-/merge_requests/') ? `Merge request ${prRef(pr)}` : `Pull request ${prRef(pr)}`;
}

function prLink(pr: PrLike): string {
  return `[${prRef(pr)}](${pr.url})`;
}

/** The D-10 thought for a state, or null for a state that posts nothing. */
export function stateThought(state: string, id: string, pr: PrLike | null): string | null {
  switch (state) {
    case 'working':
      return `Working on ${id}.`;
    case 'in-review':
      return pr ? `${id} is in review: ${prLink(pr)}.` : `${id} is in review.`;
    case 'changes-requested':
      return `Review asked for changes to ${id}. The agent is making them.`;
    case 'ready':
      return pr ? `${id} passed review and checks and is ready to merge: ${prLink(pr)}.` : `${id} passed review and checks and is ready to merge.`;
    default:
      return null;
  }
}

/** The states whose thought only says that work goes on (PAN-8484). */
const WORK_GOES_ON: ReadonlySet<string> = new Set(['working', 'changes-requested']);

/** The terminal response after a merge (D-11 a and b). */
export function terminalResponse(id: string, pr: PrLike | null): string {
  return pr ? `Merged ${prLink(pr)}. ${id} is done.` : `Merged. ${id} is done.`;
}

/** The terminal response when the issue closed without a merge (D-11 c). */
export function closedResponse(id: string): string {
  return `${id} was closed without a merge. Overdeck will not post more updates here.`;
}

export function errorBody(kind: MirrorErrorKind, id: string): string {
  switch (kind) {
    case 'merge.failed':
      return `Merging ${id} failed. Open the Overdeck dashboard on this machine to see why.`;
    case 'review.stall-escalated':
      return `The review of ${id} stalled and needs a person. Open the Overdeck dashboard on this machine.`;
    case 'conflict.repair-escalated':
      return `${id} has a merge conflict that Overdeck could not repair. Open the Overdeck dashboard on this machine.`;
    case 'merge.refusal-escalated':
      return `The merge of ${id} is stuck and needs a person. Open the Overdeck dashboard on this machine.`;
    case 'verification.deferral-escalated':
      return `The checks for ${id} could not run because its stack is down. Open the Overdeck dashboard on this machine.`;
    case 'planning.failed':
      return `Planning ${id} failed. Open the Overdeck dashboard on this machine to see why.`;
  }
}

export const KEEPALIVE_THOUGHT = (id: string): string => `Still working on ${id}.`;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The D-8 status table. */
export function stepStatus(status: string | undefined): LinearPlanStep['status'] {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'running':
    case 'in_progress':
      return 'inProgress';
    case 'cancelled':
      return 'canceled';
    default:
      return 'pending';
  }
}

/** Top-level xBRIEF items as session plan steps (D-8): acceptance-criterion sub-items are not steps. */
export function planSteps(doc: XBriefDocument): LinearPlanStep[] {
  return doc.plan.items
    .slice(0, PLAN_MAX_STEPS)
    .map((item) => ({ content: truncate(item.title, PLAN_STEP_MAX_CHARS), status: stepStatus(item.status) }));
}

/** SHA-256 hex of the JSON of the step array. */
export function planHash(steps: readonly LinearPlanStep[]): string {
  return createHash('sha256')
    .update(JSON.stringify(steps.map((step) => ({ content: step.content, status: step.status }))))
    .digest('hex');
}

/** The pending AskUserQuestion (or `pan ask` decision) of an enrichment event, one entry per question (D-13). */
export function questionsFromEnrichment(payload: AgentEnrichmentChangedEvent['payload']): MirrorQuestion[] {
  const pending = payload.pendingAskUserQuestion;
  if (pending === undefined) return [];
  return pending.questions.map((question, index) => ({
    key: `q:${pending.toolUseId}:${index}`,
    askedAt: pending.askedAt,
    question: question.question,
    ...(question.context !== undefined && question.context !== '' ? { context: question.context } : {}),
    multiSelect: question.multiSelect === true,
    options: question.options.map((option) => option.label),
  }));
}

/** The issue's workspace plan as session steps; null when the project, workspace or xBRIEF is missing. Never throws. */
export function readPlanSteps(issueId: string): LinearPlanStep[] | null {
  try {
    const project = resolveProjectFromIssueSync(issueId);
    if (project === null) return null;
    const doc = readWorkspacePlanSync(join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`));
    return doc === null ? null : planSteps(doc);
  } catch {
    return null;
  }
}

const WORK_STATES: ReadonlySet<string> = new Set(['working', 'in-review', 'changes-requested']);

/** D-9: the pipeline is working on the issue, or its work or planning agent was active recently. */
export function workRuns(facts: MirrorFacts, now: number): boolean {
  if (facts.derived !== null && WORK_STATES.has(facts.derived.state)) return true;
  const activity = facts.activity;
  return (
    activity !== null &&
    (activity.activity === 'working' || activity.activity === 'thinking') &&
    now - activity.at <= WORK_ACTIVE_WINDOW_MS
  );
}

function elicitation(question: MirrorQuestion): LinearActivity {
  const single = !question.multiSelect && question.options.length > 0;
  let text = question.question;
  if (question.context !== undefined) text += `\n\n${question.context}`;
  if (question.multiSelect && question.options.length > 0) text += `\n\nOptions: ${question.options.join(', ')}.`;
  const suffix = `\n\n${ANSWER_HINT}`;
  const body = `${truncate(text, ELICITATION_MAX_CHARS - suffix.length)}${suffix}`;
  if (!single) return { type: 'elicitation', body };
  return {
    type: 'elicitation',
    body,
    options: question.options.slice(0, SELECT_MAX_OPTIONS).map((label) => ({ label, value: label })),
  };
}

/** One key for all questions of a set: `q:<toolUseId>:<index>` → `decision:<toolUseId>`. */
function decisionKey({ key }: MirrorQuestion): string {
  return `decision:${key.slice('q:'.length, key.lastIndexOf(':'))}`;
}

type Terminal = { readonly kind: 'merged' } | { readonly kind: 'closed' };

/** D-11: which terminal response applies, or null. */
function terminalOf(facts: MirrorFacts, entry: MirrorEntry): Terminal | null {
  if (facts.mergeCompleted) return { kind: 'merged' };
  const derived = facts.derived;
  if (derived === null) return null;
  const sawUnfinished = entry.lastState !== null && entry.lastState !== 'merged' && entry.lastState !== 'closed';
  if (!sawUnfinished) return null;
  if (derived.state === 'merged' || (derived.state === 'closed' && derived.pr?.merged === true)) return { kind: 'merged' };
  if (derived.state === 'closed') return { kind: 'closed' };
  return null;
}

/** One session's facts and marks in, the ops it still needs out, in D-5 order. Pure. */
export function mirrorLinear(input: {
  readonly facts: MirrorFacts;
  readonly entry: MirrorEntry;
  readonly progress: ProgressMemo;
  readonly planDisabled: boolean;
  readonly now: number;
}): MirrorOp[] {
  const { facts, entry, progress, planDisabled, now } = input;
  if (entry.keys.includes('terminal')) return [];
  const id = facts.issueId;
  const marked = new Set(entry.keys);
  const pr = facts.derived?.pr ?? null;
  const ops: MirrorOp[] = [];

  if (pr !== null) {
    const key = `pr:${pr.url}`;
    if (!marked.has(key)) ops.push({ kind: 'pr', key, url: { label: prLabel(pr), url: pr.url } });
  }

  if (!planDisabled && facts.plan !== null && facts.plan.length > 0) {
    const hash = planHash(facts.plan);
    if (hash !== entry.planHash) ops.push({ kind: 'plan', hash, steps: facts.plan });
  }

  for (const question of facts.questions) {
    // A question that was posted stands there for an answer, also when the setting is off now.
    if (marked.has(question.key)) continue;
    if (facts.showQuestions) {
      ops.push({ kind: 'question', key: question.key, activity: elicitation(question) });
      continue;
    }
    const key = decisionKey(question);
    if (marked.has(key) || !isQuestionOverdue(Date.parse(question.askedAt), now)) continue;
    marked.add(key);
    ops.push({ kind: 'question', key, activity: { type: 'thought', body: WAITS_FOR_OPERATOR } });
  }

  let errorPosted = false;
  for (const error of facts.errors) {
    if (marked.has(error.key)) continue;
    ops.push({ kind: 'error', key: error.key, activity: { type: 'error', body: errorBody(error.kind, id) } });
    errorPosted = true;
  }

  const terminal = terminalOf(facts, entry);
  if (terminal !== null) {
    const body = terminal.kind === 'merged' ? terminalResponse(id, pr) : closedResponse(id);
    ops.push({ kind: 'terminal', activity: { type: 'response', body } });
    return ops;
  }

  // A question waiting for an answer: any new activity would take the session out of its
  // waiting-for-input state, so no progress and no keepalive (D-7, D-9).
  const questionOpen = facts.questions.length > 0;
  let posted = errorPosted;

  if (facts.derived !== null && facts.derived.state !== entry.lastState) {
    const { state } = facts.derived;
    const thought = stateThought(state, id, pr);
    ops.push({ kind: 'state', state, activity: thought === null ? null : WORK_GOES_ON.has(state) ? passing(thought) : { type: 'thought', body: thought } });
    if (thought !== null) posted = true;
  }

  const activity = facts.activity;
  if (!questionOpen && activity !== null && activity.activity === 'working' && activity.tool !== null) {
    const step = facts.plan?.find((candidate) => candidate.status === 'inProgress');
    const parameter =
      DESCRIPTION_TOOLS.has(activity.tool) && activity.description !== null && activity.description !== ''
        ? activity.description
        : (step?.content ?? id);
    const signature = `${activity.tool}|${parameter}`;
    const intervalPassed = progress.postedAt === null || now - progress.postedAt >= PROGRESS_MIN_INTERVAL_MS;
    if (signature !== progress.signature && intervalPassed) {
      ops.push({ kind: 'progress', signature, activity: { type: 'action', action: activity.tool, parameter, ephemeral: true } });
      posted = true;
    }
  }

  if (
    !posted &&
    !questionOpen &&
    workRuns(facts, now) &&
    (entry.lastPostAt === null || now - entry.lastPostAt >= KEEPALIVE_MS)
  ) {
    ops.push({ kind: 'keepalive', activity: { type: 'thought', body: KEEPALIVE_THOUGHT(id), ephemeral: true } });
  }

  return ops;
}
