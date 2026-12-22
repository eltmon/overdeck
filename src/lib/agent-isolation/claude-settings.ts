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
import { NO_OVERDECK_SETTINGS, type OverdeckClaudeSettings } from './overdeck-settings.js';
import { PROJECT_CONFIG_NAMES, serializePolicy, type IsolationPolicy } from './policy.js';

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

/**
 * PAN-6284: `Edit` rules for `.claude` and `.mcp.json` in every directory below every writable root.
 * They bind the file tools, for paths that do not exist yet too. The Linux sandbox ignores patterns,
 * so Bash is held by the literal paths in `denyWrite` instead.
 */
function projectConfigRules(roots: readonly string[]): string[] {
  return roots.flatMap((root) => permissionRules('Edit', PROJECT_CONFIG_NAMES.map((name) => join(root, '**', name))));
}

export function renderIsolationClaudeSettings(
  policy: IsolationPolicy,
  guardHookPath: string,
  policyFile: string,
  /** What Overdeck itself keeps in project settings, which an isolated launch does not load. */
  overdeck: OverdeckClaudeSettings = NO_OVERDECK_SETTINGS,
): Record<string, unknown> {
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
      deny: [
        ...permissionRules('Read', policy.denyRead),
        ...permissionRules('Edit', policy.denyWrite),
        ...projectConfigRules(policy.allowWrite),
        ...overdeck.deny,
      ],
    },
    hooks: {
      ...overdeck.hooks,
      PreToolUse: [
        ...(overdeck.hooks.PreToolUse ?? []),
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

/** Write `file` (0600) through a temp file and a rename. */
export async function writeAtomic(file: string, content: string): Promise<void> {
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
  return `${Object.entries(vars).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join('')}${renderSandboxGitConfig()}`;
}

/** Git config the agent's sandboxed git always runs with: rerere off, so it never writes rr-cache. */
export const SANDBOX_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [['rerere.enabled', 'false']];

/**
 * Sets `SANDBOX_GIT_CONFIG` in the `GIT_CONFIG_COUNT` entries already in the environment (Claude Code
 * sets its own there): an entry for the same key gets the value, otherwise one is appended, so
 * sourcing it twice changes nothing.
 */
function renderSandboxGitConfig(): string {
  return SANDBOX_GIT_CONFIG.map(([key, value]) => [
    '__od_n=${GIT_CONFIG_COUNT:-0}; __od_i=0; __od_has=',
    // An entry already naming the key is overridden in place, so the value always wins.
    'while [ "$__od_i" -lt "$__od_n" ]; do eval "__od_k=\\${GIT_CONFIG_KEY_$__od_i}"; if [ "$__od_k" = ' + shellQuote(key) + ' ]; then export "GIT_CONFIG_VALUE_$__od_i=' + value + '"; __od_has=1; fi; __od_i=$((__od_i + 1)); done',
    '[ -n "$__od_has" ] || export "GIT_CONFIG_KEY_$__od_n=' + key + '" "GIT_CONFIG_VALUE_$__od_n=' + value + '" "GIT_CONFIG_COUNT=$((__od_n + 1))"',
    'unset __od_n __od_i __od_has __od_k',
  ].join('\n')).join('\n') + '\n';
}

/**
 * Write `claude-settings.json`, `policy.json` and `bash-env.sh` (0600) under
 * `<home>/isolation/<kind>/<id>/` (0700). The directory is read-only to the sandbox.
 */
export async function writeIsolationFiles(
  owner: { kind: AgentIsolationOwnerKind; id: string },
  policy: IsolationPolicy,
  bashEnv: Record<string, string> = {},
  overdeck: OverdeckClaudeSettings = NO_OVERDECK_SETTINGS,
): Promise<{ settingsFile: string; policyFile: string; bashEnvFile: string }> {
  if (!owner.id || owner.id === '.' || owner.id === '..' || /[/\\\0]/.test(owner.id)) {
    throw new Error(`agent isolation: invalid owner id ${JSON.stringify(owner.id)}`);
  }
  const dir = isolationOwnerDir(owner.kind, owner.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const policyFile = join(dir, 'policy.json');
  const settingsFile = join(dir, 'claude-settings.json');
  await writeAtomic(policyFile, serializePolicy(policy));
  const settings = renderIsolationClaudeSettings(policy, isolationGuardHookPath(), policyFile, overdeck);
  await writeAtomic(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  const bashEnvFile = join(dir, 'bash-env.sh');
  await writeAtomic(bashEnvFile, renderBashEnvFile(bashEnv));
  return { settingsFile, policyFile, bashEnvFile };
}
