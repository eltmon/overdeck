/**
 * PAN-5754 WI-29: isolation for launches that go through a runtime's own `spawnAgent`
 * (crash recovery in service-crash.ts, session rotation, and every non-Claude runtime that
 * builds its own launch) instead of the WI-7 sites.
 *
 * The agent's role comes from its saved state (runtime spawns carry none), defaulting to `work`.
 * Generator-based runtimes spread `runtimeLaunchIsolation(...)` into `generateLauncherScript`;
 * runtimes that start a bare command wrap it with `wrapCommandWithIsolation`.
 */
import { getAgentState } from '../agents/agent-state-read.js';
import { memberLaunchFields } from '../agents/member-harness.js';
import type { GuardedRoot } from '../launcher-git-guard-members.js';
import type { Role } from '../agents/role.js';
import type { RuntimeName } from '../runtimes/types.js';
import { shellQuote } from '../shell-quote.js';
import { isAgentIsolationActive } from './config.js';
import { prepareAgentIsolation, type AgentIsolationDeps } from './launch.js';
import { isolationLauncherLines, type LaunchIsolation } from './launcher-lines.js';

export interface RuntimeIsolationTarget {
  agentId: string;
  workspace: string;
  /** Set by a caller that already prepared isolation; reused, never minted twice. */
  isolation?: LaunchIsolation;
}

export async function runtimeLaunchIsolation(
  config: RuntimeIsolationTarget,
  harness: RuntimeName,
  deps: AgentIsolationDeps & { roleOf?: (agentId: string) => Role | undefined; bareCommand?: boolean } = {},
): Promise<{ isolation?: LaunchIsolation; guardedRoots?: GuardedRoot[] }> {
  if (config.isolation) return { isolation: config.isolation };
  const role = (deps.roleOf ?? ((agentId: string) => getAgentState(agentId)?.role))(config.agentId) ?? 'work';
  // PAN-6944: a spanning issue's guarded roots; refused before any isolation token is minted.
  const members = await memberLaunchFields({ agentId: config.agentId, harness }, isAgentIsolationActive(role));
  if (members.guardedRoots && deps.bareCommand) throw new Error(`Harness ${harness} cannot be given extra member directories when it starts without the launcher (no member worktrees, no git guard); relaunch ${config.agentId} through pan start.`);
  return { ...(await prepareAgentIsolation({ agentId: config.agentId, agentKind: 'agent', role, harness, cwd: config.workspace }, deps)), ...members };
}

/**
 * `bash -c '<isolation lines>; exec env <command>'`, or the command unchanged without isolation.
 * `exec env` because a runtime command may start with variable assignments (`CODEX_HOME=… codex`),
 * which bash's `exec` would try to run as a program.
 */
export function wrapCommandWithIsolation(command: string, isolation: LaunchIsolation | undefined): string {
  if (!isolation) return command;
  return `bash -c ${shellQuote([...isolationLauncherLines(isolation), `exec env ${command}`].join('\n'))}`;
}
