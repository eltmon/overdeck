/**
 * PAN-4927 W-INJ1 (PAN-4932): give a Claude Code launch the overdeck MCP server with its owner's token file (D-2, D-3, D-4).
 * PAN-4927 W-INJ2 (PAN-4933): same for Codex launches via `prepareCodexOverdeckMcp`, which merges into the role's `[mcp_servers]` map instead of a config file.
 *
 * Every launch site spreads `await prepareClaudeOverdeckMcp(owner)` into its
 * `generateLauncherScript` config. The helper mints (or reuses) the owner's agent
 * token (in `<home>/agent-tokens/<kind>/<id>/mcp-token`, PAN-5754 D-4), writes
 * `<dir>/overdeck-mcp.json`, and returns its path. The config names only the token file; the token never leaves `mcp-token`.
 * It returns `{}` when injection is off and never throws: a failed mint starts the
 * agent without the server and logs one warning.
 * The file is Claude Code's `--mcp-config` format; the ACP host reads the same file and converts it (PAN-4934).
 * PAN-5061: the same file also carries the launch project's `mcp_servers`, so it is written whenever at least one
 * server resolves, even when `mcp.agents` is off or the mint failed (D-3). Codex gets those servers in its server map.
 * PAN-8213: a server that can write at a vendor with an owner reaches no agent (`fleet/owner-restrict.ts`). An agent that
 * works on its own then gets no server of the user either (`--strict-mcp-config`).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AgentRole } from '@overdeck/contracts';
import type { RuntimeName } from '../runtimes/types.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { getDashboardLoopbackApiUrl } from '../config.js';
import { getOverdeckHome } from '../paths.js';
import { panCliInvocation } from '../pan-cli-invocation.js';
import { getAgentDir, getAgentState } from '../agents/agent-state-read.js';
import { normalizeAgentId } from '../agents/identity.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import { ensureAgentMcpToken, type AgentTokenRole } from './agent-token.js';
import { overdeckMcpEnabledFor } from './overdeck-mcp-gate.js';
import { type LaunchRestriction, restrictOwner } from '../fleet/owner-restrict.js';
import { isIsolatedTokenRole } from '../agent-isolation/config.js';
import { resolveProjectMcpServers, type ProjectMcpServer } from '../projects/project-mcp.js';
import { atlassianNeedsInteractiveAuth } from '../skill-packs/atlassian.js';
import type { PackMcpServer } from '../skill-packs/adapters.js';
import { CLAUDE_OVERDECK_MCP_CONFIG_FILE, OVERDECK_MANAGED_BOT, OVERDECK_MCP_SERVER_NAME } from './overdeck-mcp-args.js';
import { resolveSemgrepMcpServer, SEMGREP_MCP_SERVER_NAME, type SemgrepMcpServer } from '../semgrep/in-session.js';
import { checkIsolatedLaunch, finishIsolatedLaunch } from '../agent-isolation/launch.js';
import type { LaunchIsolation } from '../agent-isolation/launcher-lines.js';
import { clearSandboxMountPointExclude } from '../agent-isolation/mount-point-exclude.js';
import { memberLaunchFields } from '../agents/member-harness.js';
import type { GuardedRoot } from '../launcher-git-guard-members.js';

export { harnessGetsOverdeckMcp, overdeckMcpEnabledFor } from './overdeck-mcp-gate.js';

/** The stdio server entry: `pan mcp serve` with only paths and the loopback URL in env (C-6, C-7). */
export function overdeckStdioServer(tokenFile: string, isManagedBot = false): { type: 'stdio'; command: string; args: string[]; env: Record<string, string> } {
  const { command, args } = panCliInvocation(['mcp', 'serve']);
  return {
    type: 'stdio',
    command,
    args,
    env: {
      OVERDECK_MCP_TOKEN_FILE: tokenFile,
      OVERDECK_HOME: getOverdeckHome(),
      OVERDECK_DASHBOARD_URL: getDashboardLoopbackApiUrl(),
      ...(isManagedBot ? { [OVERDECK_MANAGED_BOT]: '1' } : {}),
    },
  };
}

/** Write `<dir>/overdeck-mcp.json` with `servers` (mode 0600, temp file + rename) and return its path. */
export async function writeLaunchMcpConfig(dir: string, servers: Record<string, unknown>): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, CLAUDE_OVERDECK_MCP_CONFIG_FILE);
  const temp = `${path}.${randomUUID()}.tmp`;
  const body = JSON.stringify({ mcpServers: servers }, null, 2);
  try {
    await writeFile(temp, `${body}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return path;
}

/** D-4: the token role of a conversation launch. */
export function conversationTokenRole(row: { laneRole: string | null }, paneRole: AgentRole, tmuxSession: string): AgentTokenRole {
  if (row.laneRole !== null) return 'worker';
  if (tmuxSession === FLYWHEEL_CONVERSATION_SESSION) return 'flywheel';
  if (paneRole === 'uat') return 'test';
  return paneRole;
}

export interface OverdeckMcpLaunchOwner {
  agentId: string;
  agentKind: 'agent' | 'conversation';
  role: AgentTokenRole;
  harness: RuntimeName;
  /** Required for a conversation (its state dir); an agent defaults to its agent dir (D-5). */
  dir?: string;
  /** PAN-5061: the launch cwd; resolves the launch project. */
  cwd: string;
  /** PAN-5061: the launch's issue, when it has one; resolves the launch project first. */
  issueId?: string;
  /** PAN-5165: the conversation tmux session whose skill layer selects packs. */
  skillConversation?: string;
  /** PAN-4591: the review convoy lane (`security`, …); resume paths fall back to state `reviewSubRole`. */
  subRole?: string;
}

/** PAN-4591: the `semgrep` server for this launch, or null. Never throws (NFR-8). */
async function launchSemgrepServer(owner: OverdeckMcpLaunchOwner): Promise<SemgrepMcpServer | null> {
  try {
    const subRole = owner.subRole
      ?? (owner.agentKind === 'agent' && owner.role === 'review' ? getAgentState(normalizeAgentId(owner.agentId))?.reviewSubRole : undefined);
    return await resolveSemgrepMcpServer({ agentId: owner.agentId, agentKind: owner.agentKind, role: owner.role, subRole });
  } catch (error) {
    console.warn(`[agent-injection] semgrep MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
    return null;
  }
}

/** The launching role's own MCP server names; a project server with one of these names is dropped (D-4). */
async function roleServerNames(role: AgentTokenRole): Promise<string[]> {
  if (role === 'conversation') return [];
  try {
    const { parseRoleMcpServers, roleAgentDefinitionPath } = await import('../agents/runtime-command.js');
    return Object.keys(parseRoleMcpServers(roleAgentDefinitionPath(role)));
  } catch {
    return [];
  }
}

/** Leaves out the servers that only the owner of a vendor may use, with one warning that names them. */
function withoutOwned<Server extends ProjectMcpServer | PackMcpServer>(servers: Record<string, Server>, restriction: LaunchRestriction | null, owner: OverdeckMcpLaunchOwner): Record<string, Server> {
  if (!restriction) return servers;
  const kept = Object.entries(servers).filter(([name, server]) => restriction.allows(name, server));
  const left = Object.keys(servers).filter((name) => !kept.some(([other]) => other === name));
  if (left.length > 0) console.warn(`[agent-injection] ${owner.agentId}: servers left out, because another agent alone writes there: ${left.join(', ')}`);
  return Object.fromEntries(kept);
}

/** The launch project's resolved servers, with `overdeck`, the role's server names and `extraReserved` reserved. */
async function launchProjectServers(owner: OverdeckMcpLaunchOwner, extraReserved: readonly string[] = []) {
  const reservedNames = [OVERDECK_MCP_SERVER_NAME, ...(await roleServerNames(owner.role)), ...extraReserved];
  const [project, restriction] = await Promise.all([resolveProjectMcpServers({ issueId: owner.issueId, cwd: owner.cwd, reservedNames }), restrictOwner()]);
  return { ...project, servers: withoutOwned(project.servers, restriction, owner) };
}

/** PAN-5165: the launch's pack MCP servers; names used by overdeck, the role or the project are reserved. */
async function launchPackServers(owner: OverdeckMcpLaunchOwner, takenNames: readonly string[]): Promise<Record<string, PackMcpServer>> {
  const { resolveLaunchPackMcpServers } = await import('../skill-overrides/launch-pack-mcp.js');
  const servers = await resolveLaunchPackMcpServers({
    cwd: owner.cwd,
    issueId: owner.issueId,
    conversation: owner.skillConversation,
    reservedNames: takenNames,
  });
  return withoutOwned(servers, await restrictOwner(), owner);
}

/** The owner's dir for the launch MCP file: `owner.dir`, else an agent's agent dir. */
function launchDir(owner: OverdeckMcpLaunchOwner): string | undefined {
  return owner.dir ?? (owner.agentKind === 'agent' ? getAgentDir(normalizeAgentId(owner.agentId)) : undefined);
}

/** Shared mint path: enabled check, owner dir resolution, and the token mint itself. */
async function mintOverdeckTokenFile(owner: OverdeckMcpLaunchOwner): Promise<{ dir: string; tokenFile: string } | null> {
  if (!(await overdeckMcpEnabledFor(owner.harness))) return null;
  const dir = launchDir(owner);
  if (dir === undefined) throw new Error('a conversation launch needs its state dir');
  const { tokenFile } = await ensureAgentMcpToken({ agentId: owner.agentId, agentKind: owner.agentKind, role: owner.role });
  return { dir, tokenFile };
}

/** Launch kinds whose command builder reads `overdeckMcpConfig`: Claude Code `--mcp-config=` and the ACP host's `--mcp-config` (PAN-4934). */
const OVERDECK_MCP_JSON_LAUNCH_KINDS: ReadonlySet<string> = new Set(['claude-code', 'acp-host']);

/**
 * D-2/D-3 (PAN-5061): the launch MCP file for a Claude Code or ACP launch, holding the `overdeck` server when it
 * is enabled and minted plus the launch project's servers. `{}` when no server resolves; never throws.
 */
export async function prepareClaudeOverdeckMcp(
  owner: OverdeckMcpLaunchOwner,
): Promise<{ overdeckMcpConfig?: string; overdeckMcpServerNames?: string[]; mcpStrict?: boolean; overdeckMcpForceAllow?: string[] }> {
  const behavior = getHarnessBehavior(owner.harness);
  if (!OVERDECK_MCP_JSON_LAUNCH_KINDS.has(behavior.launchCommandKind)) {
    if (!behavior.usesCodexHome) await warnUnprovisionedProjectServers(owner);
    return {};
  }
  // Outside every `try`: a launch that cannot learn who writes where fails.
  const ownServersOnly = isIsolatedTokenRole(owner.role) && await restrictOwner() !== null;
  const semgrep = await launchSemgrepServer(owner);
  const servers: Record<string, unknown> = {};
  let dir: string | undefined;
  try {
    const minted = await mintOverdeckTokenFile(owner);
    if (minted !== null) {
      servers[OVERDECK_MCP_SERVER_NAME] = overdeckStdioServer(minted.tokenFile);
      dir = minted.dir;
    }
  } catch (error) {
    console.warn(`[agent-injection] overdeck MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  let project: { servers: Record<string, ProjectMcpServer>; strict: boolean } = { servers: {}, strict: false };
  try {
    project = await launchProjectServers(owner, semgrep ? [SEMGREP_MCP_SERVER_NAME] : []);
  } catch (error) {
    console.warn(`[agent-injection] project MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  Object.assign(servers, project.servers);
  if (semgrep) servers[SEMGREP_MCP_SERVER_NAME] = semgrep;
  let pack: Record<string, PackMcpServer> = {};
  try {
    pack = await launchPackServers(owner, [
      OVERDECK_MCP_SERVER_NAME,
      ...(await roleServerNames(owner.role)),
      ...Object.keys(project.servers),
      ...(semgrep ? [SEMGREP_MCP_SERVER_NAME] : []),
    ]);
  } catch (error) {
    console.warn(`[agent-injection] pack MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  Object.assign(servers, pack);
  const strict = project.strict || ownServersOnly ? { mcpStrict: true } : {};
  if (Object.keys(servers).length === 0) return ownServersOnly ? strict : {};
  try {
    dir ??= launchDir(owner);
    if (dir === undefined) throw new Error('a conversation launch needs its state dir');
    return {
      overdeckMcpConfig: await writeLaunchMcpConfig(dir, servers),
      // An overdeck-only file keeps the pre-PAN-5061 result; the launcher defaults to mcp__overdeck (NFR-1).
      ...(Object.keys(project.servers).length + Object.keys(pack).length + (semgrep ? 1 : 0) > 0 ? { overdeckMcpServerNames: Object.keys(servers) } : {}),
      ...strict,
      ...(semgrep ? { overdeckMcpForceAllow: [SEMGREP_MCP_SERVER_NAME] } : {}),
    };
  } catch (error) {
    console.warn(`[agent-injection] overdeck MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
    return ownServersOnly ? strict : {};
  }
}

/** The `overdeck` server alone, and `--strict-mcp-config`, which also keeps the user's own servers out. */
async function prepareManagedBotMcp(owner: OverdeckMcpLaunchOwner): Promise<{ overdeckMcpConfig: string; mcpStrict: true }> {
  const minted = await mintOverdeckTokenFile(owner);
  const dir = minted?.dir ?? launchDir(owner);
  if (dir === undefined) throw new Error('a conversation launch needs its state dir');
  return { overdeckMcpConfig: await writeLaunchMcpConfig(dir, minted ? { [OVERDECK_MCP_SERVER_NAME]: overdeckStdioServer(minted.tokenFile, true) } : {}), mcpStrict: true };
}

/** FR-8: a harness that provisions no MCP logs one warning naming the project and pack servers it cannot use. */
async function warnUnprovisionedProjectServers(owner: OverdeckMcpLaunchOwner): Promise<void> {
  let projectKey: string | null = null;
  let names: string[] = [];
  try {
    const project = await launchProjectServers(owner);
    projectKey = project.projectKey;
    names = Object.keys(project.servers);
  } catch {
    // Best effort: a project-resolution failure still lets pack names warn below.
  }
  let packNames: string[] = [];
  try {
    packNames = Object.keys(
      await launchPackServers(owner, [OVERDECK_MCP_SERVER_NAME, ...(await roleServerNames(owner.role)), ...names]),
    );
  } catch {
    // Best effort: pack names are a bonus, never required for the warning.
  }
  const semgrepNames = (await launchSemgrepServer(owner)) ? [SEMGREP_MCP_SERVER_NAME] : [];
  const allNames = [...names, ...packNames, ...semgrepNames];
  if (allNames.length === 0) return;
  console.warn(`[project-mcp] ${projectKey}: harness ${owner.harness} does not provision MCP; servers unavailable: ${allNames.join(', ')}`);
}

/** A `[mcp_servers.<name>]` table entry a Codex launch merges into its server map: `overdeck` or a project server. */
export type CodexOverdeckMcpServer = ProjectMcpServer & { defaultToolsApprovalMode: 'approve' };

/**
 * PAN-4933 W-INJ2: `{}` unless the harness uses a Codex home; never throws.
 * PAN-5061: the map also carries the launch project's servers, each with `approve` like `overdeck`.
 * `defaultToolsApprovalMode: 'approve'` is required because Overdeck's write tools
 * carry `readOnlyHint: false` (PAN-6237), so Codex would otherwise refuse every
 * model-initiated write call under `approval_policy = "never"` (planning landmine,
 * see .overdeck/context/codebase/concerns.md).
 */
export async function prepareCodexOverdeckMcp(owner: OverdeckMcpLaunchOwner): Promise<Record<string, CodexOverdeckMcpServer>> {
  if (!getHarnessBehavior(owner.harness).usesCodexHome) return {};
  const semgrep = await launchSemgrepServer(owner);
  const servers: Record<string, CodexOverdeckMcpServer> = {};
  try {
    const minted = await mintOverdeckTokenFile(owner);
    if (minted !== null) servers[OVERDECK_MCP_SERVER_NAME] = { ...overdeckStdioServer(minted.tokenFile), defaultToolsApprovalMode: 'approve' };
  } catch (error) {
    console.warn(`[agent-injection] overdeck MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  let projectServerNames: string[] = [];
  try {
    const projectServers = (await launchProjectServers(owner, semgrep ? [SEMGREP_MCP_SERVER_NAME] : [])).servers;
    projectServerNames = Object.keys(projectServers);
    for (const [name, server] of Object.entries(projectServers)) {
      servers[name] = { ...server, defaultToolsApprovalMode: 'approve' };
    }
  } catch (error) {
    console.warn(`[agent-injection] project MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  if (semgrep) servers[SEMGREP_MCP_SERVER_NAME] = { ...semgrep, defaultToolsApprovalMode: 'approve' };
  try {
    const takenNames = [
      OVERDECK_MCP_SERVER_NAME,
      ...(await roleServerNames(owner.role)),
      ...projectServerNames,
      ...(semgrep ? [SEMGREP_MCP_SERVER_NAME] : []),
    ];
    for (const [name, server] of Object.entries(await launchPackServers(owner, takenNames))) {
      // D-7b: Codex agents cannot reuse the operator's Claude Code /mcp sign-in, so a header-less atlassian server is unusable.
      if (atlassianNeedsInteractiveAuth(server)) {
        // No pack id is attached to a resolved server here, so name the server, not a pack (review PAN-5165).
        console.warn(`[pack-mcp] server ${name} skipped for codex: set the Jira email and API token (Codex agents cannot reuse an /mcp sign-in)`);
        continue;
      }
      servers[name] = { ...server, defaultToolsApprovalMode: 'approve' };
    }
  } catch (error) {
    console.warn(`[agent-injection] pack MCP skipped for ${owner.agentId}: ${(error as Error).message}`);
  }
  return servers;
}

/**
 * PAN-5754 WI-7: the launcher fields every managed agent launch site spreads: the overdeck MCP
 * config (`prepareClaudeOverdeckMcp`, never throws) and the isolation fields
 * (`checkIsolatedLaunch` before the MCP token, then `finishIsolatedLaunch`; throws to fail the
 * launch closed). One call per site, so no site can wire one without the other. Here, not in agent-isolation/, so the sites gain no import edge.
 */
export async function prepareAgentLaunchAccess(
  owner: OverdeckMcpLaunchOwner,
): Promise<Awaited<ReturnType<typeof prepareClaudeOverdeckMcp>> & { isolation?: LaunchIsolation; guardedRoots?: GuardedRoot[] }> {
  // PAN-5754: a refused isolated launch mints no token at all, so every isolation check runs first.
  const checked = await checkIsolatedLaunch(owner);
  const members = await memberLaunchFields(owner, Boolean(checked)); // PAN-6944: refuses before any token too
  if (!checked) {
    // PAN-6162 D-8: no exit hook exists, so the isolation block is removed at the next
    // non-isolated launch in this workspace instead, unless an isolated agent still runs there.
    const cleared = await clearSandboxMountPointExclude(owner.cwd);
    if (cleared.warning) console.warn(`[agent-isolation] sandbox mount-point exclude not cleared for ${owner.agentId}: ${cleared.warning}`);
  }
  // PAN-8187: a project or pack MCP server runs outside the sandbox, so a managed bot gets Overdeck's own server only.
  const mcp = checked?.managedBot ? await prepareManagedBotMcp(owner) : await prepareClaudeOverdeckMcp(owner);
  return { ...mcp, ...members, ...(checked ? await finishIsolatedLaunch(checked) : {}) };
}
