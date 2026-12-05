/**
 * PAN-5754 WI-6: everything one isolated launch needs before its launcher script is written.
 *
 * `prepareAgentIsolation(owner)` returns `{}` for an operator conversation, the Flywheel, or
 * when `agents.isolation.enabled` is false. Otherwise it fails closed (D-12, NFR-2): a missing
 * sandbox prerequisite or a failed token mint throws, and the caller's spawn fails with it.
 * A Claude Code launch gets the sandbox binaries it may use at the front of PATH (`prerequisites.ts`).
 */
import { join } from 'node:path';

import type { YamlConfig } from '../config-yaml/schema.js';
import type { AgentTokenRole } from '../mcp/agent-token.js';
import type { RuntimeName } from '../runtimes/types.js';
import { normalizeAgentId } from '../agents/identity.js';
import { ensureIsolationToken } from '../mcp/agent-token.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { writeIsolationFiles } from './claude-settings.js';
import { isAgentIsolationActive } from './config.js';
import type { LaunchIsolation } from './launcher-lines.js';
import { agentCacheEnv } from './cache-env.js';
import { assertSharedGitDirsSafe } from './commondir-check.js';
import { agentApiSocketPath, agentCacheDir, isolationOwnerDir, isolationRootsDir, OVERDECK_AGENT_TOKEN_FILE, OVERDECK_DASHBOARD_SOCKET, OVERDECK_ISOLATED } from './paths.js';
import { buildIsolationPolicy } from './policy.js';
import { resolveIsolationPolicyInput } from './policy-input.js';
import { claudeSandboxUnavailableMessage, findClaudeSandboxBinaries, sandboxPathEntries, type SandboxPrerequisiteDeps } from './prerequisites.js';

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

export async function prepareAgentIsolation(
  owner: IsolationLaunchOwner,
  deps: AgentIsolationDeps = {},
): Promise<{ isolation?: LaunchIsolation }> {
  if (!isAgentIsolationActive(owner.role, deps.config)) return {};

  const isClaudeCode = getHarnessBehavior(owner.harness).launchCommandKind === 'claude-code';
  const id = owner.agentKind === 'agent' ? normalizeAgentId(owner.agentId) : owner.agentId;
  // A commondir that is not Overdeck's placeholder fails closed, before any token is minted
  // (prepareAgentLaunchAccess checks first too, ahead of the MCP token).
  await assertSharedGitDirsSafe(owner.cwd);
  const input = await resolveIsolationPolicyInput({ kind: owner.agentKind, id }, owner.cwd, deps.config);
  const policy = buildIsolationPolicy(input);
  // The sandbox binaries come from where the agent cannot write; refused, also before any mint.
  const binaries = isClaudeCode ? await findClaudeSandboxBinaries({ install: true, writableRoots: policy.allowWrite }, deps) : null;
  if (binaries && binaries.missing.length > 0) throw new Error(claudeSandboxUnavailableMessage(binaries));
  const { tokenFile } = await ensureIsolationToken({ agentId: id, agentKind: owner.agentKind, role: owner.role });

  // The private cache variables reach only sandboxed Bash (CLAUDE_ENV_FILE): an MCP server or hook
  // runs outside the sandbox and must keep using the shared caches the agent cannot write.
  const written = isClaudeCode
    ? await writeIsolationFiles({ kind: owner.agentKind, id }, policy, agentCacheEnv(agentCacheDir(owner.agentKind, id)))
    : undefined;
  const settingsFile = written?.settingsFile;
  const pathPrepend = binaries ? await sandboxPathEntries(binaries, join(isolationOwnerDir(owner.agentKind, id), 'sandbox-bin')) : [];

  return {
    isolation: {
      ...(settingsFile ? { settingsFile } : {}),
      env: {
        [OVERDECK_AGENT_TOKEN_FILE]: tokenFile,
        [OVERDECK_DASHBOARD_SOCKET]: agentApiSocketPath(),
        [OVERDECK_ISOLATED]: '1',
        NODE_USE_ENV_PROXY: '1',
        ...(written ? { CLAUDE_ENV_FILE: written.bashEnvFile } : {}),
      },
      unsetEnv: ['OVERDECK_INTERNAL_TOKEN'],
      ...(pathPrepend.length > 0 ? { pathPrepend } : {}),
      mkdirs: policy.mkdirBeforeLaunch,
      ...(isClaudeCode ? { touchFiles: policy.createBeforeLaunch } : {}),
      rootFile: join(isolationRootsDir(), `${id}.json`),
    },
  };
}

