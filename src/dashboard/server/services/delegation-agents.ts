/**
 * What every issue-delegation provider does with an Overdeck agent (PAN-6507 D-19): find the issue's
 * agent, launch `pan` commands for the issue, message the agent once, and answer its questions as
 * the host operator. Moved out of the Linear modules (PAN-6147, PAN-6149) so the GitHub handler runs
 * the same code; nothing here knows a provider.
 *
 * The messaging, enrichment and answer doors load on first use: a static import would tie the
 * delegation handlers (and `anywhere-boot.ts`, which imports them) to the dashboard's route modules
 * in an import cycle.
 */
import { stripVTControlCharacters } from 'node:util';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import type { PendingQuestion } from '../../../lib/agent-enrichment.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { isAlive } from '../../../lib/agents/liveness.js';
import type { MessageDeliveryOutcome } from '../../../lib/agents/messaging.js';
import { isOperatorDecisionToolId } from '../../../lib/cloister/operator-decision.js';
import { launchPanCommandDetached } from '../../../lib/composer-commands/detached.js';
import { deriveWorkStart, readWorkStartFacts } from '../../../lib/overdeck/work-start-state.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { getWorkAgentLifecycleState } from '../../../lib/work-agent-lifecycle.js';
import { isDeftToolId } from './factory-queue.js';

/** An answer to a question is cut to this many characters (PAN-6149 D-7). */
export const ANSWER_MAX_CHARS = 2000;
/** The delivery error of a transport that cannot enforce a key; `deliverOnce` retries once unkeyed. */
const KEY_REFUSAL = 'cannot enforce a dedup key';

export interface LaunchedCommand {
  readonly completion: Promise<void>;
}

/** The answer path's result (`handlePostAgentAnswerQuestion`). */
export interface AnswerPathResult {
  readonly body: Record<string, unknown>;
  readonly status?: number;
}

/** A normal message to an agent (`messageAgent`, the function `pan tell` calls). */
export type MessageAgent = (
  agentId: string,
  message: string,
  caller: string,
  opts: { readonly dedupKey?: string },
) => Promise<MessageDeliveryOutcome>;

export type WorkAgentAction = 'start' | 'resume' | 'running' | 'blocked';

/** What a start request should do for the issue's work agent now. */
export async function workAgentAction(issueId: string): Promise<WorkAgentAction> {
  const state = await getWorkAgentLifecycleState(issueId);
  if (state.isRunning) return 'running';
  // A live planner (auto-planning after a delegation) counts as running: a second `pan start` would
  // close its pane and start planning over (PAN-6147 D-19, amended).
  if ((await isAlive(`planning-${issueId.toLowerCase()}`)).alive) return 'running';
  if (state.recommendedAction === 'resume') return 'resume';
  if (state.recommendedAction === 'none') return 'blocked';
  return 'start';
}

/**
 * A question set a tracker comment may answer (PAN-6507, PAN-6508 D-16): exactly one question, not a
 * `pan ask` operator decision and not a Deft question. Plan approvals, permissions and menus are
 * not question sets, so they stay in the dashboard with the other human holds.
 */
export function answerableFromTracker(set: PendingQuestion): boolean {
  return set.questions.length === 1 && !isOperatorDecisionToolId(set.toolId) && !isDeftToolId(set.toolId);
}

/** PAN-6149 D-5: the work agent when it runs, else the planner when its pane is alive, else null. */
export async function runningAgentOf(issueId: string): Promise<string | null> {
  const lower = issueId.toLowerCase();
  if ((await getWorkAgentLifecycleState(issueId)).isRunning) return `agent-${lower}`;
  if ((await isAlive(`planning-${lower}`)).alive) return `planning-${lower}`;
  return null;
}

/**
 * What a status comment says about a work agent that does not run (PAN-7729). `starting`: a start
 * launched here has not exited; the mirror sets it from its own intake, never `workStartNoticeOf`.
 */
export type WorkStartNotice = 'starting' | 'waiting' | 'held' | 'not-started';

/**
 * PAN-7729: the hand-off after planning, read from the workspace's pipeline journal. The mirrors
 * read it themselves because the cached derived state is not refreshed by a `handoff.*` entry.
 * Null when the journal holds no refusal or deferral, or the issue has no project.
 */
export function workStartNoticeOf(issueId: string, now: number = Date.now()): WorkStartNotice | null {
  let projectPath: string | undefined;
  try {
    projectPath = resolveProjectFromIssueSync(issueId)?.projectPath;
  } catch {
    return null;
  }
  if (!projectPath) return null;
  const facts = readWorkStartFacts(issueId, projectPath);
  const workStart = facts ? deriveWorkStart(facts, now) : undefined;
  if (!workStart) return null;
  if (workStart.status === 'not-started') return 'not-started';
  return workStart.held ? 'held' : 'waiting';
}

/**
 * The first line and first bullet of a status comment whose work agent does not run. `ask` is how a
 * person asks for a start in that tracker. The recorded error is left out: it can hold local paths.
 */
export function stalledStartText(notice: Exclude<WorkStartNotice, 'starting'>, ask: string): { readonly headline: string; readonly bullet: string } {
  if (notice === 'not-started') {
    return {
      headline: 'The agent did not start after planning.',
      bullet: `${ask} to try again. The Overdeck dashboard shows why it did not start.`,
    };
  }
  const why = notice === 'held' ? 'Automatic starts are paused in Overdeck.' : 'Overdeck tries again by itself.';
  return { headline: 'Planning is done, and the agent is waiting to start.', bullet: `${why} ${ask} to start it now.` };
}

/** The results of a request that went its normal way. A status comment says none of them (PAN-8484); its first line has the state. */
export const NORMAL_REQUEST_NOTES: ReadonlySet<string> = new Set(['starting', 'resuming', 'already_running', 'message_sent', 'answer_sent']);

/** The agent's open question sets (`getAgentPendingQuestions`). */
export async function pendingQuestionsOf(agentId: string): Promise<readonly PendingQuestion[]> {
  return (await import('../../../lib/agent-enrichment.js')).getAgentPendingQuestions(agentId);
}

/**
 * Answers a question set. PAN-6520: a reply from a tracker answers as the host operator, so on a
 * project shared with a team it passes the claim door (one answer per decision, owner check, audit)
 * like every other operator answer. With `exactToolUseId` a question that is gone is refused, and the
 * next one gets nothing (PAN-6602 D-6).
 */
export async function answerQuestionAsOperator(
  agentId: string,
  body: { readonly answers: string[]; readonly toolUseId: string },
  opts: { readonly exactToolUseId?: boolean } = {},
): Promise<AnswerPathResult> {
  const { answerQuestionForOperator } = await import('../routes/agents/permissions.js');
  return answerQuestionForOperator(agentId, { answers: body.answers, toolUseId: body.toolUseId }, undefined, opts);
}

/** The default `MessageAgent`. */
export const messageIssueAgent: MessageAgent = async (agentId, message, caller, opts) =>
  (await import('../../../lib/agents/messaging.js')).messageAgent(agentId, message, caller, opts.dedupKey === undefined ? {} : { dedupKey: opts.dedupKey });

/** PAN-7877: how long a launched start or resume waits for its agent, and how often it looks. */
export const STARTED_AGENT_WAIT_MS = 30_000;
const STARTED_AGENT_POLL_MS = 500;

export interface StartedAgentDeps {
  runningAgent(issueId: string): Promise<string | null>;
  recordStatus(agentId: string): string | undefined;
  ready(agentId: string, seconds: number): Promise<unknown>;
}

const startedAgentDeps: StartedAgentDeps = {
  runningAgent: (issueId) => runningAgentOf(issueId),
  recordStatus: (agentId) => getAgentState(agentId)?.status,
  ready: async (agentId, seconds) =>
    (await import('../../../lib/agents/runtime-command.js')).waitForPromptReady(agentId, getAgentState(agentId)?.harness, seconds),
};

/**
 * PAN-7877: waits until the agent of a start or resume that worked can take a message. `pan start`
 * returns when the planner's pane is open, before the harness runs in it, so a planner has to be
 * alive and ready. A work agent's own start and resume already waited for its prompt. Never rejects,
 * and ends at once when no agent of the issue is recorded as coming up.
 */
export async function waitForStartedAgent(issueId: string, deps: StartedAgentDeps = startedAgentDeps): Promise<void> {
  const lower = issueId.toLowerCase();
  const deadline = Date.now() + STARTED_AGENT_WAIT_MS;
  const comingUp = (agentId: string): boolean => {
    const status = deps.recordStatus(agentId);
    return status === 'starting' || status === 'running';
  };
  try {
    while (Date.now() < deadline) {
      // A planner is never handed out before it is ready: a delivery that finds it dead resumes it,
      // which would start a second planner over the first.
      const agentId = await deps.runningAgent(issueId).catch(() => null);
      if (agentId === `planning-${lower}`) {
        await deps.ready(agentId, Math.floor((deadline - Date.now()) / 1000));
        return;
      }
      if (agentId !== null || (!comingUp(`agent-${lower}`) && !comingUp(`planning-${lower}`))) return;
      await new Promise((resolve) => setTimeout(resolve, STARTED_AGENT_POLL_MS));
    }
  } catch {
    // The command worked. A check that fails must not turn that into a failed start.
  }
}

/**
 * PAN-7877: writes why a start or resume failed to the server log and the issue's Activity tab. The
 * reason can hold local paths, so it never goes to a chat or a tracker. Never throws.
 */
export function reportStartFailure(issueId: string, error: unknown): void {
  try {
    const id = issueId.toUpperCase();
    // Redact before cutting: a cut secret is not recognized. A command prints its error last.
    const reason = redactSensitiveText(stripVTControlCharacters(error instanceof Error ? error.message : String(error))).trim();
    const line = reason.replace(/\s+/g, ' ');
    console.error(`[issue-start] ${id} did not start: ${line.slice(-2000)}`);
    emitActivityEntry({
      source: 'start-agent',
      level: 'error',
      audience: 'timeline',
      issueId: id,
      message: `${id} did not start: ${line.slice(-300)}`,
      details: reason.slice(-2000),
    });
  } catch {
    // A report that fails must not replace the error of the start.
  }
}

/**
 * Spawns `pan <args>` for an issue, detached. Resolves once it is spawned; `completion` settles when it
 * exits, and after a start or resume that worked, when its agent can take a message (PAN-7877).
 */
export async function launchIssueCommand(
  args: readonly string[],
  input: { readonly issueId: string; readonly cwd: string },
): Promise<LaunchedCommand> {
  const starts = args[0] === 'start' || args[0] === 'resume';
  const failed = (error: unknown): never => {
    if (starts) reportStartFailure(input.issueId, error);
    throw error;
  };
  const launched = await launchPanCommandDetached({
    agentSessionName: `agent-${input.issueId.toLowerCase()}`,
    issueId: input.issueId,
    role: 'work',
    workspacePath: input.cwd,
    cwd: input.cwd,
    args: [...args],
  }).catch(failed);
  if (!starts) return launched;
  const completion = launched.completion.then(() => waitForStartedAgent(input.issueId), failed);
  // A caller may never await it, and Node ends the process on an unhandled rejection.
  void completion.catch(() => undefined);
  return { completion };
}

export interface InflightStart extends LaunchedCommand {
  /** Settles, never rejects, when the start or resume command exits. */
  readonly settled: Promise<void>;
  /** Set when a stop from the provider waits for this command; the stop then sends the one result. */
  stopping: boolean;
}

/**
 * The `pan start` / `pan resume` commands a delegation handler launched, per issue, until they exit.
 *
 * `pan kill` run while `pan start` is still setting up finds no agent, prints "nothing to do" and
 * exits 0, and the start then brings the agent up. So a stop waits for the issue's in-flight start
 * to exit before it launches `pan kill` (PAN-6147 WI-8 step 3 and D-3, amended). The map is in
 * memory only: after a dashboard restart a start that is still running is not known here, and a
 * stop runs the kill at once.
 */
export class InflightStarts {
  private readonly byIssue = new Map<string, InflightStart>();

  track(issueId: string, completion: Promise<void>): InflightStart {
    const entry: InflightStart = {
      completion,
      settled: completion.then(
        () => undefined,
        () => undefined,
      ),
      stopping: false,
    };
    this.byIssue.set(issueId, entry);
    void entry.settled.then(() => {
      if (this.byIssue.get(issueId) === entry) this.byIssue.delete(issueId);
    });
    return entry;
  }

  /** Capture the launch that a new message must wait for, even if it exits during the record write. */
  get(issueId: string): InflightStart | undefined {
    return this.byIssue.get(issueId);
  }

  /** Marks the issue's in-flight start as stopping and returns its settlement; null when none is running. */
  claimForStop(issueId: string): Promise<void> | null {
    const entry = this.byIssue.get(issueId);
    if (entry === undefined) return null;
    entry.stopping = true;
    return entry.settled;
  }
}

/**
 * One promise chain per delivery target (an agent id or a conversation name), so two quick replies
 * reach the target in order (PAN-6149 D-8). A link never rejects.
 */
export class DeliveryQueue {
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

/** PAN-6149 D-7: an option label when the reply names one (case ignored), else the reply as free text. */
export function answerFor(set: { readonly questions: readonly PendingQuestion['questions'][number][] }, index: number, text: string): string {
  const answer = text.trim().slice(0, ANSWER_MAX_CHARS);
  const options = set.questions[index]?.options ?? [];
  const exact = options.find((option) => option.label === answer);
  if (exact) return exact.label;
  const folded = answer.toLowerCase();
  return options.find((option) => option.label.toLowerCase() === folded)?.label ?? answer;
}

export type DeliverOnceResult = 'sent' | 'saved' | 'failed';

/**
 * One message to the agent, keyed so a redelivered event cannot land twice. A transport that cannot
 * enforce the key gets one unkeyed retry. Never throws.
 */
export async function deliverOnce(
  messageAgent: MessageAgent,
  agentId: string,
  message: string,
  opts: { readonly caller: string; readonly dedupKey: string; readonly onUnkeyedRetry?: () => void },
): Promise<DeliverOnceResult> {
  const { caller, dedupKey } = opts;
  let outcome: MessageDeliveryOutcome;
  try {
    try {
      outcome = await messageAgent(agentId, message, caller, { dedupKey });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(KEY_REFUSAL)) throw error;
      opts.onUnkeyedRetry?.();
      outcome = await messageAgent(agentId, message, caller, {});
    }
  } catch {
    return 'failed';
  }
  if (outcome.landedInSubagent) return 'failed';
  if (outcome.delivered) return 'sent';
  return outcome.queuedToMail ? 'saved' : 'failed';
}
