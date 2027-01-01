/**
 * PAN-5754 WI-6: everything one isolated launch needs before its launcher script is written.
 *
 * `prepareAgentIsolation(owner)` returns `{}` for an operator conversation, the Flywheel, or
 * when `agents.isolation.enabled` is false. Otherwise it fails closed (D-12, NFR-2): a missing
 * sandbox prerequisite or a failed token mint throws, and the caller's spawn fails with it.
 * `checkIsolatedLaunch` runs every step that can refuse the launch before `finishIsolatedLaunch`
 * mints anything; `prepareAgentLaunchAccess` runs the check before the MCP token too. A Claude
 * Code launch gets a PATH without agent-writable entries and with the sandbox binaries first
 * (`prerequisites.ts`). PAN-6162: a Claude Code launch also hides bubblewrap's mount-point
 * placeholders from git (`mount-point-exclude.ts`).
 *
 * PAN-8187: a session that works on a job of a managed bot is isolated whatever its role and the switch
 * say, with the stricter `buildDelegatedIsolationPolicy`. A harness without an OS sandbox cannot hold it,
 * so that launch is refused. Its job stays `read-only` until the settings are written.
 *
 * PAN-8213: while a vendor has one writer, a worker without an OS sandbox is refused here too, and an isolated
 * launch cannot read the files that hold a sign-in there (`fleet/owner-restrict.ts`).
 *
 * A managed bot gets the instructions and notes of its bot here (PAN-8189), at every launch again.
 */
import { join } from 'node:path';

import type { YamlConfig } from '../config-yaml/schema.js';
import type { AgentTokenRole } from '../mcp/agent-token.js';
import { type LaunchRestriction, requireBoundary, restrictOwner } from '../fleet/owner-restrict.js';
import type { RuntimeName } from '../runtimes/types.js';
import { normalizeAgentId } from '../agents/identity.js';
import { ensureIsolationToken } from '../mcp/agent-token.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { writeIsolationFiles } from './claude-settings.js';
import { isAgentIsolationActive } from './config.js';
import { isolationSettingsArg, type LaunchIsolation } from './launcher-lines.js';
import { overdeckEnvSettings } from '../env-loader.js';
import { confirmManagedBotBoundary } from '../overdeck/managed-bot-authority-records.js';
import { writeManagedBotLaunchContext } from '../overdeck/managed-bot-context.js';
import { managedBotJobOfSession } from '../overdeck/managed-bot-runner.js';
import { workspaceEnvForLaunch } from '../workspace-env.js';
import { agentCacheEnv } from './cache-env.js';
import { assertSharedGitDirsSafe } from './commondir-check.js';
import { clearSandboxMountPointExclude, ensureSandboxMountPointExclude } from './mount-point-exclude.js';
import { agentApiSocketPath, agentCacheDir, isolationOwnerDir, isolationRootsDir, OVERDECK_AGENT_TOKEN_FILE, OVERDECK_DASHBOARD_SOCKET, OVERDECK_ISOLATED } from './paths.js';
import { overdeckClaudeSettings } from './overdeck-settings.js';
import { buildDelegatedIsolationPolicy, buildIsolationPolicy, type IsolationPolicy } from './policy.js';
import { resolveIsolationPolicyInput } from './policy-input.js';
import { writeProjectInstructions } from './project-instructions.js';
import { claudeSandboxUnavailableMessage, ISOLATION_ESCAPE_HATCH, realWritableRoots, sandboxFinder, sandboxPathEntries, type SandboxPrerequisiteDeps } from './prerequisites.js';

/**
 * The launch an isolation is prepared for: the fields of `OverdeckMcpLaunchOwner` it reads.
 * Declared here, not imported, so the runtime modules that use this file gain no import edge
 * to `mcp/agent-injection.ts` (lint:circular).
 */
export interface IsolationLaunchOwner {
  agentId: string;
  agentKind: 'agent' | 'conversation';
  role: AgentTokenRole;
  harness: RuntimeName;
  cwd: string;
}

export interface AgentIsolationDeps extends SandboxPrerequisiteDeps {
  /** The global config layer; defaults to ~/.overdeck/config.yaml. */
  config?: YamlConfig | null;
}

/** What `checkIsolatedLaunch` settled; `finishIsolatedLaunch` mints and writes from it. */
export interface CheckedIsolatedLaunch {
  owner: IsolationLaunchOwner;
  id: string;
  isClaudeCode: boolean;
  policy: IsolationPolicy;
  /** The Node that runs the write guard; empty for a harness without it. */
  guardNode: string;
  pathPrepend: string[];
  pathFilterRoots: string[];
  /** PAN-6162: carried through to `ensureSandboxMountPointExclude`, so an injected test platform governs it too. */
  platform: NodeJS.Platform;
  /** PAN-8187: it works on a job of a managed bot. */
  managedBot: boolean;
  /** PAN-8213: what it goes without, because other agents own it; null while no vendor has an owner. */
  restriction: LaunchRestriction | null;
}

/**
 * Every step of an isolated launch that can refuse it, and none that mints a credential: the role
 * and switch, the shared git dir, the policy, the sandbox binaries and their PATH directories.
 * Null when the launch is not isolated.
 */
export async function checkIsolatedLaunch(
  owner: IsolationLaunchOwner,
  deps: AgentIsolationDeps = {},
): Promise<CheckedIsolatedLaunch | null> {
  const id = owner.agentKind === 'agent' ? normalizeAgentId(owner.agentId) : owner.agentId;
  const managedBot = managedBotJobOfSession(owner.agentKind, id) !== null;
  const isolated = managedBot || isAgentIsolationActive(owner.role, deps.config);
  if (owner.role === 'worker') requireBoundary(owner.harness, isolated);
  if (!isolated) return null;

  const behavior = getHarnessBehavior(owner.harness);
  const isClaudeCode = behavior.launchCommandKind === 'claude-code';
  if (managedBot && !(isClaudeCode && behavior.capabilities.agentIsolation === 'os-sandbox')) {
    throw new Error(`managed bot: ${owner.harness} has no sandbox that Overdeck can set up, so it cannot work on a bot's job. Choose Claude Code for this bot.`);
  }
  const platform = deps.platform ?? process.platform;
  // A commondir that is not Overdeck's placeholder fails closed, before any token is minted.
  await assertSharedGitDirsSafe(owner.cwd);
  const restriction = await restrictOwner();
  const found = await resolveIsolationPolicyInput({ kind: owner.agentKind, id }, owner.cwd, deps.config);
  const input = restriction ? { ...found, homeSecretPaths: [...found.homeSecretPaths, ...await restriction.files(owner.cwd)] } : found;
  const policy = managedBot ? buildDelegatedIsolationPolicy(input) : buildIsolationPolicy(input);
  if (!isClaudeCode) return { owner, id, isClaudeCode, policy, guardNode: '', pathPrepend: [], pathFilterRoots: [], platform, managedBot, restriction };

  // The sandbox binaries, and the directories that put them first on PATH, come only from where
  // the agent cannot write; any failure here refuses the launch before a token exists.
  const binaries = await sandboxFinder()({ install: true, writableRoots: policy.allowWrite }, deps);
  if (binaries.missing.length > 0) throw new Error(claudeSandboxUnavailableMessage(binaries));
  const pathPrepend = await sandboxPathEntries(binaries, join(isolationOwnerDir(owner.agentKind, id), 'sandbox-bin'), policy.allowWrite);
  if ('refused' in binaries.guardNode) {
    throw new Error(`agent isolation: no usable Node.js for the write guard (${binaries.guardNode.refused}); launch refused, ${ISOLATION_ESCAPE_HATCH}`);
  }
  return { owner, id, isClaudeCode, policy, guardNode: binaries.guardNode.path, pathPrepend, pathFilterRoots: await realWritableRoots(policy.allowWrite), platform, managedBot, restriction };
}

/** Mint the isolation token and write the settings for a launch `checkIsolatedLaunch` accepted. */
export async function finishIsolatedLaunch(checked: CheckedIsolatedLaunch): Promise<{ isolation: LaunchIsolation }> {
  const { owner, id, isClaudeCode, policy, guardNode, pathPrepend, pathFilterRoots, platform, managedBot, restriction } = checked;
  const { tokenFile } = await ensureIsolationToken({ agentId: id, agentKind: owner.agentKind, role: owner.role });

  // The private cache variables reach only sandboxed Bash (CLAUDE_ENV_FILE): an MCP server or hook
  // runs outside the sandbox and must keep using the shared caches the agent cannot write. So does
  // the opted-in workspace .env, which the agent can write: the launcher never exports it here.
  const workspaceEnv = workspaceEnvForLaunch(owner.cwd);
  const written = isClaudeCode
    ? await writeIsolationFiles({ kind: owner.agentKind, id }, policy, guardNode, {
      ...(restriction?.withoutCredentials(workspaceEnv) ?? workspaceEnv),
      ...agentCacheEnv(agentCacheDir(owner.agentKind, id)),
    }, await overdeckClaudeSettings(owner.cwd), await overdeckEnvSettings())
    : undefined;
  // PAN-6284: no project settings source, so Claude Code reads no project CLAUDE.md either.
  const projectInstructionsFile = isClaudeCode
    ? await writeProjectInstructions(owner.cwd, isolationOwnerDir(owner.agentKind, id))
    : undefined;

  // PAN-6162: hide the sandbox's mount-point files from git (forwarded pan done / sync-main run git
  // on the host while a sandbox command is open). Hygiene only: a failure warns and the launch continues.
  if (isClaudeCode) {
    const excluded = await ensureSandboxMountPointExclude(owner.cwd, policy.denyWrite, platform);
    if (excluded.warning) console.warn(`[agent-isolation] sandbox mount points not hidden from git for ${id}: ${excluded.warning}`);
  } else {
    const cleared = await clearSandboxMountPointExclude(owner.cwd);
    if (cleared.warning) console.warn(`[agent-isolation] sandbox mount-point exclude not cleared for ${id}: ${cleared.warning}`);
  }

  const managedBotContext = managedBot ? await writeManagedBotLaunchContext({ kind: owner.agentKind, id }, Date.now()) : null;
  const settingsFile = written?.settingsFile;
  const command = { ...(settingsFile ? { settingsFile } : {}), ...(policy.builtInTools ? { builtInTools: policy.builtInTools } : {}) };
  if (managedBot) {
    // The boundary counts only when the command that starts the session carries the settings and the tool list.
    if (!/ --settings .* --tools=/.test(isolationSettingsArg(command))) throw new Error('managed bot: the launch command would not limit the tools of the session, so it is refused');
    confirmManagedBotBoundary({ kind: owner.agentKind, id });
  }

  return {
    isolation: {
      ...command,
      ...(projectInstructionsFile ? { projectInstructionsFile } : {}),
      ...(managedBotContext ? { managedBotContext } : {}),
      env: {
        [OVERDECK_AGENT_TOKEN_FILE]: tokenFile,
        [OVERDECK_DASHBOARD_SOCKET]: agentApiSocketPath(),
        [OVERDECK_ISOLATED]: '1',
        NODE_USE_ENV_PROXY: '1',
        ...(written ? { CLAUDE_ENV_FILE: written.bashEnvFile } : {}),
      },
      // The events token opens the event stream for whoever holds it (PAN-7023).
      unsetEnv: ['OVERDECK_INTERNAL_TOKEN', 'OVERDECK_EVENTS_TOKEN'],
      ...(isClaudeCode ? { pathFilterRoots } : {}),
      ...(pathPrepend.length > 0 ? { pathPrepend } : {}),
      mkdirs: policy.mkdirBeforeLaunch,
      ...(isClaudeCode ? { touchFiles: policy.createBeforeLaunch } : {}),
      rootFile: join(isolationRootsDir(), `${id}.json`),
    },
  };
}

/** `checkIsolatedLaunch` then `finishIsolatedLaunch`; `{}` when the launch is not isolated. */
export async function prepareAgentIsolation(
  owner: IsolationLaunchOwner,
  deps: AgentIsolationDeps = {},
): Promise<{ isolation?: LaunchIsolation }> {
  const checked = await checkIsolatedLaunch(owner, deps);
  if (!checked) {
    // PAN-6162 D-8: no exit hook exists, so the isolation block is removed at the next
    // non-isolated launch in this workspace instead, unless an isolated agent still runs there.
    const cleared = await clearSandboxMountPointExclude(owner.cwd);
    if (cleared.warning) console.warn(`[agent-isolation] sandbox mount-point exclude not cleared for ${owner.agentId}: ${cleared.warning}`);
    return {};
  }
  return finishIsolatedLaunch(checked);
}
