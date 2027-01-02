/**
 * PAN-4383: the operator-decision channel.
 *
 * A work agent blocked on a question only the operator can answer runs
 * `pan ask`, which appends `operator.decision-requested` to the issue's
 * pipeline journal. Needs-you, derived attention, God View and the parked
 * resolver all derive the open decision from the journal on read. Nothing
 * stores "open".
 *
 * Clearing rule: `packages/contracts/src/operator-decision.ts`, which the
 * Activity feed reads too.
 *
 * Every read and write here follows the journal contract: a failure logs and
 * returns `null` or `false`, and never throws into the caller.
 *
 * This module must not import `../agent-enrichment.js` (import cycle). It
 * returns a structurally typed pending question instead.
 */
import { randomUUID } from 'node:crypto';

import { NO_OPERATOR_DECISION, nextOperatorDecision, type OperatorDecision } from '@overdeck/contracts';

import { getAgentState, listAgentStatesAsync } from '../agents/agent-state-read.js';
import {
  appendPipelineEntry,
  readPipelineJournal,
  type PipelineJournalEntry,
} from './pipeline-journal.js';
import { recordDeliveryFact } from './delivery-facts.js';

export const OPERATOR_DECISION_TOOL_ID_PREFIX = 'operator-decision:';

const ANSWER_MAX_CHARS = 2000;

export type { OperatorDecision };

/** `teammate-answer`: a team member, or a machine or app of somebody else, answered, and the owner approved it (PAN-7885, PAN-7886). */
export type OperatorDecisionAnswerVia = 'dashboard-answer' | 'teammate-answer' | 'dashboard-message' | 'pan-tell';

export function isOperatorDecisionToolId(toolId: string | undefined | null): boolean {
  return typeof toolId === 'string' && toolId.startsWith(OPERATOR_DECISION_TOOL_ID_PREFIX);
}

/** The open decision in `entries` (oldest first), or `null`. Pure. */
export function deriveOpenOperatorDecision(
  entries: readonly PipelineJournalEntry[],
): OperatorDecision | null {
  return entries.reduce(nextOperatorDecision, NO_OPERATOR_DECISION).open;
}

export function readOpenOperatorDecision(workspacePath: string): OperatorDecision | null {
  try {
    return deriveOpenOperatorDecision(readPipelineJournal(workspacePath));
  } catch (err) {
    console.warn(
      `[operator-decision] Could not read the open decision in ${workspacePath}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** The recorded answer of the decision `questionId`, or `null`. */
export function answeredOperatorDecision(workspacePath: string, questionId: string): string | null {
  try {
    const answered = readPipelineJournal(workspacePath).findLast(
      (entry) => entry.type === 'operator.decision-answered' && entry.data?.['questionId'] === questionId,
    );
    const answer = answered?.data?.['answer'];
    return typeof answer === 'string' && answer !== '' ? answer : null;
  } catch (err) {
    console.warn(
      `[operator-decision] Could not read the answer of ${questionId} in ${workspacePath}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * The open decisions, for `pan ask list`. With an agent: the one in its workspace,
 * if that agent asked it. Without: one per agent workspace, oldest first.
 */
export async function listOpenOperatorDecisions(agentId?: string): Promise<OperatorDecision[]> {
  try {
    if (agentId) {
      const normalizedId = agentId.toLowerCase();
      const workspace = getAgentState(normalizedId)?.workspace;
      const decision = workspace ? readOpenOperatorDecision(workspace) : null;
      return decision?.agentId.toLowerCase() === normalizedId ? [decision] : [];
    }
    const workspaces = new Set((await listAgentStatesAsync()).map((state) => state.workspace).filter(Boolean));
    return [...workspaces]
      .map((workspace) => readOpenOperatorDecision(workspace))
      .filter((decision): decision is OperatorDecision => decision !== null)
      .sort((a, b) => a.askedAt.localeCompare(b.askedAt));
  } catch (err) {
    console.warn(
      `[operator-decision] Could not list the open decisions: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export function requestOperatorDecision(
  workspacePath: string,
  input: { issueId: string; agentId: string; question: string; options: string[]; context?: string },
): OperatorDecision {
  const questionId = `od-${randomUUID().slice(0, 8)}`;
  const entry = appendPipelineEntry(workspacePath, {
    type: 'operator.decision-requested',
    issueId: input.issueId,
    source: 'pan-ask',
    data: {
      questionId,
      agentId: input.agentId,
      question: input.question,
      options: input.options,
      ...(input.context !== undefined ? { context: input.context } : {}),
    },
  });
  return {
    questionId,
    issueId: input.issueId,
    agentId: input.agentId,
    question: input.question,
    options: input.options,
    ...(input.context !== undefined ? { context: input.context } : {}),
    askedAt: entry.at,
  };
}

export function answerOperatorDecision(
  workspacePath: string,
  decision: OperatorDecision,
  answer: string,
  via: OperatorDecisionAnswerVia,
): void {
  appendPipelineEntry(workspacePath, {
    type: 'operator.decision-answered',
    issueId: decision.issueId,
    source: via,
    data: {
      questionId: decision.questionId,
      agentId: decision.agentId,
      answer: answer.slice(0, ANSWER_MAX_CHARS),
      via,
    },
  });
  // PAN-6519: measurement history for Work → Analytics, keyed by question id; never throws.
  recordDeliveryFact({ issueId: decision.issueId, kind: 'decision-answered', actor: null, at: Date.now(), questionId: decision.questionId });
}

export function withdrawOperatorDecision(workspacePath: string, decision: OperatorDecision): void {
  appendPipelineEntry(workspacePath, {
    type: 'operator.decision-withdrawn',
    issueId: decision.issueId,
    source: 'pan-ask',
    data: { questionId: decision.questionId, agentId: decision.agentId },
  });
}

/**
 * The decision in the shape the enrichment's pending AskUserQuestion uses, so
 * the existing Needs-you panel, dialog, TTS and notification render it.
 */
export function operatorDecisionAsPendingQuestion(d: OperatorDecision): {
  toolId: string;
  timestamp: string;
  questions: Array<{
    question: string;
    context?: string;
    header: string;
    multiSelect: boolean;
    options: Array<{ label: string; description: string }>;
  }>;
} {
  return {
    toolId: `${OPERATOR_DECISION_TOOL_ID_PREFIX}${d.questionId}`,
    timestamp: d.askedAt,
    questions: [{
      question: d.question,
      ...(d.context ? { context: d.context } : {}),
      header: 'Decision',
      multiSelect: false,
      options: d.options.map((label) => ({ label, description: '' })),
    }],
  };
}

/**
 * Decision 4: a delivered operator message to the asking agent answers its
 * open decision. Returns true only when it appended the answered entry.
 */
export function closeOpenDecisionOnOperatorMessage(
  agentId: string,
  message: string,
  via: OperatorDecisionAnswerVia,
): boolean {
  try {
    const normalizedId = agentId.toLowerCase();
    const workspace = getAgentState(normalizedId)?.workspace;
    if (!workspace) return false;
    const decision = readOpenOperatorDecision(workspace);
    if (!decision || decision.agentId.toLowerCase() !== normalizedId) return false;
    answerOperatorDecision(workspace, decision, message, via);
    return true;
  } catch (err) {
    console.warn(
      `[operator-decision] Could not close the open decision for ${agentId}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
