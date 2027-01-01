/**
 * PAN-8361: where the answer to a question goes when its asker has ended.
 *
 * Wake the asker. When that is not possible or fails: a comment on the issue that the question names, and the running
 * Flywheel gets the answer too. When no issue can take a comment: the Flywheel alone. The answer is never dropped:
 * `send` says why no place took it, and `agent-questions.ts` opens the question again with that reason.
 *
 * Woken is only who can go on. An agent needs its state, its workspace, no gate that holds it, and an issue that is
 * known to be neither merged nor closed: after a merge the pipeline stops the agent and removes its workspace. The
 * Flywheel is never woken, because an answer must not start the loop again.
 *
 * The list of questions is read every 5 s, so a route is worked out from memory and local files, without a network call.
 */
import { stat } from 'node:fs/promises';

import { type AgentQuestionRoute, type DerivedIssueState, questionIssueIds } from '@overdeck/contracts';

import { deliverAgentMessage, messageAgent } from '../../../lib/agents.js';
import { type AgentState, getAgentResumeGateBlockReason } from '../../../lib/agents/agent-state.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { isAlive } from '../../../lib/agents/liveness.js';
import { FLYWHEEL_CONVERSATION_SESSION, isFlywheelConversationName } from '../../../lib/flywheel/constants.js';
import type { AgentQuestionRecord } from '../../../lib/overdeck/agent-question-records.js';
import { getConversationByName, isManagedBotConversationName } from '../../../lib/overdeck/conversations.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { senderFromEnv } from '../../../lib/terminal-backends/prompt-guard.js';
import { commentOnIssue, type IssueCommentResult, issueCommentRefusal } from '../../../lib/tracker/issue-comment.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

type Asked = Pick<AgentQuestionRecord, 'id' | 'askerKind' | 'askerId' | 'issueId' | 'title' | 'choices' | 'createdAtMs'>;
/** Null when it worked, else why not. */
type Failure = string | null;

export interface EndedAnswer {
  question: Asked;
  /** What the operator knows the asker as. */
  label: string;
  answer: string;
  /** The answer as the asker reads it. */
  message: string;
  answeredAtMs: number;
  /** The person saw that the answer becomes a comment on the route's issue. */
  mayComment: boolean;
  credential: DashboardCredential;
}

export interface AnswerRouteDeps {
  agentState(id: string): AgentState | null;
  folderExists(path: string): Promise<boolean>;
  /** The derived state the server holds in memory, or null. */
  issueState(issueId: string): Promise<Pick<DerivedIssueState, 'state' | 'trackerUnknown' | 'prUnknown'> | null>;
  conversation(name: string): { archivedAt: string | null } | null;
  /** A project of this dashboard has the issue. */
  hasProject(issueId: string): boolean;
  commentRefusal(issueId: string): string | null;
  flywheelRuns(): Promise<boolean>;
  wakeAgent(id: string, message: string, dedupKey: string): Promise<Failure>;
  wakeConversation(name: string, message: string, credential: DashboardCredential): Promise<Failure>;
  comment(issueId: string, markdown: string): Promise<IssueCommentResult>;
  tellFlywheel(message: string): Promise<Failure>;
}

export interface AnswerRoutes {
  /** For one reading of the list: it asks at most once whether the Flywheel runs. */
  forList(): (question: Asked) => Promise<AgentQuestionRoute>;
  /** Null when a place took the answer, else why none did, as a whole sentence for the card. */
  send(answer: EndedAnswer, route: AgentQuestionRoute): Promise<Failure>;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Public on a public repository, so it never has the question's background, which was written for the operator only. */
export function answerComment({ question, label, answer }: Pick<EndedAnswer, 'question' | 'label' | 'answer'>): string {
  const effect = question.choices.find((choice) => choice.label === answer)?.effect;
  return [
    '**The operator answered a question about this issue**',
    '',
    `**Question:** ${question.title}`,
    `**Answer:** ${answer}${effect ? ` (${effect})` : ''}`,
    '',
    `Asked by ${label} on ${new Date(question.createdAtMs).toISOString().slice(0, 10)}. It had ended when the answer came, so the answer is here.`,
  ].join('\n');
}

export function makeAnswerRoutes(deps: AnswerRouteDeps): AnswerRoutes {
  async function agentWakes(id: string): Promise<boolean> {
    const state = deps.agentState(id);
    if (state === null || !state.issueId || !state.workspace || getAgentResumeGateBlockReason(state) !== undefined) return false;
    const issue = await deps.issueState(state.issueId);
    // A state without an answer of the tracker or the pull requests cannot rule out closed or merged.
    if (issue === null || issue.trackerUnknown || issue.prUnknown || issue.state === 'merged' || issue.state === 'closed') return false;
    return deps.folderExists(state.workspace);
  }

  function conversationWakes(name: string): boolean {
    const conversation = deps.conversation(name);
    return conversation !== null && !conversation.archivedAt && !isFlywheelConversationName(name);
  }

  /** The issue the card files the question under, when Overdeck may comment there. */
  function commentIssue(question: Asked): string | null {
    const issueId = questionIssueIds(question).find((id) => deps.hasProject(id));
    return issueId !== undefined && deps.commentRefusal(issueId) === null ? issueId : null;
  }

  function forList() {
    let flywheel: Promise<boolean> | null = null;
    /** A fact that cannot be read closes only its own way. */
    const orElse = async <T>(read: () => T | Promise<T>, fallback: T): Promise<T> => {
      try {
        return await read();
      } catch (error) {
        console.warn(`[agent-questions] a way for an answer could not be checked: ${reasonOf(error)}`);
        return fallback;
      }
    };
    return async (question: Asked): Promise<AgentQuestionRoute> => {
      // The words of a managed bot's conversation can belong to the chat of another person.
      if (question.askerKind === 'conversation' && isManagedBotConversationName(question.askerId)) return { wakes: false, issueId: null, flywheel: false };
      flywheel ??= orElse(deps.flywheelRuns, false);
      const [wakes, issueId, runs] = await Promise.all([
        orElse(() => (question.askerKind === 'agent' ? agentWakes(question.askerId) : conversationWakes(question.askerId)), false),
        orElse(() => commentIssue(question), null),
        flywheel,
      ]);
      return { wakes, issueId, flywheel: runs };
    };
  }

  async function send(answer: EndedAnswer, route: AgentQuestionRoute): Promise<Failure> {
    const { question, label, message } = answer;
    const failures: string[] = [];
    const attempt = (work: Promise<Failure>): Promise<Failure> => work.catch(reasonOf);

    if (route.wakes) {
      const failure = await attempt(question.askerKind === 'agent'
        // With the time: a second, different answer is no repeat of the first.
        ? deps.wakeAgent(question.askerId, message, `agent-question:${question.id}:${answer.answeredAtMs}`)
        : deps.wakeConversation(question.askerId, message, answer.credential));
      if (failure === null) return null;
      failures.push(`${label} could not be woken (${failure})`);
    }

    const tellFlywheel = (place: string): Promise<Failure> => attempt(deps.tellFlywheel(`${message}\n\nAsked by ${label}, which has ended.${place}`));
    if (route.issueId !== null) {
      const { issueId } = route;
      if (!answer.mayComment) return `Not sent: ${failures.join('; ')}. Your answer would become a comment on ${issueId}, which others can read. Answer again to send it there.`;
      const comment = await deps.comment(issueId, answerComment(answer));
      if (comment.ok) {
        const untold = route.flywheel ? await tellFlywheel(` The answer is a comment on ${issueId}.`) : null;
        if (untold !== null) console.warn(`[agent-questions] ${question.id}: the comment is on ${issueId}, but the Flywheel did not take the answer: ${untold}`);
        return null;
      }
      if (comment.uncertain) return `The tracker gave no clear answer (${comment.error}), so the comment may be there; look at ${issueId} first.`;
      failures.push(`no comment on ${issueId} (${comment.error})`);
      // Another try can work, so the Flywheel gets nothing yet: the operator will answer again.
      if (!comment.refused) return `Not sent: ${failures.join('; ')}.`;
    }

    if (route.flywheel) {
      const failure = await tellFlywheel('');
      if (failure === null) return null;
      failures.push(`the Flywheel did not take it (${failure})`);
    }
    return `Not sent: ${failures.join('; ')}.`;
  }

  return { forList, send };
}

// ─── The live wiring ─────────────────────────────────────────────────────────

async function wakeAgent(id: string, message: string, dedupKey: string): Promise<Failure> {
  const outcome = await messageAgent(id, message, 'agent-question-answer', { sender: senderFromEnv({}), dedupKey });
  // Mail alone does not count: nobody may ever read it.
  return outcome.delivered ? null : outcome.reason ?? 'it did not take the message';
}

async function wakeConversation(name: string, message: string, credential: DashboardCredential): Promise<Failure> {
  // Loaded late: they bring a large part of the server.
  const [{ handleConversationResume }, { resolveSessionFile }, { decodeDoorResponse }, { sendConversationMessageAs }] = await Promise.all([
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
    import('./conversation-message-door.js'),
  ]);
  const failureOf = ({ status, body }: { status: number; body: unknown }): Failure => {
    const { error } = (body ?? {}) as { error?: unknown };
    return status < 300 ? null : typeof error === 'string' ? error : `HTTP ${status}`;
  };
  const resumed = decodeDoorResponse(await handleConversationResume(name, {}, { resolveSessionFile, resumeCause: 'operator' }));
  const refused = failureOf(resumed);
  if (refused !== null) return refused;
  // After a /clear the answer goes to the conversation that took over, whose name comes back.
  const { name: resumedName, sessionAlive } = resumed.body as { name?: unknown; sessionAlive?: unknown };
  if (sessionAlive === false) return 'it still waits for its start';
  return failureOf(decodeDoorResponse(await sendConversationMessageAs(credential, typeof resumedName === 'string' ? resumedName : name, { message })));
}

async function flywheelRuns(): Promise<boolean> {
  const row = getConversationByName(FLYWHEEL_CONVERSATION_SESSION);
  return row !== null && (await isAlive(row.tmuxSession, { readHarness: () => row.harness ?? 'claude-code' })).alive;
}

export const answerRoutes: AnswerRoutes = makeAnswerRoutes({
  agentState: getAgentState,
  folderExists: (path) => stat(path).then((entry) => entry.isDirectory(), () => false),
  issueState: async (issueId) => (await import('./issue-service-singleton.js')).getSharedIssueService().getDerivedState(issueId),
  conversation: getConversationByName,
  hasProject: (issueId) => resolveProjectFromIssueSync(issueId) !== null,
  commentRefusal: issueCommentRefusal,
  flywheelRuns,
  wakeAgent,
  wakeConversation,
  comment: commentOnIssue,
  tellFlywheel: async (message) => {
    const result = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, 'agent-question-answer', undefined, { sender: senderFromEnv({}) });
    return result.ok ? null : result.failure ?? 'it did not take the message';
  },
});
