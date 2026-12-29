/**
 * deacon-lite: a reviewer that ended its turn without a verdict gets one
 * reminder (PAN-7335).
 *
 * On 2026-12-24 the reviewer of PAN-7177 wrote "nothing blocks f2d6cf0a", left a
 * `pan ci wait` running in the background and stopped. The CI run had been
 * cancelled, so it waited 50 minutes. `recoverSilentReviewers` leaves such a
 * reviewer alone, because it did write something after its dispatch.
 *
 * The reminder goes out when the pane's turn ended, nothing was written for
 * {@link REMINDER_IDLE_MS}, and the journal has no answer of this dispatch. It
 * is journaled before it is sent (`review.reminded`), so a dispatch gets one at
 * most, also across a restart. Left alone: a convoy parent whose lanes have not
 * all reported, an open `pan ask`, a paused issue, a pane that waits on a
 * person, a reviewer that never wrote anything, which is silent, not done, and
 * one whose connection to Claude broke, which the dashboard's connection-break
 * service continues (PAN-7651).
 */
import { existsSync } from 'node:fs';

import { getIssuePause } from '../agents/agent-state.js';
import type { AgentState } from '../agents/agent-state-read.js';
import { readAgentConnectionBreak } from '../agents/connection-break.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { deriveOpenOperatorDecision } from './operator-decision.js';
import { appendPipelineEntry, tryReadPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { reviewerReportPaths } from './silent-reviewer-detect.js';

export const REMINDER_IDLE_MS = 5 * 60_000;
/** Backend pane states that mean the harness's turn ended. */
const TURN_ENDED: ReadonlySet<string> = new Set(['idle', 'done']);
/** What answers a dispatch, or takes the review out of the reviewer's hands. */
const ANSWERS: ReadonlySet<string> = new Set([
  'review.verdict', 'review.verdict-held', 'review.verdict-deferred', 'review.verdict-refused',
  'review.aborted', 'review.halted', 'review.reminded', 'verification.failed',
]);

export interface ReviewerReminderDeps {
  /** Last transcript write in ms; null without a transcript. */
  transcriptActivityMs: (agentId: string) => Promise<number | null>;
  currentRunId: (issueId: string, workspace: string) => Promise<string | null>;
  isPaused: (issueId: string) => boolean;
  connectionBroke: (state: AgentState) => Promise<boolean>;
  send: (agentId: string, message: string) => Promise<{ ok: boolean; failure?: string }>;
}

const defaultDeps: ReviewerReminderDeps = {
  transcriptActivityMs: async (agentId) => {
    // Dynamic: a static import of the runtimes barrel from cloister closes a module cycle.
    const { getRuntimeForAgent } = await import('../runtimes/index.js');
    return getRuntimeForAgent(agentId)?.getHeartbeat(agentId)?.timestamp.getTime() ?? null;
  },
  currentRunId: async (issueId, workspace) => {
    const { deriveReviewRunHead8 } = await import('./review-run-head.js');
    const head8 = await deriveReviewRunHead8(issueId, workspace);
    return head8 === 'unknown' ? null : `agent-${issueId.toLowerCase()}-review-${head8}`;
  },
  isPaused: (issueId) => getIssuePause(issueId).status !== 'unpaused',
  connectionBroke: async (state) => await readAgentConnectionBreak(state) !== null,
  send: (agentId, message) => deliverAgentMessage(agentId, message, 'deacon-lite:remindReviewersWithoutVerdict'),
};

function lanesStillOwe(entries: readonly PipelineJournalEntry[], workspace: string, parentId: string, runId: string): boolean {
  const lanes = entries.findLast((entry) => (entry.type === 'review.dispatched' || entry.type === 'review.redispatched') && entry.data?.['runId'] === runId)?.data?.['reviewers'];
  return Array.isArray(lanes) && lanes.some((lane) => typeof lane === 'string' && lane.startsWith(`${parentId}-`)
    && !reviewerReportPaths({ workspace, runId, subRole: lane.slice(parentId.length + 1) }).some((path) => existsSync(path)));
}

function reminder(issueId: string, runId: string, idleMinutes: number): string {
  return `Your review of ${issueId} (run ${runId}) has no verdict, and your turn ended ${idleMinutes} minutes ago. `
    + 'Do not wait for CI or for the verification: the merge gate checks CI on the same commit, and Overdeck holds your verdict until verification has passed. '
    + `If your review is done, write the report and record the verdict now: pan admin specialists done review ${issueId} --status passed|blocked --notes "<one line>" --run-id "${runId}". `
    + 'If a check of your own still runs, finish it first. If you cannot decide, use pan ask.';
}

/** Never throws: a failure on one reviewer is logged and the next is inspected. */
export async function remindReviewersWithoutVerdict(
  now: number,
  tick: Pick<DeaconTickContext, 'getInventory' | 'getAgentStatesFiltered'>,
  overrides: Partial<ReviewerReminderDeps> = {},
): Promise<string[]> {
  const deps = { ...defaultDeps, ...overrides };
  const inventory = await tick.getInventory();
  if (inventory === null) return [];
  const paneStates = new Map(inventory.panes.map((pane) => [pane.agentId, pane.state as string | undefined]));
  const actions: string[] = [];
  for (const state of tick.getAgentStatesFiltered({ role: 'review' })) {
    try {
      const action = TURN_ENDED.has(paneStates.get(state.id) ?? '') ? await remindOne(state, now, deps) : null;
      if (action) actions.push(action);
    } catch (error) {
      console.error(`[deacon-lite] Reminder for reviewer ${state.id} failed:`, error);
    }
  }
  return actions;
}

async function remindOne(state: AgentState, now: number, deps: ReviewerReminderDeps): Promise<string | null> {
  const { id, workspace, reviewRunId: runId, reviewDispatchedAt } = state;
  // A lane answers its parent, not the journal.
  if (!workspace || !runId || !reviewDispatchedAt || state.reviewSubRole || !existsSync(workspace)) return null;
  const issueId = state.issueId.toUpperCase();
  const dispatchedAt = Date.parse(reviewDispatchedAt);
  const active = await deps.transcriptActivityMs(id);
  if (active === null || !(active >= dispatchedAt) || now - active < REMINDER_IDLE_MS) return null;

  const entries = tryReadPipelineJournal(workspace);
  if (!entries || entries.some((entry) => ANSWERS.has(entry.type) && Date.parse(entry.at) >= dispatchedAt && entry.data?.['via'] !== 'ci')) return null;
  if (deriveOpenOperatorDecision(entries)?.agentId === id || lanesStillOwe(entries, workspace, id, runId)) return null;
  if (deps.isPaused(issueId) || await deps.currentRunId(issueId, workspace) !== runId) return null;

  if (await deps.connectionBroke(state)) return null;

  const idleMinutes = Math.round((now - active) / 60_000);
  appendPipelineEntry(workspace, { type: 'review.reminded', issueId, source: 'deacon-lite', data: { runId, reviewer: id, idleMinutes } });
  const sent = await deps.send(id, reminder(issueId, runId, idleMinutes));
  if (!sent.ok) return `remindReviewersWithoutVerdict: could not remind ${id}: ${sent.failure ?? 'no reason given'}`;
  return `remindReviewersWithoutVerdict: reminded ${id} after ${idleMinutes} min without a verdict`;
}
