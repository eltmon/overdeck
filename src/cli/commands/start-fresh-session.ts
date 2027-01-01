/**
 * `pan start <id> --fresh` session recovery.
 *
 * --fresh wipes the work agent's state directory under
 * ~/.overdeck/agents/agent-<id>/ (PAN-1985) so the start that follows opens a
 * brand-new session against a clean dir. The new agent reads
 * .pan/continue.json, the xBRIEF, and the branch state to pick up where the
 * prior run left off.
 *
 * Operator note: --fresh is the deliberate override for harness/model switches
 * (where the saved Claude session cannot be resumed under a different harness)
 * and for "I want a clean work run" recovery. The NORMAL review flow continues
 * the same session across re-dispatches (PAN-1862); --fresh is the escape hatch
 * that pays the re-research cost. Workspace, xBRIEF, .pan/continue.json,
 * .pan/feedback/, branch, and commit history are all left untouched.
 *
 * PAN-3150: --fresh is SELF-SUFFICIENT. When a live tmux session exists it
 * cycles that session itself rather than refusing and telling the caller to run
 * `pan kill` first. Requiring a separate verb made the composite operation
 * impossible for the flywheel, which is forbidden `pan kill` — an
 * inert-but-alive agent then had no recovery door at all. Cycling a session is
 * not the one-way door `pan kill` is treated as: only the harness process is
 * replaced.
 *
 * For the narrow "just clear the four session tracking files" reset, use
 * `pan reset-session <id>` directly — it's intentionally non-destructive and is
 * used by the harness-policy subsystem as a building block.
 */
import { Effect } from 'effect';
import {
  detectPendingOperatorDecision,
  type PendingOperatorDecision,
} from '../../lib/agents/pending-decision-gate.js';

export interface FreshSessionResult {
  /** False when the live session could not be cycled; `error` explains why. */
  ok: boolean;
  /** Operator-facing progress lines to print on success. */
  messages: string[];
  /** Operator-facing failure line; set only when `ok` is false. */
  error?: string;
}

export interface FreshSessionOptions {
  force?: boolean;
}

export interface FreshSessionDeps {
  detectPendingOperatorDecision?: (agentId: string) => Promise<PendingOperatorDecision | null>;
  assertCanStartFresh?: (agentOrIssueId: string, options?: { allowPausedForce?: boolean; allowLiveSessionReplacement?: boolean; explicitFresh?: boolean }) => Promise<unknown>;
  /** Whether the agent has a live pane or session on the host's backend (Herdr pane, tmux session, or legacy tmux). */
  sessionLive?: (agentId: string) => Promise<boolean>;
  /** Stop the agent through its terminal backend. */
  stopAgent?: (agentId: string) => Promise<void>;
}

/**
 * Backend-aware "is anything still running for this agent": a Herdr pane or a
 * tmux session on the host's backend, plus a legacy tmux session left from
 * before the host moved to Herdr. A backend that cannot be reached counts as
 * nothing found there.
 */
async function agentSessionLive(agentId: string): Promise<boolean> {
  const { agentPaneExists } = await import('../../lib/terminal-backends/launch.js');
  const { sessionExists } = await import('../../lib/tmux.js');
  if (await agentPaneExists(agentId).catch(() => false)) return true;
  return await Effect.runPromise(sessionExists(agentId)).catch(() => false);
}

/** Why `--fresh` refuses for this agent, or null. Reads only, so `--dry-run` asks it too (PAN-8202). */
export async function freshSessionRefusal(
  issueId: string,
  options: FreshSessionOptions = {},
  deps: Pick<FreshSessionDeps, 'detectPendingOperatorDecision' | 'assertCanStartFresh'> = {},
): Promise<string | null> {
  const agentId = `agent-${issueId.toLowerCase()}`;
  const { assertCanStartFresh: assertCanStartFreshImpl } = await import('../../lib/work-agent-lifecycle.js');
  const detectPendingDecision = deps.detectPendingOperatorDecision ?? detectPendingOperatorDecision;
  const assertCanStartFresh = deps.assertCanStartFresh ?? assertCanStartFreshImpl;

  if (!options.force) {
    const pendingDecision = await detectPendingDecision(agentId);
    if (pendingDecision) {
      const reason = pendingDecision.reason.replaceAll('_', ' ');
      return `Agent ${agentId} is waiting on an operator decision (${reason}). Answer it with 'pan answer ${issueId}' or open the Decisions panel; pass --force to discard it deliberately.`;
    }
  }

  try {
    await assertCanStartFresh(issueId, {
      allowPausedForce: false,
      allowLiveSessionReplacement: true,
      explicitFresh: true,
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function prepareFreshWorkAgentSession(
  issueId: string,
  options: FreshSessionOptions = {},
  deps: FreshSessionDeps = {},
): Promise<FreshSessionResult> {
  const agentId = `agent-${issueId.toLowerCase()}`;
  const messages: string[] = [];

  const { getAgentState, stopAgent, wipeAgentStateDirs } = await import('../../lib/agents.js');
  const sessionLive = deps.sessionLive ?? agentSessionLive;
  const stop = deps.stopAgent ?? ((id: string) => Effect.runPromise(stopAgent(id)));

  const priorState = getAgentState(agentId);

  // The guards must run before stopping a live session or wiping the state
  // dir. A durable session pointer can survive local cleanup, so a refused
  // command must leave both the process and state files untouched.
  const refusal = await freshSessionRefusal(issueId, options, deps);
  if (refusal) return { ok: false, messages, error: refusal };

  // PAN-4012: the gate and the stop go through the terminal backend. A tmux-only
  // check missed a Herdr pane, so --fresh skipped the stop and left the old pane
  // and harness running next to the new one (the #3966 symptom).
  if (await sessionLive(agentId)) {
    messages.push(`  --fresh: replacing the live session for ${agentId} (workspace, branch, and commits preserved)`);
    await stop(agentId);
    if (await sessionLive(agentId)) {
      return {
        ok: false,
        messages,
        error: `Agent ${agentId} still has a live pane or session after stopping it. Inspect it with 'pan show ${issueId}', then retry --fresh.`,
      };
    }
  }

  // No prior state → nothing to wipe; the caller falls through to the normal
  // start path, which creates the agent dir fresh.
  if (priorState) {
    const wipe = await wipeAgentStateDirs(issueId);
    messages.push(
      `  --fresh: wiped ${wipe.removed.length} agent state director${wipe.removed.length === 1 ? 'y' : 'ies'} for ${issueId} (path: ${wipe.path})`,
    );
  }

  return { ok: true, messages };
}
