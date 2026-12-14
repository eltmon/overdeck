/**
 * Linear replies and mentions (PAN-6149 FR-1 to FR-5).
 *
 * The Linear delegation handler (`factory-linearStart.ts`) passes two kinds of input here:
 *
 * - A **reply** (a `prompted` event that is not a stop) in any session other than one that waits for
 *   its project question. Before it reads any text, `replyLinear` checks that the stored session
 *   belongs to the command's installation and issue (D-3, `failed session_mismatch`, nothing posted).
 *   In a session of the issue's active run, a reply answers the agent's pending question when the
 *   mirror showed that question in this session (D-6: matched by its immutable tool-use id through
 *   the mirror ledger key `q:<toolId>:0`). A single-choice pick maps to its option label; anything
 *   else is passed as free text (D-7). A question set with several questions takes one reply per
 *   question, collected in memory only. Any other reply, and any reply in a `mention` session, goes
 *   to the issue's running agent as one message (D-5, D-8): keyed `linear:<event id>` so a
 *   redelivered reply lands once, with one unkeyed retry on a transport that cannot enforce a key.
 *   With no agent running, nothing is delivered and nothing is resumed. A reply in a session with no
 *   live run of its own (a refused mention, a stopped run, an unknown session) is handled as a
 *   mention (D-4).
 * - A **mention** (a `created` session on an issue not delegated to Overdeck, D-10). When the issue's
 *   agent runs, the comment reaches it as one message and the session becomes `mention`. Otherwise,
 *   in a team mapped to a Linear-tracked project, Overdeck starts a project conversation seeded with
 *   the issue and the comment (D-11, configured defaults: no model is chosen here); the session
 *   becomes `conversation` with a pending turn, and `linear-conversation-relay.ts` posts the answer.
 *   A reply in a `conversation` session is passed to that conversation and starts a new pending turn
 *   (D-11). A mention never calls `pan start`, `pan resume` or `pan kill`. The conversation's no-edit rule is
 *   in its prompt only: Overdeck has no read-only conversation (documented limitation).
 *
 * Every delivery runs in a follower on a per-target promise chain (`LinearDeliveryQueue`), so
 * `replyLinear` never waits for an agent: the intake answers Linear events one at a time, and a
 * handler that waits would stall every later event. The follower posts the delivery's result to the
 * session and never throws. `replyLinear` returns `retry` only before its first side effect, so the
 * intake ledger's claim is what makes a redelivered reply land once (D-8, NFR-1).
 *
 * A reply never answers a permission prompt, a plan approval or a pane menu: the mirror never posts
 * those, so no mirrored key matches them. No reply, comment, question or answer text is stored or
 * logged; log lines are `[linear-agent] <deliveryId> <outcome>` (NFR-3).
 */
import type { PendingQuestion } from '../../../lib/agent-enrichment.js';
import type { MessageDeliveryOutcome } from '../../../lib/agents/messaging.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { buildTrackerTextEnvelope } from '../../../lib/tracker/untrusted-text.js';
import type { IntegrationHandlerOutcome } from './integration-handlers.js';
import type { LinearActivity } from './linear-agent-api.js';
import {
  NO_ISSUE_ERROR,
  trackerMismatchError,
  UNPARSEABLE_ERROR,
  type LinearCommandRun,
  type LinearRunDeps,
  type ResolvedLinearProject,
} from './linear-command-run.js';
import type { LinearSessionRecord, LinearSessionStore } from './linear-sessions.js';

/** D-7: an answer to a question is cut to this many characters. */
export const ANSWER_MAX_CHARS = 2000;
/** D-7: collected answers and answered question ids kept in memory, at most. */
export const REPLY_MEMORY_MAX = 100;
/** D-8: a reply's text is cut to this many characters before it is wrapped. */
export const REPLY_MAX_CHARS = 8000;
/** D-8: the caller name a steering message carries. */
export const LINEAR_REPLY_CALLER = 'linear-reply';
/** D-11: the mention comment and the issue context are cut to these lengths before they are wrapped. */
export const MENTION_COMMENT_MAX_CHARS = 4000;
export const MENTION_CONTEXT_MAX_CHARS = 20_000;
/** D-8: the delivery error of a transport that cannot enforce a key; the follower retries once unkeyed. */
const KEY_REFUSAL = 'cannot enforce a dedup key';

export const answerSentThought = (id: string): string => `Sent your answer to the agent working on ${id}.`;
export const partialAnswerThought = (k: number, n: number): string =>
  `Got your answer to question ${k} of ${n}. Reply with the answer to question ${k + 1}.`;
export const deliveryFailedError = (id: string): string =>
  `Overdeck could not deliver your message about ${id}. Open the Overdeck dashboard on this machine.`;
export const staleAnswerThought = (id: string): string =>
  `That question was already answered, so Overdeck sent your reply to the agent working on ${id} as a message.`;
export const replySentThought = (id: string): string => `Sent your reply to the agent working on ${id}.`;
export const noAgentResponse = (id: string): string =>
  `No agent is running for ${id} right now, so your reply was not delivered. Delegate ${id} to Overdeck to start it, or mention Overdeck to ask about it.`;
export const savedForDashboardThought = (id: string): string =>
  `The agent working on ${id} could not take your message right now. Overdeck saved it in the dashboard on this machine.`;
export const mentionSentResponse = (id: string): string =>
  `Sent your comment to the agent working on ${id}. Its progress shows in the Overdeck dashboard on this machine.`;
export const lookingThought = (id: string, projectName: string): string => `Looking into your comment on ${id} in ${projectName}.`;
export const mentionUnmappedResponse = (teamKey: string, id: string): string =>
  `Team ${teamKey} has no Overdeck project yet, so Overdeck cannot answer about ${id} here. Delegate an issue from team ${teamKey} to Overdeck once to pick its project, then mention Overdeck again.`;
export const EMPTY_MENTION_RESPONSE = 'Overdeck got the mention but no text. Mention Overdeck again with a question or a request in the same comment.';
export const conversationFailedError = (id: string): string =>
  `Overdeck could not start a conversation about ${id}. Open the Overdeck dashboard on this machine for details.`;
export const followUpThought = (id: string): string => `Passed your reply to the conversation about ${id}.`;
export const CONVERSATION_ENDED_RESPONSE = 'That conversation has ended. Mention Overdeck again to start a new one.';
export const CONVERSATION_STOPPED_RESPONSE = 'Stopped the conversation. Its transcript stays in the Overdeck dashboard on this machine.';

export type LinearReplyInput =
  | { readonly kind: 'reply'; readonly text: string; readonly record: LinearSessionRecord | null }
  | { readonly kind: 'mention'; readonly id: string; readonly teamKey: string; readonly text: string; readonly context: string | null };

/** Handler outcome codes (`done <code>`) of replyLinear; the follower's results are posted, not returned. */
export type LinearReplyOutcome =
  | 'answer_queued'
  | 'answer_partial'
  | 'steer_queued'
  | 'no_agent'
  | 'mention_queued'
  | 'conversation'
  | 'followup_queued';

/** A conversation door's status and decoded JSON body. */
export interface DoorAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** The answer path's result (`handlePostAgentAnswerQuestion`). */
export interface AnswerPathResult {
  readonly body: Record<string, unknown>;
  readonly status?: number;
}

export interface LinearReplyDeps extends LinearRunDeps {
  readonly sessions: Pick<LinearSessionStore, 'get' | 'upsert' | 'runOf' | 'setPendingTurn'>;
  /** D-5: `agent-<id>` when the work agent runs, else `planning-<id>` when its pane is alive, else null. */
  runningAgentOf(issueId: string): Promise<string | null>;
  /** The agent's open question sets (`getAgentPendingQuestions`). */
  pendingQuestions(agentId: string): Promise<readonly PendingQuestion[]>;
  /** The mirror ledger's posted keys for a session (D-14: the ledger the mirror writes). */
  mirroredKeys(sessionId: string): Promise<readonly string[]>;
  /** The dashboard's answer path (`handlePostAgentAnswerQuestion`). */
  answerQuestion(agentId: string, body: { readonly answers: string[]; readonly toolUseId: string }): Promise<AnswerPathResult>;
  /** A normal message to an agent (`messageAgent`, the function `pan tell` calls). */
  readonly messageAgent: (agentId: string, message: string, caller: string, opts: { readonly dedupKey?: string }) => Promise<MessageDeliveryOutcome>;
  resolveProject(identifier: string): ResolvedLinearProject | null;
  trackerOf(identifier: string): string;
  /** Starts a project conversation (`handleConversationCreate`), decoded to its status and JSON body. */
  createConversation(body: { readonly message: string; readonly projectKey: string; readonly issueId: string }): Promise<DoorAnswer>;
  /** Sends a message to a conversation (`handleConversationMessage`), decoded. */
  messageConversation(name: string, message: string): Promise<DoorAnswer>;
  /** The conversation's newest message id, or null (the relay's activity reader). */
  conversationLastMessageId(name: string): Promise<string | null>;
  /** Receives each follower, so a caller (or a test) can wait for it. */
  follow?(work: Promise<void>): void;
  /** In-memory delivery chains and collected answers; one per process by default. */
  readonly replyState?: LinearReplyState;
}

/**
 * D-8: one promise chain per delivery target (an agent id or a conversation name), so two quick
 * replies reach the target in order. A link never rejects.
 */
export class LinearDeliveryQueue {
  private readonly chains = new Map<string, Promise<void>>();

  run(target: string, work: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(target) ?? Promise.resolve();
    const link = previous.then(work).catch(() => undefined);
    this.chains.set(target, link);
    void link.then(() => {
      if (this.chains.get(target) === link) this.chains.delete(target);
    });
    return link;
  }
}

/** D-7: what this process remembers between replies. Lost on a dashboard restart (documented). */
export class LinearReplyState {
  readonly deliveries = new LinearDeliveryQueue();
  /** `<sessionId>:<toolId>` → the answers collected so far, in question order. */
  private readonly collected = new Map<string, string[]>();
  /** Question set ids this process answered from Linear. */
  private readonly answered = new Set<string>();

  collectedFor(sessionId: string, toolId: string): readonly string[] {
    return this.collected.get(`${sessionId}:${toolId}`) ?? [];
  }

  setCollected(sessionId: string, toolId: string, answers: string[]): void {
    const key = `${sessionId}:${toolId}`;
    this.collected.delete(key);
    this.collected.set(key, answers);
    trim(this.collected);
  }

  /** Drops the session's collected answers for sets that are no longer pending. */
  forgetClosed(sessionId: string, pendingToolIds: ReadonlySet<string>): void {
    const prefix = `${sessionId}:`;
    for (const key of [...this.collected.keys()]) {
      if (key.startsWith(prefix) && !pendingToolIds.has(key.slice(prefix.length))) this.collected.delete(key);
    }
  }

  wasAnswered(toolId: string): boolean {
    return this.answered.has(toolId);
  }

  markAnswered(sessionId: string, toolId: string): void {
    this.collected.delete(`${sessionId}:${toolId}`);
    this.answered.add(toolId);
    if (this.answered.size > REPLY_MEMORY_MAX) {
      const oldest = this.answered.values().next();
      if (!oldest.done) this.answered.delete(oldest.value);
    }
  }
}

function trim(map: Map<string, unknown>): void {
  while (map.size > REPLY_MEMORY_MAX) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

const defaultReplyState = new LinearReplyState();

type ReplyRun = LinearCommandRun<LinearReplyDeps>;

function stateOf(run: ReplyRun): LinearReplyState {
  return run.deps.replyState ?? defaultReplyState;
}

/** Schedules `work` on the target's chain and hands the link to `deps.follow`. */
function schedule(run: ReplyRun, target: string, work: () => Promise<void>): void {
  const link = stateOf(run).deliveries.run(target, async () => {
    try {
      await work();
    } catch {
      run.log('follower_failed');
    }
  });
  run.deps.follow?.(link);
}

/** One reply or mention in, one handler outcome out. Never waits for a delivery; never throws after its first side effect. */
export async function replyLinear(input: LinearReplyInput, run: ReplyRun): Promise<IntegrationHandlerOutcome> {
  if (input.kind === 'mention') return handleMention(run, input.id, input.teamKey, input.text, input.context, null);
  return handleReply(run, input.text, input.record);
}

async function handleReply(run: ReplyRun, text: string, record: LinearSessionRecord | null): Promise<IntegrationHandlerOutcome> {
  const subject = run.command.subject;
  // D-3: the session must belong to this installation and issue before any text is read.
  if (record !== null) {
    if (record.installationId !== run.command.installationId) return run.failed('session_mismatch');
    if (subject !== null && subject.ref.toUpperCase() !== record.issueId) return run.failed('session_mismatch');
  } else if (subject === null) {
    await run.postBestEffort({ type: 'error', body: NO_ISSUE_ERROR });
    return run.failed('no_issue');
  }

  // A reply with no text (a bare activity) carries nothing to deliver.
  if (text.trim() === '') return run.done('empty_reply');

  let inRun = false;
  try {
    if (record !== null && record.state === 'started' && record.runId !== null) {
      const issueRun = await run.deps.sessions.runOf(record.issueId);
      inRun = issueRun !== null && issueRun.state === 'active' && issueRun.runId === record.runId;
    }
  } catch {
    return run.retry();
  }
  if (record !== null && inRun) return replyToAgent(run, record, text, true);
  if (record !== null && record.state === 'mention') return replyToAgent(run, record, text, false);
  if (record !== null && record.state === 'conversation') return followUp(run, record, text);
  // D-4: a reply in a session that has no live run of its own (a refused mention, a stopped or
  // failed run, an unknown session) is talking to Overdeck: it is handled as a mention.
  const ref = subject?.ref ?? record?.issueId ?? '';
  const parsed = parseIssueId(ref);
  if (parsed === null || parsed.format !== 'standard') {
    await run.postBestEffort({ type: 'error', body: UNPARSEABLE_ERROR });
    return run.failed('unparseable_identifier');
  }
  return handleMention(run, parsed.raw.toUpperCase(), parsed.prefix, text, null, record);
}

/**
 * D-5 to D-8: a reply in a session of the issue's active run (`inRun`, which may answer a question)
 * or in a `mention` session (always a message, whose result is a `response`).
 */
async function replyToAgent(run: ReplyRun, record: LinearSessionRecord, text: string, inRun: boolean): Promise<IntegrationHandlerOutcome> {
  const id = record.issueId;
  let target: string | null;
  let match: { readonly set: PendingQuestion; readonly collected: readonly string[] } | null;
  try {
    target = await run.deps.runningAgentOf(id);
    match = target === null || !inRun ? null : await matchQuestion(run, target);
  } catch {
    return run.retry();
  }
  if (target === null) {
    await run.postBestEffort({ type: 'response', body: noAgentResponse(id) });
    return run.done('no_agent');
  }
  if (match === null) {
    const agentId = target;
    const sent: LinearActivity = inRun ? { type: 'thought', body: replySentThought(id) } : { type: 'response', body: replySentThought(id) };
    schedule(run, agentId, async () => {
      const result = await steerAgent(run, agentId, replyMessage(id, text));
      await postSteerResult(run, id, result, sent);
    });
    return run.done('steer_queued');
  }
  return answerQuestion(run, id, target, match.set, [...match.collected, answerFor(match.set, match.collected.length, text)], text);
}

/** D-6: the first pending set the mirror showed in this session and this process has not answered yet. */
async function matchQuestion(
  run: ReplyRun,
  agentId: string,
): Promise<{ readonly set: PendingQuestion; readonly collected: readonly string[] } | null> {
  const sets = await run.deps.pendingQuestions(agentId);
  const state = stateOf(run);
  state.forgetClosed(run.sessionId, new Set(sets.map((set) => set.toolId)));
  const keys = new Set(await run.deps.mirroredKeys(run.sessionId));
  for (const set of sets) {
    if (set.questions.length === 0 || !keys.has(`q:${set.toolId}:0`) || state.wasAnswered(set.toolId)) continue;
    return { set, collected: state.collectedFor(run.sessionId, set.toolId) };
  }
  return null;
}

/** D-7: an option label when the reply names one (case ignored), else the reply as free text. */
function answerFor(set: PendingQuestion, index: number, text: string): string {
  const answer = text.trim().slice(0, ANSWER_MAX_CHARS);
  const options = set.questions[index]?.options ?? [];
  const exact = options.find((option) => option.label === answer);
  if (exact) return exact.label;
  const folded = answer.toLowerCase();
  return options.find((option) => option.label.toLowerCase() === folded)?.label ?? answer;
}

async function answerQuestion(
  run: ReplyRun,
  id: string,
  agentId: string,
  set: PendingQuestion,
  answers: string[],
  original: string,
): Promise<IntegrationHandlerOutcome> {
  const state = stateOf(run);
  const total = set.questions.length;
  if (answers.length < total) {
    state.setCollected(run.sessionId, set.toolId, answers);
    await run.postBestEffort({ type: 'thought', body: partialAnswerThought(answers.length, total) });
    return run.done('answer_partial');
  }
  state.markAnswered(run.sessionId, set.toolId);
  schedule(run, agentId, async () => {
    let result: AnswerPathResult;
    try {
      result = await run.deps.answerQuestion(agentId, { answers, toolUseId: set.toolId });
    } catch {
      run.log('answer_failed');
      await run.postBestEffort({ type: 'error', body: deliveryFailedError(id) });
      return;
    }
    // D-9: only a 2xx answer whose delivery did not fail is "sent". The shared-project claim door (PAN-6520)
    // answers an explicit 200; the plain path leaves the status out.
    const ok = result.status === undefined || (result.status >= 200 && result.status < 300);
    if (ok && result.body['deliveryOk'] !== false) {
      run.log('answer_sent');
      await run.postBestEffort({ type: 'thought', body: answerSentThought(id) });
      return;
    }
    // PAN-6520: on a project shared with a team, a task another person owns (or a question someone is answering
    // right now) refuses the answer; the reply is not sent to the agent, and Linear gets the server's sentence.
    const code = result.body['code'];
    if (result.status === 409 && (code === 'owned-by-other' || code === 'decision-busy')) {
      run.log('answer_owned');
      const error = result.body['error'];
      await run.postBestEffort({ type: 'error', body: typeof error === 'string' && error !== '' ? error : deliveryFailedError(id) });
      return;
    }
    // The question closed meanwhile (stale input): the reply still reaches the agent, as a message.
    if (result.status === 404 || result.status === 409) {
      run.log('answer_stale');
      const steered = await steerAgent(run, agentId, replyMessage(id, original));
      await postSteerResult(run, id, steered, { type: 'thought', body: staleAnswerThought(id) });
      return;
    }
    run.log('answer_failed');
    await run.postBestEffort({ type: 'error', body: deliveryFailedError(id) });
  });
  return run.done('answer_queued');
}

/** D-8: the steering text for a reply: a fixed header, then the reply inside the untrusted-text envelope. */
function replyMessage(id: string, text: string): string {
  const envelope = buildTrackerTextEnvelope({ source: 'linear', kind: 'reply', text: text.trim().slice(0, REPLY_MAX_CHARS) });
  return `A person replied in the Linear session of ${id}. Their reply:\n\n${envelope}`;
}

type SteerResult = 'sent' | 'saved' | 'failed';

/**
 * D-8, D-9: one message to the agent, keyed `linear:<event id>` so a redelivered command cannot land
 * twice. A transport that cannot enforce the key gets one unkeyed retry. Runs inside a follower.
 */
async function steerAgent(run: ReplyRun, agentId: string, message: string): Promise<SteerResult> {
  const dedupKey = `linear:${run.command.event.id}`;
  let outcome: MessageDeliveryOutcome;
  try {
    try {
      outcome = await run.deps.messageAgent(agentId, message, LINEAR_REPLY_CALLER, { dedupKey });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(KEY_REFUSAL)) throw error;
      run.log('steer_unkeyed_retry');
      outcome = await run.deps.messageAgent(agentId, message, LINEAR_REPLY_CALLER, {});
    }
  } catch {
    return 'failed';
  }
  if (outcome.landedInSubagent) return 'failed';
  if (outcome.delivered) return 'sent';
  return outcome.queuedToMail ? 'saved' : 'failed';
}

/** D-9: posts a steering message's result; `sent` is the activity for a delivered message. */
async function postSteerResult(run: ReplyRun, id: string, result: SteerResult, sent: LinearActivity): Promise<void> {
  run.log(`steer_${result}`);
  if (result === 'sent') await run.postBestEffort(sent);
  else if (result === 'saved') await run.postBestEffort({ type: 'response', body: savedForDashboardThought(id) });
  else await run.postBestEffort({ type: 'error', body: deliveryFailedError(id) });
}

/** D-8: the steering text for a mention: a fixed header, then the comment inside the untrusted-text envelope. */
function mentionMessage(id: string, text: string): string {
  const envelope = buildTrackerTextEnvelope({ source: 'linear', kind: 'comment', text: text.trim().slice(0, REPLY_MAX_CHARS) });
  return `A person mentioned Overdeck on ${id} in Linear. Their comment:\n\n${envelope}`;
}

/** D-11: the first message of a mention conversation. */
export function mentionConversationPrompt(id: string, url: string | null, text: string, context: string | null): string {
  const comment = buildTrackerTextEnvelope({ source: 'linear', kind: 'comment', text: text.slice(0, MENTION_COMMENT_MAX_CHARS) });
  const issueContext = context
    ? `\n${buildTrackerTextEnvelope({ source: 'linear', kind: 'issue-context', text: context.slice(0, MENTION_CONTEXT_MAX_CHARS) })}`
    : '';
  return [
    `A person on the Linear issue ${id} mentioned Overdeck. Answer their comment in this conversation. The last message of your turn is posted back to the Linear issue as Overdeck's reply, so write it for them, in plain text or Markdown, in no more than about 400 words.`,
    '',
    `This is a conversation, not a work request. Do not run pan start, pan plan or any command that starts or changes the issue's pipeline, do not edit files, and do not open pull requests. If they ask for implementation work, tell them they can delegate ${id} to Overdeck in Linear to run it.`,
    '',
    `Issue: ${id}${url ? ` (${url})` : ''}`,
    '',
    `${comment}${issueContext}`,
  ].join('\n');
}

/** A session record for a run-less state; it keeps what the stored record already knew. */
function runlessRecord(
  run: ReplyRun,
  existing: LinearSessionRecord | null,
  fields: { readonly issueId: string; readonly teamKey: string; readonly projectKey: string | null; readonly state: 'mention' | 'conversation' },
  now: number,
): LinearSessionRecord {
  return {
    sessionId: run.sessionId,
    installationId: run.command.installationId,
    issueId: fields.issueId,
    teamKey: fields.teamKey,
    projectKey: fields.projectKey,
    runId: null,
    state: fields.state,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    startedAt: null,
  };
}

/**
 * D-10: a mention (or a reply in a session without a live run). It reaches the issue's running agent
 * as a message, or else opens a project conversation that answers it. It never starts, resumes or
 * stops the issue's pipeline.
 */
async function handleMention(
  run: ReplyRun,
  id: string,
  teamKey: string,
  text: string,
  context: string | null,
  known: LinearSessionRecord | null,
): Promise<IntegrationHandlerOutcome> {
  if (text.trim() === '') {
    await run.record({ issueId: id, teamKey, projectKey: null, state: 'refused' });
    await run.postBestEffort({ type: 'response', body: EMPTY_MENTION_RESPONSE });
    return run.failed('empty_mention');
  }
  let target: string | null;
  let existing: LinearSessionRecord | null;
  try {
    target = await run.deps.runningAgentOf(id);
    existing = known ?? (await run.deps.sessions.get(run.sessionId));
  } catch {
    return run.retry();
  }
  const project = run.deps.resolveProject(id);

  if (target !== null) {
    const agentId = target;
    // An idempotent upsert: a throw here is a retry, and nothing was scheduled yet.
    await run.deps.sessions.upsert(
      runlessRecord(run, existing, { issueId: id, teamKey, projectKey: project?.projectKey ?? null, state: 'mention' }, run.deps.now()),
    );
    schedule(run, agentId, async () => {
      const result = await steerAgent(run, agentId, mentionMessage(id, text));
      await postSteerResult(run, id, result, { type: 'response', body: mentionSentResponse(id) });
    });
    return run.done('mention_queued');
  }

  if (project === null) {
    await run.record({ issueId: id, teamKey, projectKey: null, state: 'refused' });
    await run.postBestEffort({ type: 'response', body: mentionUnmappedResponse(teamKey, id) });
    return run.failed('mention_unmapped');
  }
  const tracker = run.deps.trackerOf(id);
  if (tracker !== 'linear') {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: trackerMismatchError(teamKey, project.projectName, tracker, id) });
    return run.failed('tracker_mismatch');
  }

  const sentAt = run.deps.now();
  let name: string | null = null;
  try {
    const answer = await run.deps.createConversation({
      message: mentionConversationPrompt(id, run.command.subject?.url ?? null, text.trim(), context),
      projectKey: project.projectKey,
      issueId: id,
    });
    const body = answer.body as { readonly name?: unknown } | null;
    if (answer.status === 201 && typeof body?.name === 'string' && body.name !== '') name = body.name;
  } catch {
    name = null;
  }
  // From here a conversation may exist: never retry (D-8).
  try {
    if (name === null) {
      await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'failed' });
      await run.postBestEffort({ type: 'error', body: conversationFailedError(id) });
      return run.failed('conversation_failed');
    }
    await run.deps.sessions.upsert({
      ...runlessRecord(run, existing, { issueId: id, teamKey, projectKey: project.projectKey, state: 'conversation' }, sentAt),
      conversationName: name,
      pendingTurn: { sentAt, baselineMessageId: null, attempts: 0 },
    });
  } catch {
    return run.failed('record_failed');
  }
  await run.postBestEffort({ type: 'thought', body: lookingThought(id, project.projectName) });
  return run.done('conversation');
}

/** D-11: a reply in a `conversation` session continues that conversation, on the conversation's chain. */
function followUp(run: ReplyRun, record: LinearSessionRecord, text: string): IntegrationHandlerOutcome {
  const id = record.issueId;
  const name = record.conversationName;
  if (name === undefined) return run.failed('no_conversation');
  schedule(run, `conv:${name}`, async () => {
    let baselineMessageId: string | null = null;
    try {
      baselineMessageId = await run.deps.conversationLastMessageId(name);
    } catch {
      baselineMessageId = null;
    }
    const sentAt = run.deps.now();
    let answer: DoorAnswer;
    try {
      answer = await run.deps.messageConversation(name, replyMessage(id, text));
    } catch {
      run.log('followup_failed');
      await run.postBestEffort({ type: 'error', body: deliveryFailedError(id) });
      return;
    }
    if (answer.status >= 200 && answer.status < 300) {
      run.log('followup_sent');
      await run.deps.sessions.setPendingTurn(run.sessionId, { sentAt, baselineMessageId, attempts: 0 }, run.deps.now());
      await run.postBestEffort({ type: 'thought', body: followUpThought(id) });
      return;
    }
    if (answer.status === 404) {
      run.log('followup_ended');
      await run.postBestEffort({ type: 'response', body: CONVERSATION_ENDED_RESPONSE });
      await run.deps.sessions.setPendingTurn(run.sessionId, null, run.deps.now());
      return;
    }
    run.log('followup_failed');
    await run.postBestEffort({ type: 'error', body: deliveryFailedError(id) });
  });
  return run.done('followup_queued');
}

/**
 * D-18: a comment that mentions Overdeck on an issue delegated to it, while its agent already runs,
 * reaches that agent as one keyed message; the follower posts "Sent your reply" as a thought.
 */
export function scheduleDelegatedMention(run: ReplyRun, id: string, agentId: string, text: string): void {
  schedule(run, agentId, async () => {
    const result = await steerAgent(run, agentId, mentionMessage(id, text));
    await postSteerResult(run, id, result, { type: 'thought', body: replySentThought(id) });
  });
}
