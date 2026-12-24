/**
 * PAN-6944: the launch rules for an agent of an issue that spans registered projects. Such an agent
 * edits the home workspace and one worktree per member, so its harness must be told about the member
 * worktrees and its git shim must guard every one of them.
 *
 * Two halves, because the launcher generator is synchronous:
 *
 *   - `memberLaunchFields` (async) runs inside the launch-site preparation (`prepareAgentLaunchAccess`,
 *     `runtimeLaunchIsolation`), before any token is minted. It refuses an unsupported harness or an
 *     isolated agent and computes the guarded roots (`issueGuardedRoots`) from the HOME workspace,
 *     never from the agent's cwd (a `.swarm` worker cwd lies inside the home).
 *   - `applyMemberLaunch` (sync) runs first in `generateLauncherScript`, so every launch path
 *     (spawn, recovery, resume, message fallback, runtime spawns) is checked before its script is
 *     written. It repeats both refusals, fails closed when the launch path computed no guarded roots,
 *     and sets `memberAddDirs`: the canonical member worktrees (the non-home guarded roots).
 *
 * The harness flags (probed against claude 2.x, codex-cli 0.179.0 and kimi 2.10.1):
 *   - claude-code: `--add-dir=<dir>` per member. The `=` form matters: `--add-dir` is variadic, so a
 *     space-separated value would also swallow a following positional prompt.
 *   - codex: `--add-dir <dir>` per member, for `codex`, `codex resume` and fresh `codex exec`. The
 *     app-server host and `codex exec resume` accept no extra directories, so they refuse.
 *   - kimi-code: the existing `kimiCodeAddDirs` (`kimi --add-dir <dir>`), wired but refused until
 *     a live write probe passes (claude-code passed one: writes landed in both member dirs).
 *
 * An ordinary issue (`hasRegisteredMembers` false) returns the config unchanged, so its launch
 * command is byte for byte what it was. Sandbox permissions and the model are never touched.
 */
import { issueGuardedRoots, type GuardedRoot } from '../launcher-git-guard-members.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import { shellQuote } from '../shell-quote.js';
import { hasRegisteredMembers, resolveIssueHome } from '../workspace-manager/issue-members.js';
import { homeWorkspacePath } from '../workspace-manager/issue-members.js';
import { getAgentState } from './agent-state-read.js';

/** Harnesses that can be given the member worktrees of a spanning issue. */
export const MEMBER_HARNESSES: readonly string[] = ['claude-code', 'codex'];

/**
 * Harnesses with member-directory support wired but not yet proven by a live write probe
 * (PAN-6944 implementation checkpoint). They stay refused with an actionable reason.
 */
const UNPROBED_MEMBER_HARNESSES: Readonly<Record<string, string>> = {
  'kimi-code': 'its --add-dir has not passed a live write probe on this host yet; use claude-code or codex for an issue with member projects',
};

/** LauncherConfig and the Codex command config extend this. */
export interface MemberLaunchOption {
  /** PAN-6944: canonical member worktrees the harness may also edit; set only by `applyMemberLaunch`. */
  memberAddDirs?: readonly string[];
}

/** The LauncherConfig fields `applyMemberLaunch` reads and sets. */
export interface MemberLaunchConfig extends MemberLaunchOption {
  spawnMode?: string;
  harness?: RuntimeName;
  overdeckEnv?: { agentId?: string; issueId?: string } | null;
  isolation?: unknown;
  guardedRoots?: readonly GuardedRoot[];
  kimiCodeAddDirs?: string[];
}

/** Throw unless `harness` can be given extra member directories. */
export function assertHarnessSupportsMembers(harness: string): void {
  const unprobed = UNPROBED_MEMBER_HARNESSES[harness];
  if (unprobed) throw new Error(`Harness ${harness} cannot be given extra member directories: ${unprobed}`);
  if (!MEMBER_HARNESSES.includes(harness)) {
    throw new Error(`Harness ${harness} cannot be given extra member directories`);
  }
}

/** The agent's issue when it spans registered projects, else undefined. Throws on bad membership data. */
function spanningIssue(agentId: string, issueId: string | undefined): string | undefined {
  const issue = issueId ?? getAgentState(agentId)?.issueId;
  return issue && hasRegisteredMembers(issue) ? issue : undefined;
}

function assertMemberLaunchAllowed(issueId: string, agentId: string, harness: string, isolated: boolean): void {
  if (isolated) {
    throw new Error(
      `Agent isolation is enabled for ${agentId}, but ${issueId} spans registered projects. ` +
      'Isolated agents cannot be given member worktrees yet; turn isolation off for this role to work on this issue.',
    );
  }
  assertHarnessSupportsMembers(harness);
}

/**
 * The launch-site fields for a spanning issue's agent: its guarded roots, home first. Empty for a
 * conversation and for an ordinary issue. Throws (failing the launch closed) for an unsupported
 * harness, an isolated agent, or a member worktree that is missing or foreign.
 */
export async function memberLaunchFields(
  owner: { agentId: string; agentKind?: 'agent' | 'conversation'; harness: RuntimeName; issueId?: string },
  isolated: boolean,
): Promise<{ guardedRoots?: GuardedRoot[] }> {
  if (owner.agentKind === 'conversation') return {};
  const issueId = spanningIssue(owner.agentId, owner.issueId);
  if (!issueId) return {};
  assertMemberLaunchAllowed(issueId, owner.agentId, owner.harness, isolated);
  const home = resolveIssueHome(issueId);
  return { guardedRoots: await issueGuardedRoots(issueId, homeWorkspacePath(home.config, issueId)) };
}

/**
 * The launcher config with its member directories, or the same object for a conversation, a launch
 * without an agent id and an ordinary issue. See the module header.
 */
export function applyMemberLaunch<C extends MemberLaunchConfig>(config: C): C {
  const agentId = config.overdeckEnv?.agentId;
  if (config.spawnMode === 'conversation' || !agentId) return config;
  const issueId = spanningIssue(agentId, config.overdeckEnv?.issueId ?? undefined);
  if (!issueId) return config;
  const harness: RuntimeName = config.harness ?? 'claude-code';
  assertMemberLaunchAllowed(issueId, agentId, harness, Boolean(config.isolation));
  if (!config.guardedRoots || config.guardedRoots.length < 2) {
    throw new Error(
      `Overdeck cannot launch ${agentId}: ${issueId} spans registered projects, but this launch path did not compute the member worktrees to guard.`,
    );
  }
  const memberAddDirs = config.guardedRoots.slice(1).map((root) => root.worktree);
  return {
    ...config,
    memberAddDirs,
    ...(getHarnessBehavior(harness).launchCommandKind === 'kimi-code-tui' ? { kimiCodeAddDirs: [...(config.kimiCodeAddDirs ?? []), ...memberAddDirs] } : {}),
  };
}

/** Claude Code's ` --add-dir=<dir>` arguments, or '' without member directories. */
export function claudeAddDirArgs(dirs: readonly string[] | undefined): string {
  return (dirs ?? []).map((dir) => ` --add-dir=${shellQuote(dir)}`).join('');
}

/** Codex's `--add-dir <dir>` tokens for `mode`; throws for a Codex form that cannot take them. */
export function codexAddDirTokens(dirs: readonly string[] | undefined, mode: string, resume: boolean): string[] {
  if (!dirs || dirs.length === 0) return [];
  if (mode === 'app-server' || (mode === 'exec' && resume)) {
    const form = mode === 'app-server' ? 'the Codex app-server transport' : '`codex exec resume`';
    throw new Error(`Harness codex cannot be given extra member directories through ${form}; set codex.transport: tui for an issue that spans registered projects.`);
  }
  return dirs.flatMap((dir) => ['--add-dir', shellQuote(dir)]);
}
