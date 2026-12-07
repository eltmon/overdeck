/**
 * PAN-5754: the `agents.isolation` switch and the one isolated-role predicate.
 *
 * D-1: an isolated agent is a launch whose token role is neither `conversation`
 * nor `flywheel`. D-2: `agents.isolation.enabled` is read from the global
 * config.yaml only and defaults to true.
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { GLOBAL_CONFIG_PATH } from '../config-yaml/defaults.js';
import { loadGlobalConfig } from '../config-yaml/load.js';
import type { YamlConfig } from '../config-yaml/schema.js';
import { AGENT_ISOLATION_DEFAULT_ENABLED } from '../config-yaml/schema-agent-isolation.js';
import type { AgentTokenRole } from '../mcp/agent-token.js';
import { getOverdeckHome } from '../paths.js';

export interface ResolvedAgentIsolationConfig {
  enabled: boolean;
  allowDocker: boolean;
  allowWrite: string[];
}

function readBoolean(value: unknown, key: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new Error(`config.yaml: agents.isolation.${key} must be true or false (got: ${String(value)})`);
  }
  return value;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/**
 * True when an agent allowed to write `entry` could change what runs outside its sandbox: `entry`
 * is the Overdeck home or a directory above it, or lies in or under `<home>/bin` (hooks, the
 * managed socat) or `<home>/isolation` (settings, the sandbox binary links).
 */
function coversOverdeckHome(entry: string, overdeckHome: string): boolean {
  const path = resolve(entry);
  const home = resolve(overdeckHome);
  const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
  return within(home, path) || within(path, join(home, 'bin')) || within(path, join(home, 'isolation'));
}

/**
 * Why `entry` would be dropped from `allow_write`, or null when it is kept. The message is the launcher's
 * warning text; the settings door (PAN-6196) returns it as a 400 reason.
 */
export function allowWriteEntryProblem(entry: string, overdeckHome: string = getOverdeckHome()): string | null {
  const expanded = expandHome(entry);
  if (!isAbsolute(expanded)) {
    return `[overdeck] agents.isolation.allow_write: ignoring relative path '${entry}' (use an absolute or ~/ path)`;
  }
  if (coversOverdeckHome(expanded, overdeckHome)) {
    return `[overdeck] agents.isolation.allow_write: ignoring '${entry}': it would let isolated agents change Overdeck's own files in ${overdeckHome}`;
  }
  return null;
}

/**
 * Resolve `agents.isolation` from a raw config layer (the global config.yaml by default).
 * A non-boolean switch or a non-list `allow_write` throws: a malformed security switch
 * never silently turns isolation off. A relative `allow_write` entry, and one that would let an
 * agent change Overdeck's own files (`coversOverdeckHome`), is dropped with a warning.
 */
export function readAgentIsolationConfig(
  config: YamlConfig | null = loadGlobalConfig(),
  warn: (message: string) => void = (message) => console.warn(message),
): ResolvedAgentIsolationConfig {
  const raw: unknown = config?.agents?.isolation;
  if (raw === undefined || raw === null) return { enabled: AGENT_ISOLATION_DEFAULT_ENABLED, allowDocker: false, allowWrite: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config.yaml: agents.isolation must be a mapping');
  }
  const block = raw as Record<string, unknown>;
  const allowWriteRaw = block.allow_write ?? [];
  if (!Array.isArray(allowWriteRaw) || allowWriteRaw.some((entry) => typeof entry !== 'string')) {
    throw new Error('config.yaml: agents.isolation.allow_write must be a list of paths');
  }
  const allowWrite: string[] = [];
  for (const entry of allowWriteRaw as string[]) {
    const problem = allowWriteEntryProblem(entry);
    if (problem) warn(problem);
    else allowWrite.push(expandHome(entry));
  }
  return {
    enabled: readBoolean(block.enabled, 'enabled', AGENT_ISOLATION_DEFAULT_ENABLED),
    allowDocker: readBoolean(block.allow_docker, 'allow_docker', false),
    allowWrite,
  };
}

/** D-1: the one predicate. Operator conversations and the Flywheel keep the operator credential. */
export function isIsolatedTokenRole(role: AgentTokenRole): boolean {
  return role !== 'conversation' && role !== 'flywheel';
}

/**
 * Whether a credential speaks for an isolated agent, independent of whether isolation is
 * currently switched on: a `token` credential with a non-empty `agentId`, an `agentKind` of
 * `agent` or `conversation`, and a `role` that is either absent or isolated (`isIsolatedTokenRole`).
 */
export function isIsolatedAgentCredential(credential: {
  kind?: string;
  agentId?: string;
  agentKind?: string;
  role?: string;
}): boolean {
  if (credential.kind !== 'token' || !credential.agentId) return false;
  if (credential.agentKind !== 'agent' && credential.agentKind !== 'conversation') return false;
  if (credential.role !== undefined && !isIsolatedTokenRole(credential.role as AgentTokenRole)) return false;
  return true;
}

/** The config switch AND the role check. */
export function isAgentIsolationActive(
  role: AgentTokenRole,
  config: YamlConfig | null = loadGlobalConfig(),
): boolean {
  return isIsolatedTokenRole(role) && readAgentIsolationConfig(config).enabled;
}

let enabledCache: { mtimeMs: number | null; enabled: boolean } | null = null;
let enabledOverride: boolean | null = null;

/**
 * `agents.isolation.enabled` for per-request checks (the dashboard's Traefik trust, D-11):
 * re-read only when config.yaml's mtime changes. A malformed block counts as enabled, so a
 * broken file never silently restores the weaker trust.
 */
export function agentIsolationEnabled(): boolean {
  if (enabledOverride !== null) return enabledOverride;
  let mtimeMs: number | null;
  try {
    mtimeMs = statSync(GLOBAL_CONFIG_PATH).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  if (enabledCache?.mtimeMs === mtimeMs) return enabledCache.enabled;
  let enabled: boolean;
  try {
    enabled = readAgentIsolationConfig().enabled;
  } catch {
    enabled = true;
  }
  enabledCache = { mtimeMs, enabled };
  return enabled;
}

/** Test hook: pin `agentIsolationEnabled()`; `null` restores the config read. */
export function _setAgentIsolationEnabledForTests(value: boolean | null): void {
  enabledOverride = value;
  enabledCache = null;
}
