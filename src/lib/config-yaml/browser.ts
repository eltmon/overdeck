import { isAbsolute } from 'node:path';

/**
 * Raw `browser:` block in ~/.overdeck/config.yaml (PAN-6037). Global layer only:
 * `stripProjectSecurity` drops it from project files, so a committed file can never
 * choose the executable the server spawns.
 */
export interface YamlBrowserConfig {
  engine?: 'auto' | 'bundled' | 'external';
  executable?: string;
  sandbox?: boolean;
  max_tabs?: number;
  memory_saver?: {
    enabled?: boolean;
    idle_hours?: number;
  };
  /** Agent browser control (PAN-6042 D-11). */
  agent_access?: {
    enabled?: boolean;
    /** Per-project overrides, keyed by project key. */
    projects?: Record<string, boolean>;
    private_network?: BrowserAgentPrivateNetworkSetting;
  };
}

/** Which private addresses agents may load (PAN-6042 D-8). */
export type BrowserAgentPrivateNetworkSetting = 'loopback' | 'all' | 'none';

export interface NormalizedBrowserAgentAccess {
  enabled: boolean;
  /** Whether config.yaml sets `enabled`; an unlocked managed-policy value applies only when it does not (D-12). */
  enabledSet: boolean;
  projects: Record<string, boolean>;
  privateNetwork: BrowserAgentPrivateNetworkSetting;
}

export type BrowserEngineSetting = 'auto' | 'bundled' | 'external';

export interface NormalizedBrowserConfig {
  engine: BrowserEngineSetting;
  /** Absolute path of an external Chromium; `null` when unset. */
  executable: string | null;
  sandbox: boolean;
  maxTabs: number;
  memorySaver: { enabled: boolean; idleHours: number };
  agentAccess: NormalizedBrowserAgentAccess;
}

export const BROWSER_ENGINE_SETTINGS: readonly BrowserEngineSetting[] = ['auto', 'bundled', 'external'];
export const BROWSER_AGENT_PRIVATE_NETWORK_SETTINGS: readonly BrowserAgentPrivateNetworkSetting[] = ['loopback', 'all', 'none'];
export const BROWSER_MAX_TABS_MIN = 1;
export const BROWSER_MAX_TABS_MAX = 64;
/** Whole awake hours, the range of Orca's Memory Saver setting. */
export const BROWSER_IDLE_HOURS_MIN = 1;
export const BROWSER_IDLE_HOURS_MAX = 168;

export const DEFAULT_NORMALIZED_BROWSER: NormalizedBrowserConfig = {
  engine: 'auto',
  executable: null,
  sandbox: true,
  maxTabs: 32,
  memorySaver: { enabled: true, idleHours: 4 },
  agentAccess: { enabled: true, enabledSet: false, projects: {}, privateNetwork: 'loopback' },
};

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEngineSetting(value: unknown): value is BrowserEngineSetting {
  return (BROWSER_ENGINE_SETTINGS as readonly unknown[]).includes(value);
}

/**
 * Fold one layer's `browser:` block. Invalid values throw at load, like `computer_use:`;
 * `memory_saver.idle_hours` is rounded and clamped to 1-168 instead.
 */
export function normalizeBrowserConfig(
  raw: YamlBrowserConfig | null | undefined,
  current: NormalizedBrowserConfig,
): NormalizedBrowserConfig {
  if (raw === null || raw === undefined) return current;
  if (!isMapping(raw)) throw new Error('config.yaml: browser must be a mapping');
  const block: Record<string, unknown> = raw;
  const next: NormalizedBrowserConfig = {
    ...current,
    memorySaver: { ...current.memorySaver },
    agentAccess: { ...current.agentAccess, projects: { ...current.agentAccess.projects } },
  };

  const engine = block.engine;
  if (engine !== undefined) {
    if (!isEngineSetting(engine)) {
      throw new Error(`config.yaml: browser.engine must be one of auto, bundled, external (got: ${String(engine)})`);
    }
    next.engine = engine;
  }
  const executable = block.executable;
  if (executable !== undefined) {
    if (typeof executable !== 'string' || !isAbsolute(executable)) {
      throw new Error(`config.yaml: browser.executable must be an absolute path (got: ${String(executable)})`);
    }
    next.executable = executable;
  }
  const sandbox = block.sandbox;
  if (sandbox !== undefined) {
    if (typeof sandbox !== 'boolean') {
      throw new Error(`config.yaml: browser.sandbox must be true or false (got: ${String(sandbox)})`);
    }
    next.sandbox = sandbox;
  }
  const value = block.max_tabs;
  if (value !== undefined) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < BROWSER_MAX_TABS_MIN || value > BROWSER_MAX_TABS_MAX) {
      throw new Error(
        `config.yaml: browser.max_tabs must be a whole number from ${BROWSER_MAX_TABS_MIN} to ${BROWSER_MAX_TABS_MAX} (got: ${String(value)})`,
      );
    }
    next.maxTabs = value;
  }
  const saver = block.memory_saver;
  if (saver !== undefined) {
    if (!isMapping(saver)) throw new Error('config.yaml: browser.memory_saver must be a mapping');
    if (saver.enabled !== undefined) {
      if (typeof saver.enabled !== 'boolean') {
        throw new Error(`config.yaml: browser.memory_saver.enabled must be true or false (got: ${String(saver.enabled)})`);
      }
      next.memorySaver.enabled = saver.enabled;
    }
    if (saver.idle_hours !== undefined) {
      const hours = saver.idle_hours;
      if (typeof hours !== 'number' || !Number.isFinite(hours)) {
        throw new Error(`config.yaml: browser.memory_saver.idle_hours must be a number of hours (got: ${String(hours)})`);
      }
      next.memorySaver.idleHours = Math.min(BROWSER_IDLE_HOURS_MAX, Math.max(BROWSER_IDLE_HOURS_MIN, Math.round(hours)));
    }
  }
  const access = block.agent_access;
  if (access !== undefined) normalizeAgentAccess(access, next.agentAccess);
  return next;
}

function normalizeAgentAccess(access: unknown, next: NormalizedBrowserAgentAccess): void {
  if (!isMapping(access)) throw new Error('config.yaml: browser.agent_access must be a mapping');
  if (access.enabled !== undefined) {
    if (typeof access.enabled !== 'boolean') {
      throw new Error(`config.yaml: browser.agent_access.enabled must be true or false (got: ${String(access.enabled)})`);
    }
    next.enabled = access.enabled;
    next.enabledSet = true;
  }
  if (access.projects !== undefined) {
    if (!isMapping(access.projects)) throw new Error('config.yaml: browser.agent_access.projects must be a mapping');
    for (const [project, value] of Object.entries(access.projects)) {
      if (typeof value !== 'boolean') {
        throw new Error(`config.yaml: browser.agent_access.projects.${project} must be true or false (got: ${String(value)})`);
      }
      next.projects[project] = value;
    }
  }
  const network = access.private_network;
  if (network !== undefined) {
    if (!(BROWSER_AGENT_PRIVATE_NETWORK_SETTINGS as readonly unknown[]).includes(network)) {
      throw new Error(
        `config.yaml: browser.agent_access.private_network must be one of loopback, all, none (got: ${String(network)})`,
      );
    }
    next.privateNetwork = network as BrowserAgentPrivateNetworkSetting;
  }
}
