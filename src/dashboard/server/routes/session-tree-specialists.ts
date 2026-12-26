import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { getHarnessBehavior, presenceForPaneState, type AgentSnapshot, type SessionNode, type SessionNodePresence } from '@overdeck/contracts';

import {
  getAgentDir,
  getAgentState,
  type AgentState,
} from '../../../lib/agents.js';
import {
  detectAwaitingInputForAgent,
  detectAwaitingInputFromPane,
  type AwaitingInputDetection,
} from '../../../lib/agent-input-detection.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import type { BackendPane, DerivedIssueState } from '@overdeck/contracts';
import { normalizeAgentStatus } from '../services/agent-status.js';
import { countRunningBackgroundTasks } from '../services/conversation/background-task-count.js';
import { resolveJsonlPath } from './jsonl-resolver.js';
import { buildReviewerNodes, readSynthesisRounds } from './reviewer-tree.js';

export function awaitingInputFromProjection(
  agentId: string,
  agentSnapshotsById?: ReadonlyMap<string, AgentSnapshot>,
): AwaitingInputDetection | null | undefined {
  const agent = agentSnapshotsById?.get(agentId);
  if (!agent) return undefined;
  if (agent.hasPendingQuestion !== true) return null;
  return {
    reason: (agent.pendingQuestionReason as AwaitingInputDetection['reason'] | undefined) ?? 'other',
    prompt: agent.pendingQuestionPrompt || 'Agent is waiting for human input',
  };
}

/**
 * PAN-5685: a tree row's awaiting-input. The read-model projection wins; else
 * a screen the route already captured; else pane detection when tmux lists the
 * session or the row's backend pane is live (Herdr agents have no tmux session).
 */
export async function treeRowAwaitingInput(input: {
  agentId: string;
  isPlanning: boolean;
  agentSnapshotsById?: ReadonlyMap<string, AgentSnapshot>;
  tmuxSessionNames: ReadonlySet<string>;
  pane?: BackendPane;
  /** A screen the caller already captured from the pane (command-deck's transcript). */
  screen?: string;
  detect?: typeof detectAwaitingInputForAgent;
}): Promise<AwaitingInputDetection | null> {
  const projected = awaitingInputFromProjection(input.agentId, input.agentSnapshotsById);
  if (projected !== undefined) return projected;
  if (input.screen) return detectAwaitingInputFromPane(input.screen, { isPlanning: input.isPlanning });
  const live = input.tmuxSessionNames.has(input.agentId) || (input.pane !== undefined && input.pane.state !== 'exited');
  return live ? (input.detect ?? detectAwaitingInputForAgent)(input.agentId, { isPlanning: input.isPlanning }) : null;
}

/**
 * PAN-7454: how many background commands an idle live agent still has running,
 * from its transcript (PAN-7020). Undefined when the question does not apply
 * or the transcript cannot be read: the row then reads as plain idle.
 */
export async function idleBackgroundTaskCount(
  presence: SessionNodePresence,
  harness: string | null | undefined,
  jsonlPath: string | null | undefined,
): Promise<number | undefined> {
  if (presence !== 'idle' || !jsonlPath) return undefined;
  if (!getHarnessBehavior(harness as Parameters<typeof getHarnessBehavior>[0]).capabilities.supportsBackgroundTasks) return undefined;
  return countRunningBackgroundTasks(jsonlPath).catch(() => undefined);
}

/** A pane's harness, or the recorded one while the pane reports none. */
export function paneHarness(pane: BackendPane | undefined, recorded: string | null | undefined): string | undefined {
  return (pane?.harness && pane.harness !== 'unknown' ? pane.harness : recorded) ?? undefined;
}

interface BuildSpecialistSessionNodesOptions {
  issueId: string;
  fallbackProjectKey: string;
  workspacePath: string;
  projectPath: string;
  tmuxSessionNames: ReadonlySet<string>;
  agentSnapshotsById?: ReadonlyMap<string, AgentSnapshot>;
  /**
   * PAN-3917: the issue's derived state (FR-6). Replaces the review-status row
   * this builder used to read for existence and for the row's status.
   */
  derived: DerivedIssueState | null;
  /** Live panes in the issue's workspace (FR-5). Rows are panes. */
  panes?: readonly BackendPane[];
}
/**
 * Build the Review and Test rows of an issue tree.
 *
 * PAN-3917 FR-5: a row exists because a pane for that role exists in the
 * issue's workspace, or because the PR shows the issue reached that phase.
 * There is no review-status row and no status history to read.
 */
export async function buildSpecialistSessionNodes(
  options: BuildSpecialistSessionNodesOptions,
): Promise<SessionNode[]> {
  const {
    issueId,
    fallbackProjectKey,
    workspacePath,
    projectPath,
    tmuxSessionNames,
    agentSnapshotsById,
    derived,
    panes = [],
  } = options;
  const issueLower = issueId.toLowerCase();
  const sections: SessionNode[] = [];

  const paneFor = (role: BackendPane['role']): BackendPane | undefined =>
    panes.find((pane) => pane.role === role && pane.state !== 'exited');

  // The issue reached review once a PR exists; the PR's own review state says
  // how it went.
  const reachedReview = derived?.pr !== undefined;
  const reviewSessionName = `agent-${issueLower}-review`;
  const reviewPane = paneFor('review');
  const reviewIsLive = reviewPane !== undefined || tmuxSessionNames.has(reviewSessionName);

  if (reachedReview || reviewIsLive) {
    const projectKey = resolveProjectFromIssueSync(issueId)?.projectKey ?? fallbackProjectKey;
    const state = getAgentState(reviewSessionName);
    const status = normalizeAgentStatus(
      reviewIsLive
        ? 'running'
        : derived?.pr?.reviewState === 'approved'
          ? 'passed'
          : derived?.pr?.reviewState === 'changes-requested'
            ? 'blocked'
            : 'reviewing',
    );
    const startedAt = reviewPane?.stateSince
      ? new Date(reviewPane.stateSince).toISOString()
      : state?.startedAt ?? new Date(0).toISOString();
    const jsonlPath = await resolveJsonlPath(reviewSessionName, workspacePath);
    const awaitingInput = awaitingInputFromProjection(reviewSessionName, agentSnapshotsById);
    const snapshot = agentSnapshotsById?.get(reviewSessionName);
    // PAN-5011: Herdr 'done' is a finished turn, not an exit — read it through
    // presenceForPaneState rather than defaulting every non-idle pane to 'active'.
    const presence: SessionNodePresence = reviewIsLive
      ? (reviewPane ? presenceForPaneState(reviewPane.state) : 'active')
      : 'ended';

    sections.push({
      type: 'review',
      sessionId: reviewSessionName,
      model: (reviewPane?.model && reviewPane.model !== 'unknown' ? reviewPane.model : state?.model) || 'specialist',
      harness: paneHarness(reviewPane, state?.harness),
      startedAt,
      endedAt: reviewIsLive ? undefined : state?.stoppedAt,
      duration: 0,
      status,
      presence,
      runningBackgroundTaskCount: await idleBackgroundTaskCount(presence, paneHarness(reviewPane, state?.harness), jsonlPath),
      roundMetadata: await readSynthesisRounds(issueId, projectKey) as SessionNode['roundMetadata'],
      awaitingInput: awaitingInput !== undefined ? awaitingInput !== null : reviewPane?.state === 'blocked',
      awaitingInputPrompt: awaitingInput?.prompt,
      awaitingInputReason: awaitingInput?.reason,
      pendingInputKinds: snapshot?.pendingInputKinds ? [...snapshot.pendingInputKinds] : undefined,
      hasJsonl: !!jsonlPath,
      tmuxSession: reviewIsLive ? reviewSessionName : undefined,
    });

    const reviewerNodes = await buildReviewerNodes({
      issueId,
      projectKey,
      workspacePath,
      projectPath,
      tmuxSessionNames,
      startedAt,
      endedAt: reviewIsLive ? undefined : state?.stoppedAt,
      status,
      agentSnapshotsById,
    });
    sections.push(...(reviewerNodes as unknown as SessionNode[]));
  }

  const testSessionName = `agent-${issueLower}-test`;
  const testPane = paneFor('test');
  const testIsLive = testPane !== undefined || tmuxSessionNames.has(testSessionName);
  // Checks are the test phase's durable evidence once the pane is gone.
  const reachedTest = derived?.pr?.checks === 'green' || derived?.pr?.checks === 'red';

  if (reachedTest || testIsLive) {
    const state = getAgentState(testSessionName);
    const jsonlPath = await resolveJsonlPath(testSessionName, workspacePath);
    const awaitingInput = awaitingInputFromProjection(testSessionName, agentSnapshotsById);
    const snapshot = agentSnapshotsById?.get(testSessionName);
    const presence: SessionNodePresence = testIsLive ? (testPane ? presenceForPaneState(testPane.state) : 'active') : 'ended';
    sections.push({
      type: 'test',
      sessionId: testSessionName,
      model: (testPane?.model && testPane.model !== 'unknown' ? testPane.model : state?.model) || 'specialist',
      harness: paneHarness(testPane, state?.harness),
      startedAt: testPane?.stateSince
        ? new Date(testPane.stateSince).toISOString()
        : state?.startedAt ?? new Date(0).toISOString(),
      endedAt: testIsLive ? undefined : state?.stoppedAt,
      duration: 0,
      status: normalizeAgentStatus(
        testIsLive ? 'running' : derived?.pr?.checks === 'green' ? 'passed' : 'failed',
      ),
      presence,
      runningBackgroundTaskCount: await idleBackgroundTaskCount(presence, paneHarness(testPane, state?.harness), jsonlPath),
      awaitingInput: awaitingInput !== undefined ? awaitingInput !== null : testPane?.state === 'blocked',
      awaitingInputPrompt: awaitingInput?.prompt,
      awaitingInputReason: awaitingInput?.reason,
      pendingInputKinds: snapshot?.pendingInputKinds ? [...snapshot.pendingInputKinds] : undefined,
      hasJsonl: !!jsonlPath,
      tmuxSession: testIsLive ? testSessionName : undefined,
    });
  }

  return sections;
}
