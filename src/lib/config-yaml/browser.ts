import { isAbsolute } from 'node:path';
import type { BrowserIdentityMode, BrowserProfileScope } from '@overdeck/contracts';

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
  /** Profile new tabs use when no binding or scope rule chooses another (PAN-6044). */
  default_profile?: string;
  profile_scope?: 'shared' | 'project' | 'workspace';
  identity?: 'standard' | 'chrome';
}

export type BrowserEngineSetting = 'auto' | 'bundled' | 'external';

export interface NormalizedBrowserConfig {
  engine: BrowserEngineSetting;
  /** Absolute path of an external Chromium; `null` when unset. */
  executable: string | null;
  sandbox: boolean;
  maxTabs: number;
  memorySaver: { enabled: boolean; idleHours: number };
  /** A profile id; one that no longer exists falls back to `default` at resolution time. */
  defaultProfile: string;
  profileScope: BrowserProfileScope;
  identity: BrowserIdentityMode;
}

export const BROWSER_ENGINE_SETTINGS: readonly BrowserEngineSetting[] = ['auto', 'bundled', 'external'];
export const BROWSER_PROFILE_SCOPES: readonly BrowserProfileScope[] = ['shared', 'project', 'workspace'];
export const BROWSER_IDENTITY_MODES: readonly BrowserIdentityMode[] = ['standard', 'chrome'];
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
  defaultProfile: 'default',
  profileScope: 'shared',
  identity: 'standard',
};

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEngineSetting(value: unknown): value is BrowserEngineSetting {
  return (BROWSER_ENGINE_SETTINGS as readonly unknown[]).includes(value);
}

function isProfileScope(value: unknown): value is BrowserProfileScope {
  return (BROWSER_PROFILE_SCOPES as readonly unknown[]).includes(value);
}

function isIdentityMode(value: unknown): value is BrowserIdentityMode {
  return (BROWSER_IDENTITY_MODES as readonly unknown[]).includes(value);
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
  const next: NormalizedBrowserConfig = { ...current, memorySaver: { ...current.memorySaver } };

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
  const defaultProfile = block.default_profile;
  if (defaultProfile !== undefined) {
    if (typeof defaultProfile !== 'string' || defaultProfile.trim() === '') {
      throw new Error(`config.yaml: browser.default_profile must be a profile id (got: ${String(defaultProfile)})`);
    }
    next.defaultProfile = defaultProfile.trim();
  }
  const scope = block.profile_scope;
  if (scope !== undefined) {
    if (!isProfileScope(scope)) {
      throw new Error(`config.yaml: browser.profile_scope must be one of shared, project, workspace (got: ${String(scope)})`);
    }
    next.profileScope = scope;
  }
  const identity = block.identity;
  if (identity !== undefined) {
    if (!isIdentityMode(identity)) {
      throw new Error(`config.yaml: browser.identity must be one of standard, chrome (got: ${String(identity)})`);
    }
    next.identity = identity;
  }
  return next;
}
