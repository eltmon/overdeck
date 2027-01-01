import { exitCli } from '../exit.js';
import { existsSync, readdirSync } from 'fs';
import { Effect } from 'effect';
import chalk from 'chalk';
import { printAgentTargetFailure, resolveCliAgentTarget } from '../agent-target.js';
import { stopAgent, getAgentState } from '../../lib/agents.js';
import { agentPaneExists } from '../../lib/terminal-backends/launch.js';
import { isRemoteAvailable } from '../../lib/remote/index.js';
import { killRemoteAgent, loadRemoteAgentState } from '../../lib/remote/remote-agents.js';
import { stopWorkspaceDocker } from '../../lib/workspace-manager.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { findWorkspacePath } from '../../lib/lifecycle/archive-planning.js';
import { appendOperatorInterventionEvent } from '../../lib/operator-interventions.js';
import { AGENTS_DIR } from '../../lib/paths.js';
import { isWorkerId } from '../../lib/agents/worker/ids.js';
import { stillQueued } from '../../lib/agents/worker/queued.js';
import { isFollowedHere, readRemoteStandIn } from '../../lib/agents/worker/remote-standin.js';
import { callDashboard, errorText } from './dashboard-call.js';

interface KillOptions {
  force?: boolean;
}

/**
 * Enumerate every on-disk agent directory tied to a given issue ID.
 *
 * Agents are registered under several naming schemes today (see
 * src/lib/cloister/service.ts and the on-disk layout):
 *   agent-<id>                          — work
 *   agent-<id>-<role>                   — review, test, ship, merge
 *   agent-<id>-review-<specialist>      — review specialists
 *   agent-<id>-<n>                      — swarm slots (numeric suffix)
 *   planning-<id>                       — plan (legacy prefix kept for compat)
 *   strike-<id>                         — strike (PAN-1760)
 *   inspect-<id>-<bead-slug>            — bead inspection (PAN-1760)
 *
 * PAN-1526: `pan kill <ISSUE-ID>` previously only tried `agent-<id>`, so
 * planning agents, pipeline specialists, and swarm slots could not be killed
 * via the CLI at all. This walks every directory so a single invocation kills
 * the entire agent set for an issue.
 */
function findAgentIdsForIssue(issueLower: string): string[] {
  if (!existsSync(AGENTS_DIR)) return [];
  let entries: string[];
  try {
    entries = readdirSync(AGENTS_DIR);
  } catch {
    return [];
  }
  return entries.filter(name =>
    name === `agent-${issueLower}` ||
    name.startsWith(`agent-${issueLower}-`) ||
    name === `planning-${issueLower}` ||
    name === `strike-${issueLower}` ||
    name === `inspect-${issueLower}` ||
    name.startsWith(`inspect-${issueLower}-`),
  );
}

/**
 * Does the agent have a live terminal on this host's backend? On tmux that is
 * its session; on Herdr, its pane (PAN-3947). A probe failure reads as "no" —
 * the same answer `sessionExistsSync` gave on a host with no tmux server.
 */
async function hasLivePane(agentId: string): Promise<boolean> {
  try {
    return await agentPaneExists(agentId);
  } catch {
    return false;
  }
}

/** PAN-8205: a task at an external agent has no pane; the dashboard follows it and asks the agent to cancel it. */
async function stopExternalRun(id: string): Promise<string> {
  try {
    const response = await callDashboard(`/api/workers/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {}, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return chalk.yellow(`  ${id}: not stopped: ${await errorText(response)}`);
    const { stopped } = await response.json() as { stopped?: boolean };
    return stopped ? chalk.green(`  ${id}: stopped`) : chalk.gray(`  ${id}: it had ended before`);
  } catch (error) {
    return chalk.yellow(`  ${id}: not stopped, the dashboard did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function killCommand(id: string, options: KillOptions): Promise<void> {
  let issueId: string;
  let agentIds: string[];

  const target = await resolveCliAgentTarget(id);
  if (target.kind === 'ambiguous' || target.kind === 'unresolved') {
    printAgentTargetFailure(target, 'kill');
    return exitCli(1);
  }
  if (target.kind === 'agent') {
    // A fully-qualified agent ID (strike-pan-1723, inspect-…, agent-…-ship)
    // or a conversation targets exactly that agent — no issue-wide discovery
    // (PAN-1760, PAN-4465).
    agentIds = [target.agentId];
    issueId = getAgentState(target.agentId)?.issueId ?? target.agentId;
  } else {
    issueId = target.issueId;
    const issueLower = issueId.toLowerCase();

    // Discover every agent tied to this issue (work + plan + pipeline specialists
    // + swarm slots + strike/inspect). Fall back to the canonical work-agent name
    // if disk scan turns up empty so callers can still kill a pane-only agent.
    const discovered = findAgentIdsForIssue(issueLower);
    const workCanonical = `agent-${issueLower}`;
    agentIds = discovered.length > 0
      ? discovered
      : ((await hasLivePane(workCanonical)) ? [workCanonical] : []);
  }

  if (agentIds.length === 0) {
    console.log(chalk.yellow(`No agents found for ${issueId.toUpperCase()}.`));
    return;
  }

  if (agentIds.length > 1) {
    console.log(chalk.gray(`Found ${agentIds.length} agents for ${issueId.toUpperCase()}: ${agentIds.join(', ')}`));
  }

  let firstIssueIdForDocker: string | undefined;
  let killedAny = false;

  for (const agentId of agentIds) {
    const receipt = isWorkerId(agentId) ? await readRemoteStandIn(agentId) : null;
    if (receipt && isFollowedHere(receipt)) {
      if (receipt.state === 'running') {
        // No agent of this computer ended, so the workspace's containers stay.
        console.log(await stopExternalRun(agentId));
      }
      continue;
    }
    // It waits for a place at its target, so there is no process to end (PAN-8212).
    if (isWorkerId(agentId) && !receipt && await stillQueued(agentId) && !getAgentState(agentId)) {
      console.log(await stopExternalRun(agentId));
      continue;
    }
    // Remote (fly.io) agents persist remote-state.json, not state.json —
    // without this fallback the remote teardown branch below never fires.
    const state = (getAgentState(agentId) ?? loadRemoteAgentState(agentId)) as any;
    const isRunning = await hasLivePane(agentId);

    if (!state && !isRunning) {
      console.log(chalk.gray(`  ${agentId}: nothing to do`));
      continue;
    }

    if (!firstIssueIdForDocker && state?.issueId) {
      firstIssueIdForDocker = state.issueId;
    }

    // Remote agents need an extra teardown step
    if (state?.location === 'remote' && state?.vmName) {
      console.log(chalk.gray(`  ${agentId}: remote on VM ${state.vmName}`));
      try {
        const availability = await isRemoteAvailable();
        if (availability.available) {
          await killRemoteAgent(agentId, state.vmName);
          console.log(chalk.green(`  ${agentId}: killed remote`));
        } else {
          console.log(chalk.yellow(`  ${agentId}: remote unavailable (${availability.reason}); cleaning local state only`));
        }
      } catch (error: any) {
        console.log(chalk.yellow(`  ${agentId}: remote cleanup failed (${error.message}); cleaning local state only`));
      }
    }

    if (!options.force && isRunning) {
      // (Confirmation prompt placeholder — pan kill is always non-interactive today.)
    }

    try {
      // PAN-3947: the async stop terminates through the terminal backend —
      // `kill-session` on tmux, `pane.close` on Herdr. The sync variant could
      // only reach tmux, so on a Herdr host the pane and its harness survived.
      await Effect.runPromise(stopAgent(agentId, 'operator'));
      killedAny = true;
      console.log(chalk.green(`  ${agentId}: killed`));
    } catch (error: any) {
      console.error(chalk.red(`  ${agentId}: error — ${error.message}`));
    }
  }

  if (!killedAny) {
    return;
  }

  await appendOperatorInterventionEvent({ issueId, kind: 'pause', source: 'pan kill' });

  // PAN-1316/PAN-1326: tear down the workspace Docker stack so dev-server
  // containers don't outlive their owning agent. Only runs for user-initiated
  // kills — restart paths re-assert stack health separately. Run once per
  // invocation: even when multiple agents share a workspace, one teardown
  // suffices.
  const issueForDocker = firstIssueIdForDocker ?? issueId;
  const lower = issueForDocker.toLowerCase();

  // PAN-3728: a precise single-agent kill (`pan kill agent-pan-3680-test`) must
  // not tear down a compose stack that sibling agents of the same issue are
  // still using — the teardown above was written for the issue-wide path, which
  // kills every discovered agent and therefore has no live siblings left.
  // A live terminal (tmux session or Herdr pane) is the operative liveness fact
  // here; state.json status is known to drift.
  const killedSet = new Set(agentIds);
  const liveSiblings: string[] = [];
  for (const siblingId of findAgentIdsForIssue(lower)) {
    if (!killedSet.has(siblingId) && await hasLivePane(siblingId)) liveSiblings.push(siblingId);
  }
  if (liveSiblings.length > 0) {
    console.log(chalk.gray(
      `Skipping Docker teardown: ${liveSiblings.length} live sibling agent(s) (${liveSiblings.join(', ')}) still using this workspace`,
    ));
    return;
  }

  try {
    const project = resolveProjectFromIssueSync(issueForDocker);
    const projectPath = project?.projectPath ?? process.cwd();
    const workspacePath = findWorkspacePath(projectPath, lower);
    if (workspacePath) {
      const dockerResult = await stopWorkspaceDocker(workspacePath, lower);
      if (dockerResult.containersFound) {
        console.log(chalk.gray(`Stopped Docker stack: ${dockerResult.steps.join('; ')}`));
      }
    }
  } catch (err: any) {
    console.warn(chalk.yellow(`Docker teardown warning: ${err?.message ?? err}`));
  }
}
