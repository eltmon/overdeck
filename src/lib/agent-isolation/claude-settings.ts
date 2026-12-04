/**
 * PAN-5754 WI-4: render an isolation policy as the Claude Code settings file an isolated
 * launch passes with `--settings`, and write it with the guard hook's policy file.
 *
 * Permission rules use the `//<abs>` form: a single leading `/` is relative to the
 * settings file and silently matches nothing (P17). Each path gets a bare rule (a file)
 * and a `/**` rule (a directory's contents), so the renderer never guesses which it is.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { isolationOwnerDir, type AgentIsolationOwnerKind } from './paths.js';
import { serializePolicy, type IsolationPolicy } from './policy.js';

export const ISOLATION_GUARD_HOOK = 'agent-isolation-guard';
export const ISOLATION_POLICY_ENV = 'OVERDECK_ISOLATION_POLICY';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function permissionRules(tool: 'Read' | 'Edit', paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    const abs = `/${path.replace(/\/+$/, '')}`;
    return [`${tool}(${abs})`, `${tool}(${abs}/**)`];
  });
}

export function renderIsolationClaudeSettings(policy: IsolationPolicy, guardHookPath: string, policyFile: string): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowAllUnixSockets: policy.allowAllUnixSockets, allowedDomains: ['*'] },
      filesystem: {
        denyRead: policy.denyRead,
        allowRead: policy.allowRead,
        allowWrite: policy.allowWrite,
        denyWrite: policy.denyWrite,
      },
    },
    permissions: {
      deny: [...permissionRules('Read', policy.denyRead), ...permissionRules('Edit', policy.denyWrite)],
    },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Edit|Write|MultiEdit|NotebookEdit',
          hooks: [{ type: 'command', command: `${ISOLATION_POLICY_ENV}=${shellQuote(policyFile)} ${shellQuote(guardHookPath)}` }],
        },
      ],
    },
  };
}

/** `<home>/bin/agent-isolation-guard`, installed by `pan sync` from `sync-sources/hooks/`. */
export function isolationGuardHookPath(): string {
  return join(getOverdeckHome(), 'bin', ISOLATION_GUARD_HOOK);
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/**
 * The `CLAUDE_ENV_FILE` script: Claude Code sources it before each Bash command, which runs in the
 * sandbox. Hooks and MCP servers, which run outside it, never see these variables (P29).
 */
export function renderBashEnvFile(vars: Record<string, string>): string {
  return Object.entries(vars).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join('');
}

/**
 * Write `claude-settings.json`, `policy.json` and `bash-env.sh` (0600) under
 * `<home>/isolation/<kind>/<id>/` (0700). The directory is read-only to the sandbox.
 */
export async function writeIsolationFiles(
  owner: { kind: AgentIsolationOwnerKind; id: string },
  policy: IsolationPolicy,
  bashEnv: Record<string, string> = {},
): Promise<{ settingsFile: string; policyFile: string; bashEnvFile: string }> {
  if (!owner.id || owner.id === '.' || owner.id === '..' || /[/\\\0]/.test(owner.id)) {
    throw new Error(`agent isolation: invalid owner id ${JSON.stringify(owner.id)}`);
  }
  const dir = isolationOwnerDir(owner.kind, owner.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const policyFile = join(dir, 'policy.json');
  const settingsFile = join(dir, 'claude-settings.json');
  await writeAtomic(policyFile, serializePolicy(policy));
  const settings = renderIsolationClaudeSettings(policy, isolationGuardHookPath(), policyFile);
  await writeAtomic(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  const bashEnvFile = join(dir, 'bash-env.sh');
  await writeAtomic(bashEnvFile, renderBashEnvFile(bashEnv));
  return { settingsFile, policyFile, bashEnvFile };
}
