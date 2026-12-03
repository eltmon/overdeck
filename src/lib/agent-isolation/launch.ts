/**
 * PAN-5754 WI-6: everything one isolated launch needs before its launcher script is written.
 *
 * `prepareAgentIsolation(owner)` returns `{}` for an operator conversation, the Flywheel, or
 * when `agents.isolation.enabled` is false. Otherwise it fails closed (D-12, NFR-2): a missing
 * sandbox prerequisite or a failed token mint throws, and the caller's spawn fails with it.
 */
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import type { YamlConfig } from '../config-yaml/schema.js';
import { normalizeAgentId } from '../agents/identity.js';
import { ensureIsolationToken } from '../mcp/agent-token.js';
import type { OverdeckMcpLaunchOwner } from '../mcp/agent-injection.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { writeIsolationFiles } from './claude-settings.js';
import { isAgentIsolationActive } from './config.js';
import type { LaunchIsolation } from './launcher-lines.js';
import { agentApiSocketPath, isolationRootsDir, OVERDECK_AGENT_TOKEN_FILE, OVERDECK_DASHBOARD_SOCKET, OVERDECK_ISOLATED } from './paths.js';
import { buildIsolationPolicy } from './policy.js';
import { resolveIsolationPolicyInput } from './policy-input.js';

/** Claude Code's sandbox needs both on Linux (D-12). */
export const CLAUDE_SANDBOX_PREREQUISITES = ['bwrap', 'socat'] as const;

export interface AgentIsolationDeps {
  platform?: NodeJS.Platform;
  /** Resolves a binary on PATH, or null. */
  which?: (binary: string) => Promise<string | null>;
  /** The global config layer; defaults to ~/.overdeck/config.yaml. */
  config?: YamlConfig | null;
}

async function whichOnPath(binary: string): Promise<string | null> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** The binaries Claude Code's sandbox needs that are missing (always `[]` off Linux). */
export async function missingClaudeSandboxPrerequisites(deps: AgentIsolationDeps = {}): Promise<string[]> {
  if ((deps.platform ?? process.platform) !== 'linux') return [];
  const which = deps.which ?? whichOnPath;
  const found = await Promise.all(CLAUDE_SANDBOX_PREREQUISITES.map(async (binary) => ((await which(binary)) ? null : binary)));
  return found.filter((binary): binary is (typeof CLAUDE_SANDBOX_PREREQUISITES)[number] => binary !== null);
}

export function claudeSandboxUnavailableMessage(missing: readonly string[]): string {
  return `agent isolation: Claude Code sandbox unavailable (missing: ${missing.join(', ')}). `
    + 'Install with: sudo apt-get install bubblewrap socat, or set agents.isolation.enabled: false to run agents unisolated';
}

export async function prepareAgentIsolation(
  owner: OverdeckMcpLaunchOwner,
  deps: AgentIsolationDeps = {},
): Promise<{ isolation?: LaunchIsolation }> {
  if (!isAgentIsolationActive(owner.role, deps.config)) return {};

  const isClaudeCode = getHarnessBehavior(owner.harness).launchCommandKind === 'claude-code';
  if (isClaudeCode) {
    const missing = await missingClaudeSandboxPrerequisites(deps);
    if (missing.length > 0) throw new Error(claudeSandboxUnavailableMessage(missing));
  }

  const id = owner.agentKind === 'agent' ? normalizeAgentId(owner.agentId) : owner.agentId;
  const { tokenFile } = await ensureIsolationToken({ agentId: id, agentKind: owner.agentKind, role: owner.role });

  const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: owner.agentKind, id }, owner.cwd, deps.config));
  const settingsFile = isClaudeCode ? (await writeIsolationFiles({ kind: owner.agentKind, id }, policy)).settingsFile : undefined;

  return {
    isolation: {
      ...(settingsFile ? { settingsFile } : {}),
      env: {
        [OVERDECK_AGENT_TOKEN_FILE]: tokenFile,
        [OVERDECK_DASHBOARD_SOCKET]: agentApiSocketPath(),
        [OVERDECK_ISOLATED]: '1',
        NODE_USE_ENV_PROXY: '1',
      },
      unsetEnv: ['OVERDECK_INTERNAL_TOKEN'],
      mkdirs: policy.mkdirBeforeLaunch,
      rootFile: join(isolationRootsDir(), `${id}.json`),
    },
  };
}
