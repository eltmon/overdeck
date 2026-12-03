/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `loadConfigSync` (async: `loadConfig`): 14 sites in cli/commands/issues.ts, cli/commands/start.ts,
 *   cli/commands/triage.ts, dashboard/server/routes/misc/trackers.ts, dashboard/server/routes/workspaces.ts,
 *   lib/cloister/work-agent-prompt.ts, lib/config.ts, lib/smee.ts, lib/traefik.ts.
 * Long lists name files under src/; `node scripts/audit-effect-boundary.mjs --json --usage` has the lines.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { promises as fs } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { parse, stringify } from '@iarna/toml';
import { CONFIG_FILE } from './paths.js';
import { loadConfigSync as loadYamlConfigSync } from './config-yaml.js';
import type { TrackerType } from './tracker/interface.js';

// Individual tracker configuration
export interface LinearConfig {
  type: 'linear';
  api_key_env?: string;  // Env var name for API key (default: LINEAR_API_KEY)
  team?: string;         // Default team prefix (e.g., 'MIN')
}

export interface GitHubConfig {
  type: 'github';
  token_env?: string;    // Env var name for token (default: GITHUB_TOKEN)
  owner: string;         // Repository owner
  repo: string;          // Repository name
}

export interface GitLabConfig {
  type: 'gitlab';
  token_env?: string;    // Env var name for token (default: GITLAB_TOKEN)
  project_id: string;    // GitLab project ID
}

export interface RallyConfig {
  type: 'rally';
  api_key_env?: string;  // Env var name for API key (default: RALLY_API_KEY)
  server?: string;       // Rally server URL (default: rally1.rallydev.com)
  workspace?: string;    // Rally workspace OID (e.g., "/workspace/12345")
  project?: string;      // Rally project OID (e.g., "/project/67890")
}

/** Optional global Jira entry (D-21); Jira is configured per project. */
export interface JiraTrackersConfig {
  type: 'jira';
  site?: string;         // Default Jira site URL
}

export type TrackerConfigItem = LinearConfig | GitHubConfig | GitLabConfig | RallyConfig | JiraTrackersConfig;

export interface TrackersConfig {
  primary: TrackerType;
  secondary?: TrackerType;
  linear?: LinearConfig;
  github?: GitHubConfig;
  gitlab?: GitLabConfig;
  rally?: RallyConfig;
  jira?: JiraTrackersConfig;
}

export interface RemoteFlyConfig {
  /** Fly.io app name for workspace machines */
  app?: string;
  /** Fly.io org slug */
  org?: string;
  /** Default region (e.g. 'iad') */
  region?: string;
  /** Machine size (e.g. 'shared-cpu-2x') */
  vm_size?: string;
  /** Memory in MB */
  vm_memory?: number;
  /** Docker image for workspace machines */
  image?: string;
  /** Stop machine when agent is idle */
  auto_stop?: boolean;
  /** Seconds of inactivity before stop */
  auto_stop_timeout?: number;
  /** Env var name for API token (default: FLY_API_TOKEN) */
  api_token_env?: string;
  /** Minutes a Fly machine may run with no active linked conversation before home destroys it (default 30, 0 disables; PAN-4652) */
  machine_idle_minutes?: number;
  /** Compute price overrides for the Fly price table (PAN-5841). */
  pricing?: RemoteFlyPricingConfig;
}

/** `[remote.fly.pricing]` in config.toml (PAN-5841). Invalid entries are ignored with a warning, never thrown. */
export interface RemoteFlyPricingConfig {
  presets?: Array<{ cpu_kind?: unknown; cpus?: unknown; memory_mb?: unknown; monthly_usd?: unknown }>;
  additional_ram_gb_month_usd?: number;
  rootfs_gb_month_usd?: number;
  rootfs_gb?: number;
  region_multipliers?: Record<string, number>;
}

/** `[remote.sprites]` in config.toml (PAN-5838). */
export interface RemoteSpritesConfig {
  /** Sprites organization slug (default 'personal'). */
  org?: string;
  /** Env var holding a Sprites API token (default SPRITE_TOKEN). */
  api_token_env?: string;
  /** Minutes a linked Sprite may sit with no active conversation before home destroys it (default 30, 0 disables). */
  machine_idle_minutes?: number;
  /** Sprites API base URL (default https://api.sprites.dev). */
  api_url?: string;
}

export interface RemoteConfig {
  /** Enable remote workspace support */
  enabled: boolean;
  /** Remote provider type */
  provider?: 'fly';
  /** Default location for new workspaces */
  default_location?: 'local' | 'remote';
  /**
   * Overflow scale-out (PAN-1676): when starting a FRESH issue and the local
   * work pool is at max_work_agents, route the spawn to a remote (fly.io)
   * machine instead. Explicit --local/--remote flags always win.
   */
  overflow_to_remote?: boolean;
  /** Auto-hibernate idle workspaces after N minutes (0 = disabled) */
  auto_hibernate_minutes?: number;
  /** Durability/resiliency tier for remote work agents */
  resiliency_tier?: 'ephemeral' | 'durable';
  /** Maximum concurrent remote work agents (0 = unlimited) */
  max_concurrent_agents?: number;
  /** Auto may create a Fly machine for a conversation when no machine fits (PAN-4743, epic D-19). Default false. */
  auto_fly?: boolean;
  /** Fly.io specific configuration */
  fly?: RemoteFlyConfig;
  /** Fly Sprites specific configuration (PAN-5838) */
  sprites?: RemoteSpritesConfig;
}

export interface ShadowConfig {
  enabled: boolean;
  trackers: {
    linear: boolean;
    github: boolean;
    gitlab: boolean;
    rally: boolean;
  };
}

/**
 * Permission mode for spawned Claude Code agents.
 *
 * - `bypass`: pass `--permission-mode bypassPermissions` (the standalone
 *   `--dangerously-skip-permissions` flag was removed). Fully autonomous — no approval
 *   prompts. This is the value to set when you want dashboard-launched conversations
 *   and agents to never stop on a permission prompt. For the Codex harness it maps to
 *   Full Access (`approval_policy=never` + `sandbox_mode=danger-full-access`).
 * - `auto` (default): pass `--permission-mode default`. `auto` is Overdeck's internal mode
 *   name, NOT a Claude Code flag value — Claude Code accepts only
 *   acceptEdits/bypassPermissions/default/plan and rejects anything else. Under this mode
 *   Claude Code prompts as usual and Overdeck relies on the PermissionRequest/PreToolUse
 *   auto-approve hooks being installed on the machine to keep agents unblocked. Without
 *   those hooks, every tool call prompts.
 *
 * New installations default to `auto`; installations that existed before PAN-5151 were
 * pinned to `bypass` on upgrade.
 *
 * Override precedence (highest first): PAN_YOLO env var → `--yolo` CLI flag → this config
 * → 'auto' (DEFAULT_CONFIG.claude.permissionMode).
 *
 * The persisted setting lives in `~/.overdeck/config.yaml` under `claude.permissionMode`
 * (loaded by `config-yaml.ts` and surfaced through `loadConfig().config.claude`). The
 * type is exported here so other modules can reference it without pulling the whole
 * yaml-config layer.
 */
export type ClaudePermissionMode = 'bypass' | 'auto';

export interface ConversationsEnrichmentConfig {
  /** Model tier for quick (L1) enrichment. null = Haiku tier via model-fallback */
  quickModel: string | null;
  /** Model tier for deep (L2) enrichment. null = Sonnet tier via model-fallback */
  deepModel: string | null;
  /** Max concurrent enrichment workers */
  maxParallel: number;
  /** USD threshold: prompt user before spending more than this */
  costConfirmThreshold: number;
}

export interface ConversationsConfig {
  /** Directories to scan in --watched mode (default: ['~/Projects']) */
  watchDirs: string[];
  /** Max parallel scanner workers. null = auto from SystemCapabilities probe */
  scanMaxParallel: number | null;
  /** Enable vector embedding storage and semantic search (opt-in) */
  embeddings: boolean;
  /** Embedding provider: openai | voyage | ollama */
  embeddingProvider: 'openai' | 'voyage' | 'ollama';
  /** Embedding model name */
  embeddingModel: string;
  /** Automatically embed sessions after deep (L2+) enrichment */
  embeddingAutoOnDeep: boolean;
  enrichment: ConversationsEnrichmentConfig;
}

export interface OverdeckConfig {
  overdeck: {
    version: string;
  };
  sync: {
    backup_before_sync: boolean;
    /** PAN-5484: prunable sync backups kept after each `pan sync`. Integer ≥ 1; anything else → 10. */
    backup_keep?: number;
    auto_sync?: boolean;
    strategy?: 'symlink' | 'copy';
    /**
     * @deprecated PAN-1201 — the layered context model replaces devroot.
     * `pan sync` no longer distributes anything via `<devroot>/.claude/`;
     * a non-null value here only triggers a migration warning. Run
     * `pan context migrate`, then set this to null to silence it. The field
     * is removed in a future major.
     */
    devroot?: string | null;
  };
  /** Layered context distribution (PAN-1201). All layers default to on. */
  context?: {
    layers?: { global?: boolean; project?: boolean; workspace?: boolean };
  };
  trackers: TrackersConfig;
  dashboard: {
    port: number;
    api_port: number;
  };
  traefik: {
    enabled: boolean;
    dashboard_port?: number;
    domain?: string;
    dns_sync_method?: 'wsl2hosts' | 'hosts_file' | 'dnsmasq';
    /** Host IP Traefik publishes on (PAN-4299): 'loopback' (default) = 127.0.0.1, 'all' = 0.0.0.0. */
    bind?: 'loopback' | 'all';
  };
  remote?: RemoteConfig;
  shadow: ShadowConfig;
  conversations?: ConversationsConfig;
}

const DEFAULT_CONFIG: OverdeckConfig = {
  overdeck: {
    version: '1.0.0',
  },
  sync: {
    backup_before_sync: true,
    backup_keep: 10,
    auto_sync: false,
    strategy: 'symlink',
    // PAN-1201: devroot is deprecated; default off so fresh installs use the
    // layered context model and never see the migration warning.
    devroot: null,
  },
  trackers: {
    primary: 'linear',
    linear: {
      type: 'linear',
      api_key_env: 'LINEAR_API_KEY',
    },
  },
  dashboard: {
    port: 3010,
    api_port: 3011,
  },
  traefik: {
    enabled: false,
    dashboard_port: 8080,
    domain: 'overdeck.localhost',
  },
  remote: {
    enabled: false,
    resiliency_tier: 'ephemeral',
  },
  shadow: {
    enabled: false,
    trackers: {
      linear: false,
      github: false,
      gitlab: false,
      rally: false,
    },
  },
  conversations: {
    watchDirs: ['~/Projects'],
    scanMaxParallel: null,
    embeddings: false,
    embeddingProvider: 'openai',
    embeddingModel: 'text-embedding-3-small',
    embeddingAutoOnDeep: true,
    enrichment: {
      quickModel: null,
      deepModel: null,
      maxParallel: 4,
      costConfirmThreshold: 1.00,
    },
  },
};

/**
 * Deep merge utility that recursively merges objects.
 * - Recursively merges nested objects
 * - Arrays in overrides replace defaults (not concatenated)
 * - User values take precedence over defaults
 */
function deepMerge<T extends object>(defaults: T, overrides: Partial<T>): T {
  const result = { ...defaults };

  for (const key of Object.keys(overrides) as (keyof T)[]) {
    const defaultVal = defaults[key];
    const overrideVal = overrides[key];

    // Skip undefined values in overrides
    if (overrideVal === undefined) continue;

    // Deep merge if both values are non-array objects
    if (
      typeof defaultVal === 'object' &&
      defaultVal !== null &&
      !Array.isArray(defaultVal) &&
      typeof overrideVal === 'object' &&
      overrideVal !== null &&
      !Array.isArray(overrideVal)
    ) {
      result[key] = deepMerge(defaultVal, overrideVal as any);
    } else {
      // For primitives, arrays, or null - override wins
      result[key] = overrideVal as T[keyof T];
    }
  }

  return result;
}

const VALID_RESILIENCY_TIERS = ['ephemeral', 'durable'] as const;

/** Normalize and validate the remote config section. Mutates `config.remote`. */
export function normalizeRemoteConfig(config: OverdeckConfig): void {
  if (!config.remote) return;

  if (config.remote.resiliency_tier === undefined) {
    config.remote.resiliency_tier = 'ephemeral';
  }

  if (
    !VALID_RESILIENCY_TIERS.includes(
      config.remote.resiliency_tier as (typeof VALID_RESILIENCY_TIERS)[number],
    )
  ) {
    throw new Error(
      `Invalid remote.resiliency_tier '${config.remote.resiliency_tier}'. Must be one of: ${VALID_RESILIENCY_TIERS.join(', ')}`,
    );
  }

  if (
    config.remote.max_concurrent_agents !== undefined &&
    typeof config.remote.max_concurrent_agents !== 'number'
  ) {
    throw new Error('remote.max_concurrent_agents must be a number');
  }

  if (
    config.remote.auto_fly !== undefined &&
    typeof config.remote.auto_fly !== 'boolean'
  ) {
    throw new Error('remote.auto_fly must be a boolean');
  }

  const sprites = config.remote.sprites;
  if (sprites !== undefined) {
    for (const key of ['org', 'api_token_env'] as const) {
      if (sprites[key] !== undefined && (typeof sprites[key] !== 'string' || sprites[key] === '')) {
        throw new Error(`remote.sprites.${key} must be a non-empty string`);
      }
    }
    const idle = sprites.machine_idle_minutes;
    if (idle !== undefined && (typeof idle !== 'number' || !Number.isFinite(idle) || idle < 0)) {
      throw new Error('remote.sprites.machine_idle_minutes must be a non-negative number');
    }
    if (sprites.api_url !== undefined && (typeof sprites.api_url !== 'string' || !/^https:\/\/[^/\s]+/.test(sprites.api_url))) {
      throw new Error('remote.sprites.api_url must be an https:// URL');
    }
  }
}

export function loadConfigSync(): OverdeckConfig {
  let config: OverdeckConfig;

  if (!existsSync(CONFIG_FILE)) {
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as OverdeckConfig;
  } else {
    try {
      const content = readFileSync(CONFIG_FILE, 'utf8');
      const parsed = parse(content) as unknown as Partial<OverdeckConfig>;
      config = deepMerge(DEFAULT_CONFIG, parsed);
    } catch (error) {
      console.error('Warning: Failed to parse config, using defaults');
      config = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as OverdeckConfig;
    }
  }

  normalizeRemoteConfig(config);

  // Dashboard-editable remote tier/concurrency live in config.yaml and override
  // the config.toml values so operators can change them without hand-editing
  // the TOML file.
  try {
    const yamlRemote = loadYamlConfigSync().config.remote;
    if (yamlRemote) {
      config.remote = {
        ...(config.remote ?? { enabled: false }),
        resiliency_tier: yamlRemote.resiliencyTier,
        max_concurrent_agents: yamlRemote.maxConcurrentAgents,
      };
    }
  } catch {
    // If config.yaml is missing or malformed, fall back to config.toml values.
  }

  return config;
}

export function saveConfig(config: OverdeckConfig): void {
  const content = stringify(config as any);
  writeFileSync(CONFIG_FILE, content, 'utf8');
}

/** Load config.toml (async; dashboard-safe). */
export async function loadConfig(): Promise<OverdeckConfig> {
  let config: OverdeckConfig;

  try {
    const content = await fs.readFile(CONFIG_FILE, 'utf8');
    const parsed = parse(content) as unknown as Partial<OverdeckConfig>;
    config = deepMerge(DEFAULT_CONFIG, parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      config = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as OverdeckConfig;
    } else {
      console.error('Warning: Failed to parse config, using defaults');
      return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as OverdeckConfig;
    }
  }

  normalizeRemoteConfig(config);

  try {
    const yamlRemote = loadYamlConfigSync().config.remote;
    if (yamlRemote) {
      config.remote = {
        ...(config.remote ?? { enabled: false }),
        resiliency_tier: yamlRemote.resiliencyTier,
        max_concurrent_agents: yamlRemote.maxConcurrentAgents,
      };
    }
  } catch {
    // Fall back to config.toml values if config.yaml is unreadable.
  }

  return config;
}

export function getDefaultConfig(): OverdeckConfig {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

/**
 * Get the dashboard API base URL for internal CLI/host → dashboard calls.
 *
 * Precedence: OVERDECK_DASHBOARD_URL (the launcher-provided internal loopback,
 * e.g. http://127.0.0.1:3011) wins over DASHBOARD_URL, then config, then the
 * localhost default. This is deliberate: internal API calls must hit the
 * loopback, never a public Traefik host. A stale public DASHBOARD_URL (e.g.
 * https://overdeck.localhost) is routinely inherited from the dashboard process env
 * and 404s the API — and it breaks again on the pan→overdeck host rename. The
 * runtime already standardized on OVERDECK_DASHBOARD_URL (agent-runtime.ts,
 * cli/commands/merge.ts, flywheel.ts); this resolver now matches them.
 */
export function getDashboardApiUrl(): string {
  const internal = process.env.OVERDECK_DASHBOARD_URL || process.env.DASHBOARD_URL;
  if (internal) return internal.replace(/\/+$/, ''); // PAN-5687: callers append /api/…, and the gate judges '//' as the router does
  const config = loadConfigSync();
  const port = config.dashboard?.api_port || 3011;
  return `http://localhost:${port}`;
}

/**
 * The dashboard's own loopback API URL, ignoring the env overrides above.
 * Inside the server process DASHBOARD_URL holds the PUBLIC url (e.g.
 * https://overdeck.localhost behind Traefik) — child processes the server
 * spawns must not inherit it as their API target, because Node's fetch
 * rejects the local TLS cert and every CLI call back to the server fails
 * with a bare "fetch failed" (PAN-3331).
 */
export function getDashboardLoopbackApiUrl(): string {
  const envPort = Number(process.env.API_PORT || process.env.PORT);
  const config = loadConfigSync();
  const port = (Number.isFinite(envPort) && envPort > 0 ? envPort : 0)
    || config.dashboard?.api_port || 3011;
  return `http://localhost:${port}`;
}

/**
 * Get the resolved devroot path from config.
 * Returns null if devroot is disabled (set to null or empty string).
 * Resolves ~ to home directory and validates the directory exists.
 */
export function getDevrootPath(): string | null {
  const config = loadConfigSync();
  const devroot = config.sync?.devroot;

  if (!devroot) return null;

  // Resolve ~ to home directory
  const resolved = devroot.startsWith('~/')
    ? join(homedir(), devroot.slice(2))
    : devroot;

  if (!existsSync(resolved)) return null;

  return resolved;
}

/**
 * Build the deprecation warning for a still-configured `sync.devroot`
 * (PAN-1201), or null when devroot is unset. `pan sync` prints this once per
 * run so users with the old default migrate to the layered context model.
 */
export function checkDevrootDeprecation(): string | null {
  const devroot = loadConfigSync().sync?.devroot;
  if (!devroot) return null;
  const oldLocation = `${devroot.replace(/\/+$/, '')}/.claude/`;
  return [
    '[WARN] sync.devroot is deprecated — the layered context model has replaced it.',
    '       Run `pan context migrate` to move your content across.',
    `       Old location: ${oldLocation}`,
    '       New location: ~/.overdeck/context/global/',
    '       Set sync.devroot to null in config to silence this warning after migrating.',
  ].join('\n');
}

