import { existsSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';

import { isOperatorPause } from '../agents/agent-state-read.js';
import { readFeedbackAgentStates } from '../agents/agent-state-source.js';
import { getReadableWorkspacePanPaths } from '../pan-dir/continue.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { listSessionNames } from '../tmux.js';
import { readSwarmSlotAssignments } from './deacon-swarm-record.js';
import { findCommitAuthorConversation } from './feedback-commit-author.js';
import { memoryAllowsStart, type StartMemoryAnswer } from './start-memory.js';
import { isAlive, isConfirmedDead } from '../agents/liveness.js';
import type { RuntimeName } from '../runtimes/types.js';

export type IssueFeedbackTarget =
  | { agentId: string }
  | { needsYou: true; reason: string }
  /** PAN-8472: an agent could be started, but not with this little memory. Ask again later. */
  | { waitsForMemory: true; reason: string };

export interface ResolveIssueFeedbackTargetOptions {
  itemId?: string;
  /**
   * Replaces the default resurrection attempt for non-live targets;
   * `async () => false` disables it (the verification stuck notice, #4019).
   * Also a test hook.
   */
  revivePipelinePausedAgent?: (agentId: string, issueId: string) => Promise<boolean>;
  /**
   * A pipeline pause the default resurrection must leave in place, checked
   * against the pause reason read at the moment of resurrection (not when the
   * caller started). The verification door passes its stuck pause, so an
   * escalation that lands while this delivery is resolving is still honored.
   */
  keepPause?: (pausedReason: string) => boolean;
  /** Test hook: whether there is memory enough to start an agent. */
  memoryAllowsStart?: () => Promise<StartMemoryAnswer>;
}

// PAN-3849 (W32): liveness is the single oracle, not a bare has-session. A
// remain-on-exit pane whose harness process exited still "exists" as a tmux
// session, and feedback pasted into that dead shell was previously reported
// as delivered (pipeline-reliability-review F12, last bullet).
async function isLiveSession(agentId: string): Promise<boolean> {
  // An indeterminate probe is not death: deliver to the session and let the
  // transport fail naturally rather than resurrecting a possibly-live agent.
  return !isConfirmedDead(await isAlive(agentId));
}

function isWorkFeedbackTarget(role: string): boolean {
  return role === 'work';
}

function slotAgentId(issueId: string, slotIndex: number, assignedAgentId?: string): string {
  return assignedAgentId ?? `agent-${issueId.toLowerCase()}-slot-${slotIndex}`;
}

async function findLiveUnregisteredSlot(issueId: string): Promise<{ agentId: string; slotIndex: number } | null> {
  const prefix = `agent-${issueId.toLowerCase()}-slot-`;
  const sessions = await Effect.runPromise(listSessionNames());
  for (const session of sessions) {
    if (!session.startsWith(prefix)) continue;
    const slotIndex = Number.parseInt(session.slice(prefix.length), 10);
    if (!Number.isInteger(slotIndex) || slotIndex < 1) continue;
    if (await isLiveSession(session)) return { agentId: session, slotIndex };
  }
  return null;
}

async function findLiveIssueConversation(issueId: string): Promise<string | null> {
  let candidates: Array<{ session: string; harness: RuntimeName }>;
  try {
    // Lazy: overdeck/conversations.js stays out of the cloister import graph
    // (the same reason messaging.ts imports it lazily).
    const { listIssueConversations } = await import('../overdeck/conversations.js');
    candidates = listIssueConversations(issueId).map(c => ({
      session: c.tmuxSession || `conv-${c.name}`,
      harness: c.harness ?? 'claude-code',
    }));
  } catch (err) {
    console.warn(`[feedback-target] Could not list conversations for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const probed = new Set<string>();
  for (const { session, harness } of candidates) {
    if (probed.has(session)) continue;
    probed.add(session);
    // A conversation has no agent state, so the probe takes its harness from
    // the conversation row (as messageAgent does, PAN-3879).
    if ((await isAlive(session, { readHarness: () => harness })).alive) return session;
  }
  return null;
}

export async function resolveIssueFeedbackTarget(
  issueId: string,
  opts: ResolveIssueFeedbackTargetOptions = {},
): Promise<IssueFeedbackTarget> {
  const normalizedIssue = issueId.toUpperCase();
  const issueLower = normalizedIssue.toLowerCase();
  const wholeIssueAgentId = `agent-${issueLower}`;

  if (await isLiveSession(wholeIssueAgentId)) {
    return { agentId: wholeIssueAgentId };
  }

  // PAN-3917: slot assignments live in the issue's own `.pan/continues` slot
  // ledger, read from the feature workspace.
  const resolved = resolveProjectFromIssueSync(normalizedIssue);
  const workspacePath = resolved
    ? join(resolved.projectPath, 'workspaces', `feature-${issueLower}`)
    : undefined;
  const assignments = workspacePath ? readSwarmSlotAssignments(workspacePath, normalizedIssue) : [];

  const requestedItemId = opts.itemId?.trim();
  if (requestedItemId) {
    const assigned = assignments.find(a => a.itemId === requestedItemId);
    if (assigned) {
      const agentId = slotAgentId(normalizedIssue, assigned.slotIndex, assigned.agentId);
      if (await isLiveSession(agentId)) return { agentId };
    }
  }

  for (const assignment of assignments) {
    const agentId = slotAgentId(normalizedIssue, assignment.slotIndex, assignment.agentId);
    if (await isLiveSession(agentId)) return { agentId };
  }

  // A live slot session that no ledger entry names is still a delivery target:
  // the pane is the fact. Nothing is written back to make the ledger agree.
  const fallback = await findLiveUnregisteredSlot(normalizedIssue);
  if (fallback) return { agentId: fallback.agentId };

  const registeredAgents = readFeedbackAgentStates();
  let hasWorkAgentState = false;
  if (registeredAgents) {
    for (const agent of registeredAgents) {
      if (agent.issueId.toUpperCase() !== normalizedIssue) continue;
      if (!isWorkFeedbackTarget(agent.role)) continue;
      hasWorkAgentState = true;
      if (await isLiveSession(agent.id)) return { agentId: agent.id };
    }
  }

  // PAN-5271: a handoff conversation that owns an adopted PR has no work-agent
  // state; its issue link is the conversation row. The tier applies only when
  // the issue has no work-agent state at all, so a stopped work agent is still
  // resurrected below rather than bypassed. Only a confirmed-live conversation
  // is a target, and it never joins the resurrection candidates.
  if (registeredAgents && !hasWorkAgentState) {
    const conversation = await findLiveIssueConversation(normalizedIssue)
      // PAN-7222: a PR can come from a conversation of another issue; its commits name it.
      ?? await findCommitAuthorConversation(normalizedIssue);
    if (conversation) return { agentId: conversation };
  }

  // PAN-2209 + PAN-2461 — resurrection-first delivery:
  // feedback with no live target is NOT an operator problem until resurrection has been
  // tried. The verification gate pausing the only delivery target (PAN-2461), a
  // governor/scheduler yield, a crash, or a plain stopped work agent after a BLOCKED
  // verdict (PAN-2209) must all self-heal by bringing the agent back and delivering.
  // Operator pauses are the one gate never overridden. Escalating to a human (or any
  // mailbox-style deferred delivery, PAN-2255) is strictly the last resort after
  // resurrection of every candidate has failed.
  // A pause the caller must keep stops the whole ladder, not just that
  // candidate: the issue is held for the operator, so no slot is revived either.
  let pauseKept = false;
  /** An agent that a pause holds: a plain start refuses it. */
  let heldAgent: string | undefined;
  /** The agent that only memory kept from starting. */
  let waiting: string | undefined;
  // Asked once for each call, and only when a start is the next step (PAN-8472).
  let memory: Promise<StartMemoryAnswer> | undefined;
  const askMemory = () => memory ??= (opts.memoryAllowsStart ?? memoryAllowsStart)();
  const revive = opts.revivePipelinePausedAgent
    ?? (async (agentId: string, reviveIssueId: string) => {
      const outcome = await resurrectAgentForFeedback(agentId, reviveIssueId, workspacePath, askMemory, opts.keepPause);
      if (outcome === WAITS_FOR_MEMORY) waiting = agentId;
      if (outcome === PAUSE_KEPT) pauseKept = true;
      if (outcome === PAUSE_KEPT || outcome === OPERATOR_PAUSED) heldAgent ??= agentId;
      return outcome === true;
    });
  const candidates: string[] = [wholeIssueAgentId];
  if (requestedItemId) {
    const assigned = assignments.find(a => a.itemId === requestedItemId);
    if (assigned) candidates.push(slotAgentId(normalizedIssue, assigned.slotIndex, assigned.agentId));
  }
  for (const assignment of assignments) {
    candidates.push(slotAgentId(normalizedIssue, assignment.slotIndex, assignment.agentId));
  }
  const attempted = new Set<string>();
  for (const candidate of candidates) {
    if (attempted.has(candidate)) continue;
    attempted.add(candidate);
    if (await revive(candidate, normalizedIssue)) return { agentId: candidate };
    if (pauseKept || waiting) break;
  }
  if (waiting) {
    return {
      waitsForMemory: true,
      reason: `Too little memory is free to start ${waiting} for ${normalizedIssue} (${(await askMemory()).detail})`,
    };
  }

  const suffix = requestedItemId ? ` for item ${requestedItemId}` : '';
  return {
    needsYou: true,
    reason: `No live feedback target for ${normalizedIssue}${suffix}: ${wholeIssueAgentId} is not running, no assigned swarm slot has a live tmux session, and resurrection of ${attempted.size} candidate agent(s) failed. ${heldAgent ? `${heldAgent} is paused: check why, then run pan unpause ${normalizedIssue}.` : 'Start the work agent again.'}`,
  };
}

/**
 * PAN-2209 + PAN-2461: bring a non-running agent back to life so feedback can be
 * delivered to it. Returns true when the agent is live again. Gate handling:
 *
 * - Pipeline pauses (`needs-you:*`, `[governor-slot]*`, scheduler yields) → unpause +
 *   resume. A gate the pipeline set must never deadlock the pipeline's own delivery
 *   (PAN-2461). This can briefly exceed the memory target, because undelivered
 *   work↔review feedback stops the issue.
 * - Troubled / failure-backoff → clear the gate loudly and attempt ONE resume. The
 *   failure-tracking machinery re-trips the gate if the agent crashes again, so this
 *   cannot loop unboundedly.
 * - Plain stopped/completed/crashed → resume, then canonical start if resume fails.
 * - Missing registry row + healthy workspace continue state → canonical start.
 * - OPERATOR pauses (pan pause, any non-pipeline pausedReason) are never overridden,
 *   nor is a pipeline pause the caller's `keepPause` names.
 * - Too little free memory → nothing is started and nothing is lifted (PAN-8472);
 *   the answer is `waitsForMemory`.
 */
async function startAgentForFeedback(
  agentId: string,
  issueId: string,
  workspacePath: string | undefined,
  askMemory: () => Promise<StartMemoryAnswer>,
): Promise<boolean | typeof WAITS_FOR_MEMORY> {
  if (agentId !== `agent-${issueId.toLowerCase()}`) return false;
  if (!workspacePath) {
    console.warn(`[feedback-target] Cannot start ${agentId} for ${issueId} feedback: no configured project workspace`);
    return false;
  }

  const continuePath = getReadableWorkspacePanPaths(workspacePath).continuePath;
  if (!existsSync(workspacePath) || !existsSync(continuePath)) {
    console.warn(
      `[feedback-target] Cannot start ${agentId} for ${issueId} feedback: ` +
      `workspace=${existsSync(workspacePath) ? 'present' : 'missing'}, continue=${existsSync(continuePath) ? 'present' : 'missing'}`,
    );
    return false;
  }
  if (!(await askMemory()).allows) return WAITS_FOR_MEMORY;

  console.warn(`[feedback-target] Starting ${agentId} for ${issueId} feedback through the canonical work-agent start path`);
  const { spawnWorkAgentThroughAgentsEndpoint } = await import('./work-agent-start.js');
  const result = await spawnWorkAgentThroughAgentsEndpoint(issueId, undefined, false, 'resume-agent');
  if (!result.spawned) {
    console.warn(
      `[feedback-target] Failed to start ${agentId} for ${issueId} feedback: ` +
      `${result.error ?? result.skippedReason ?? 'unknown start failure'}`,
    );
    return false;
  }

  const live = await isLiveSession(agentId);
  if (!live) {
    console.warn(`[feedback-target] Start path accepted ${agentId} for ${issueId} feedback, but no live tmux session appeared`);
  }
  return live;
}

/** Resurrection refused because the agent holds a pause the caller must keep. */
const PAUSE_KEPT = 'pause-kept' as const;
/** Resurrection refused because the operator paused the agent. */
const OPERATOR_PAUSED = 'operator-paused' as const;
/** Resurrection put off because too little memory is free to start an agent. */
const WAITS_FOR_MEMORY = 'waits-for-memory' as const;

type PausedFacts = { paused?: boolean; pausedBy?: 'operator'; pausedReason?: string; yieldedByScheduler?: boolean };

/**
 * How the ladder treats an agent's current pause: nothing to lift, liftable, or
 * held. An operator pause (`isOperatorPause`, the same test `getIssuePause`
 * uses) is held whatever reason a later machine pause wrote over it. A pause
 * with no pipeline marker and no operator stamp (a memory shed, a migration, a
 * pause from before PAN-3911) is held too.
 */
function classifyPause(
  state: PausedFacts,
  keepPause: ((pausedReason: string) => boolean) | undefined,
): 'none' | 'pipeline' | 'operator' | 'kept' {
  if (state.paused !== true) return 'none';
  if (isOperatorPause(state)) return 'operator';
  const reason = state.pausedReason ?? '';
  const pipelinePause = reason.startsWith('needs-you:')
    || reason.startsWith('[governor-slot]')
    || state.yieldedByScheduler === true;
  if (!pipelinePause) return 'operator';
  return keepPause?.(reason) ? 'kept' : 'pipeline';
}

async function resurrectAgentForFeedback(
  agentId: string,
  issueId: string,
  workspacePath: string | undefined,
  askMemory: () => Promise<StartMemoryAnswer>,
  keepPause?: (pausedReason: string) => boolean,
): Promise<boolean | typeof PAUSE_KEPT | typeof OPERATOR_PAUSED | typeof WAITS_FOR_MEMORY> {
  try {
    const { getAgentState, clearAgentPausedSync, clearAgentTroubled } = await import('../agents/agent-state.js');
    const state = getAgentState(agentId);
    if (!state) {
      console.warn(`[feedback-target] Cannot resume ${agentId} for ${issueId} feedback: agent registry row is missing; trying the start path`);
      return startAgentForFeedback(agentId, issueId, workspacePath, askMemory);
    }

    const pause = classifyPause(state, keepPause);
    const reason = state.pausedReason ?? '';
    if (pause === 'operator') {
      console.log(`[feedback-target] ${agentId} is operator-paused (${reason || 'no reason'}) — not overriding to deliver ${issueId} feedback`);
      return OPERATOR_PAUSED;
    }
    if (pause === 'kept') {
      console.log(`[feedback-target] ${agentId} holds a pause this delivery must keep (${reason}) — not resuming it for ${issueId} feedback`);
      return PAUSE_KEPT;
    }
    // PAN-8472: before a pause or a trouble mark is lifted, so a wait leaves the agent as it is.
    if (!(await askMemory()).allows) return WAITS_FOR_MEMORY;
    if (pause === 'pipeline') {
      console.log(`[feedback-target] ${agentId} is pipeline-paused (${reason || 'scheduler yield'}) — unpausing to deliver feedback for ${issueId}`);
      // Compare-and-clear: the pause is re-classified on the state read inside
      // the clear, right before its write, so a pause another process set in
      // the meantime (the local gate's stuck escalation runs in its own
      // worker) is not lifted.
      const cleared = clearAgentPausedSync(agentId, (current) => {
        const now = classifyPause(current, keepPause);
        return now === 'pipeline' || now === 'none';
      });
      if (!cleared) {
        const current = getAgentState(agentId);
        console.log(`[feedback-target] ${agentId}'s pause changed before it could be lifted (${current?.pausedReason ?? 'unknown'}) — not resuming it for ${issueId} feedback`);
        return current && classifyPause(current, keepPause) === 'kept' ? PAUSE_KEPT : false;
      }
    }

    if (state.troubled === true || (state.consecutiveFailures ?? 0) > 0) {
      console.warn(
        `[feedback-target] ${agentId} is gated (troubled=${state.troubled === true}, ` +
        `failures=${state.consecutiveFailures ?? 0}) — clearing for one resurrection attempt to ` +
        `deliver ${issueId} feedback; failure tracking re-trips the gate on another crash`,
      );
      await Effect.runPromise(clearAgentTroubled(agentId));
    }

    const { resumeAgent } = await import('../agents/resume.js');
    const result = await resumeAgent(agentId);
    if (!result.success) {
      console.warn(`[feedback-target] Failed to resume ${agentId} for ${issueId} feedback: ${result.error}; trying the start path`);
      return startAgentForFeedback(agentId, issueId, workspacePath, askMemory);
    }
    if (await isLiveSession(agentId)) return true;

    console.warn(`[feedback-target] Resume reported success for ${agentId}, but no live tmux session appeared; trying the start path`);
    return startAgentForFeedback(agentId, issueId, workspacePath, askMemory);
  } catch (err) {
    console.warn(`[feedback-target] resurrectAgentForFeedback(${agentId}) failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export interface SurfaceNeedsYouOptions {
  /** Idempotency key: one entry per key. Omit for a fresh entry per call. */
  id?: string;
}

/**
 * Report that feedback for an issue has no reachable agent and needs a human.
 *
 * PAN-3917: this used to write a `stuck` flag onto the issue's `review_status`
 * row for the dashboard to read back. The flag is gone; the delivery failure is
 * announced on the activity stream, where the dashboard already listens, and
 * the feedback file the caller wrote remains on disk as the durable artifact.
 *
 * PAN-6687: settled and portable. In the dashboard or deacon this appends to
 * the in-process store; in a CLI process (pan admin specialists done) it goes
 * to the dashboard's append-once route, because that process has no store.
 */
export async function surfaceIssueFeedbackNeedsYou(
  issueId: string,
  reason: string,
  details: Record<string, unknown> = {},
  options: SurfaceNeedsYouOptions = {},
): Promise<void> {
  try {
    const { emitActivityEntry, emitActivityEntryOncePortable } = await import('../activity-logger.js');
    const entry = {
      id: options.id ?? `needs-you:${issueId}:${randomUUID()}`,
      source: 'cloister' as const,
      level: 'warn' as const,
      audience: 'feed' as const,
      needsYou: true,
      message: `${issueId} needs you: ${reason}`,
      issueId,
      details: Object.keys(details).length > 0 ? JSON.stringify(details) : undefined,
    };
    const outcome = await emitActivityEntryOncePortable(entry);
    if (outcome === 'failed') {
      // A settled append failed. Where a store is wired (the deacon child's
      // batched, retried client) hand the same entry and id to the queued
      // path; in a CLI process this is a no-op.
      emitActivityEntry(entry);
      console.warn(`[feedback-target] Could not tell the dashboard that ${issueId} needs you`);
    }
  } catch (err) {
    console.warn(`[feedback-target] Failed to announce needs-you for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.warn(`[feedback-target] ${reason}`);
}
