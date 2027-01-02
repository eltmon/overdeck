import { readFileSync, existsSync, statSync } from 'fs';
import { readFile as readFileAsync, writeFile as writeFileAsync, stat as statAsync, mkdir as mkdirAsync, chmod as chmodAsync } from 'fs/promises';
import { dirname, join } from 'path';
import { homedir } from 'os';
import yaml from 'js-yaml';
import { parseDocument } from 'yaml';
import { Effect } from 'effect';
import { ConfigError, ConfigParseError } from '../errors.js';
import type { ModelProvider } from '../model-fallback.js';
import { DEFAULT_CONFIG, GLOBAL_CONFIG_PATH } from './defaults.js';
import { mergeConfigs } from './merge.js';
import {
  type ConfigLoadResult,
  type ConversationsConfig,
  type NormalizedConfig,
  type NormalizedConversationSearchConfig,
  type ReviewMode,
  type RuntimeConversationsConfig,
  type YamlConfig,
} from './schema.js';
import { configLoadErrorSummary } from './load-error-summary.js';
import { realToken } from '../user-access.js';

function resolveConversationWatchDirs(config: RuntimeConversationsConfig): RuntimeConversationsConfig {
  return {
    ...config,
    watchDirs: config.watchDirs.map((dir) =>
      dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir,
    ),
  };
}

export function getConversationSearchConfig(): NormalizedConversationSearchConfig {
  const { config } = loadConfigSync();
  return config.conversationSearch;
}

/**
 * Load and parse a YAML config file
 */
function loadYamlFile(filePath: string): YamlConfig | null {
  if (!existsSync(filePath)) {
    return null;
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    const parsed = yaml.load(content) as YamlConfig;
    return parsed || {};
  } catch (error) {
    console.error(`Error loading YAML config from ${filePath}: ${configLoadErrorSummary(error)}`);
    return null;
  }
}

/**
 * Find project root by looking for .git directory
 */
function findProjectRoot(startDir: string = process.cwd()): string | null {
  let currentDir = startDir;

  while (true) {
    if (existsSync(join(currentDir, '.git'))) {
      return currentDir;
    }

    const parent = dirname(currentDir);
    if (parent === currentDir) return null;
    currentDir = parent;
  }
}

export function stripProjectTtsEndpoint(config: YamlConfig | null): YamlConfig | null {
  if (!config?.tts) return config;
  const { daemonHost: _daemonHost, daemonPort: _daemonPort, ...tts } = config.tts;
  return { ...config, tts };
}

/**
 * PAN-4585 (FR-11): security settings come only from operator-owned files. A work agent
 * can commit a .pan.yaml to the branch it is on, so the project layer never sets them.
 * PAN-4947 D-2: the same holds for `mcp.public` (public MCP through Tailscale Funnel).
 * PAN-5108 D13: and for `harnesses` (harness CLI auto-update is machine-wide).
 * PAN-5452: and for computer_use (desktop control is the operator's call), PAN-6037: and browser.
 * PAN-6147: and for integrations (whether a Linear user can start agents here is the operator's call).
 * PAN-6698: and for github_reader (the dashboard has one GitHub reader for every project).
 * PAN-7396: and for network (whether to spare the link is a fact about the machine).
 * PAN-8211: and for delegation_log (what is kept of a task, and how long, is the operator's call).
 * PAN-6231: and for the keys that choose the program a launch runs or its permission mode:
 * `kimiCode.binaryPath`, `acp.kimi.binaryPath`, `ui.open_in_editor_command`,
 * `models.providers.<provider>.harness` and `claude`/`codex`/`acp` `permissionMode`.
 * PAN-8204: and for `models.providers.custom`: a gateway receives prompts and the operator's key.
 */
export function stripProjectSecurity(config: YamlConfig | null): YamlConfig | null {
  if (!config) return config;
  // PAN-5108: harness CLI auto-update is machine-wide; a project file never sets it.
  const { security: _security, harnesses: _harnesses, computer_use: _computerUse, browser: _browser, integrations: _integrations, github_reader: _githubReader, network: _network, delegation_log: _delegationLog, ...stripped } = config;
  // PAN-5754 D-2: agent isolation is the operator's switch; an agent can commit a .pan.yaml.
  // PAN-6231: the launched program and its permission mode are the operator's choice too.
  const rest = stripLaunchKeys(stripAgentIsolation(stripped));
  // PAN-4947 D-2: public MCP (Tailscale Funnel) is operator-only too.
  if (rest.mcp?.public === undefined) return rest;
  const { public: _public, ...mcp } = rest.mcp;
  return { ...rest, mcp };
}

function stripAgentIsolation(config: YamlConfig): YamlConfig {
  if (config.agents?.isolation === undefined) return config;
  const { isolation: _isolation, ...agents } = config.agents;
  return { ...config, agents };
}

function isYamlMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A copy of `block` without `key`. A value that is not a map, or has no such key, is returned as is. */
function withoutKey<T>(block: T, key: string): T {
  if (!isYamlMap(block) || !(key in block)) return block;
  const copy = { ...block };
  delete copy[key];
  return copy;
}

/**
 * PAN-6231: removes the keys that name a program to run, pick a provider's harness or set a
 * permission mode, and the custom gateways (PAN-8204). Sibling keys stay, so the global value and then the default apply.
 */
function stripLaunchKeys(config: YamlConfig): YamlConfig {
  const next: YamlConfig = { ...config };
  if (config.claude !== undefined) next.claude = withoutKey(config.claude, 'permissionMode');
  if (config.codex !== undefined) next.codex = withoutKey(config.codex, 'permissionMode');
  if (config.acp !== undefined) {
    const acp = withoutKey(config.acp, 'permissionMode');
    next.acp = isYamlMap(acp) && acp.kimi !== undefined ? { ...acp, kimi: withoutKey(acp.kimi, 'binaryPath') } : acp;
  }
  if (config.kimiCode !== undefined) next.kimiCode = withoutKey(config.kimiCode, 'binaryPath');
  if (config.ui !== undefined) next.ui = withoutKey(config.ui, 'open_in_editor_command');
  const providers = withoutKey(config.models?.providers, 'custom');
  if (isYamlMap(providers)) {
    const stripped = Object.fromEntries(
      Object.entries(providers).map(([provider, value]) => [provider, withoutKey(value, 'harness')]),
    ) as typeof providers;
    next.models = { ...config.models, providers: stripped };
  }
  return next;
}

/** The project file of `dir`: its `.pan.yaml`, else its deprecated `.overdeck.yaml`, else null. */
function projectFileIn(dir: string): string | null {
  return ['.pan.yaml', '.overdeck.yaml'].map((name) => join(dir, name)).find((path) => existsSync(path)) ?? null;
}

/** Reads a project file without the keys that only the operator may set. Every sync project read goes through here. */
function readProjectFile(filePath: string): YamlConfig | null {
  if (filePath.endsWith('.overdeck.yaml')) {
    process.stderr.write(
      `[overdeck] Deprecation warning: .overdeck.yaml is deprecated. Rename it to .pan.yaml.\n`
    );
  }
  return stripProjectSecurity(stripProjectTtsEndpoint(loadYamlFile(filePath)));
}

/**
 * Load per-project config (.pan.yaml in project root, with fallback to .overdeck.yaml)
 */
function loadProjectConfig(): YamlConfig | null {
  const projectRoot = findProjectRoot();
  const filePath = projectRoot && projectFileIn(projectRoot);
  return filePath ? readProjectFile(filePath) : null;
}

/**
 * Load global config (~/.overdeck/config.yaml)
 */
export function loadGlobalConfig(): YamlConfig | null {
  return loadYamlFile(GLOBAL_CONFIG_PATH);
}

async function loadYamlFileFromDisk(filePath: string): Promise<YamlConfig | null> {
  try {
    const content = await readFileAsync(filePath, 'utf-8');
    const parsed = yaml.load(content) as YamlConfig;
    return parsed || {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    console.error(`Error loading YAML config from ${filePath}: ${configLoadErrorSummary(error)}`);
    return null;
  }
}

async function findProjectRootFromDisk(startDir: string = process.cwd()): Promise<string | null> {
  let currentDir = startDir;

  while (true) {
    try {
      await statAsync(join(currentDir, '.git'));
      return currentDir;
    } catch { /* keep walking */ }
    const parent = dirname(currentDir);
    if (parent === currentDir) return null; // `/`, and on Windows `C:\`
    currentDir = parent;
  }
}

async function loadProjectConfigFromDisk(): Promise<YamlConfig | null> {
  const projectRoot = await findProjectRootFromDisk();
  if (!projectRoot) return null;

  const newConfigPath = join(projectRoot, '.pan.yaml');
  if (await pathExistsFromDisk(newConfigPath)) return stripProjectSecurity(stripProjectTtsEndpoint(await loadYamlFileFromDisk(newConfigPath)));

  const legacyConfigPath = join(projectRoot, '.overdeck.yaml');
  if (await pathExistsFromDisk(legacyConfigPath)) {
    process.stderr.write(
      `[overdeck] Deprecation warning: .overdeck.yaml is deprecated. Rename it to .pan.yaml.\n`
    );
    return stripProjectSecurity(stripProjectTtsEndpoint(await loadYamlFileFromDisk(legacyConfigPath)));
  }

  return null;
}

async function loadGlobalConfigFromDisk(): Promise<YamlConfig | null> {
  return loadYamlFileFromDisk(GLOBAL_CONFIG_PATH);
}

/**
 * PAN-7867: the config file that sets `roles.review.mode`, read as the merge reads
 * them: the project file of `projectDir`, found as `loadProjectConfigSync` finds it
 * (PAN-8154), before config.yaml. Null when neither sets it, which the merged config
 * cannot say because the default roles already hold a mode.
 */
export async function configuredReviewMode(projectDir: string | null): Promise<{ source: 'project' | 'global'; mode: ReviewMode } | null> {
  const projectFile = projectDir === null ? null : projectFileOf(projectDir);
  const projectMode = projectFile ? (await loadYamlFileFromDisk(projectFile))?.roles?.review?.mode : undefined;
  if (projectMode) return { source: 'project', mode: projectMode };
  const globalMode = (await loadGlobalConfigFromDisk())?.roles?.review?.mode;
  return globalMode ? { source: 'global', mode: globalMode } : null;
}

async function pathExistsFromDisk(filePath: string): Promise<boolean> {
  try {
    await statAsync(filePath);
    return true;
  } catch {
    return false;
  }
}

// ─── In-memory config cache (invalidated on file mtime change) ───────────────

interface ConfigCache {
  globalMtime: number;
  projectMtime: number;
  /** The cwd the mtimes were last checked from (the project file is found from it). */
  cwd: string;
  /** When the mtimes were last checked (epoch ms). */
  checkedAt: number;
  result: ConfigLoadResult;
}

let configCache: ConfigCache | null = null;

/** PAN-8154: one entry per project folder ('' without one), apart from `configCache`, which is for the cwd. */
interface ProjectConfigCache {
  globalMtime: number;
  /** The project file that was read. A project can move from `.overdeck.yaml` to `.pan.yaml`. */
  projectFile: string | null;
  projectMtime: number;
  checkedAt: number;
  result: ConfigLoadResult;
}

const projectConfigCache = new Map<string, ProjectConfigCache>();

/**
 * PAN-6441 FR-6: `loadConfigSync` runs on every `tmuxExecAsync`, and checking
 * the mtimes walks parent directories for `.git` and stats two files. Within
 * this window after a check, from the same cwd, the cached result is served
 * without re-checking. `clearConfigCache()` still invalidates at once. Off
 * under Vitest, where suites rewrite config.yaml between reads.
 */
let configStatCooldownMs = process.env.VITEST ? 0 : 1_000;

/** @internal Test seam to exercise the mtime-stat cooldown deterministically under vitest. */
export function __setConfigStatCooldownMsForTests(ms: number): void {
  configStatCooldownMs = ms;
}

/**
 * Explicitly clear the in-memory config cache.
 *
 * The mtime-based cache invalidation in loadConfig() can miss rapid writes
 * (same-millisecond save → spawn) or coarse filesystem mtime resolution.
 * Call this after writing config.yaml to guarantee the next loadConfig()
 * reads from disk rather than returning stale cached data.
 */
export function clearConfigCache(): void {
  configCache = null;
  projectConfigCache.clear();
}

function applyEnvironmentFallbacks(config: NormalizedConfig, explicitlyDisabled: Set<ModelProvider>): void {
  if (process.env.OPENAI_API_KEY && !config.apiKeys.openai) {
    config.apiKeys.openai = process.env.OPENAI_API_KEY;
    if (!explicitlyDisabled.has('openai')) config.enabledProviders.add('openai');
  }
  if (process.env.VOYAGE_API_KEY && !config.apiKeys.voyage) {
    config.apiKeys.voyage = process.env.VOYAGE_API_KEY;
  }
  if (process.env.TYPESAFE_API_KEY && !config.apiKeys.typesafe) {
    config.apiKeys.typesafe = process.env.TYPESAFE_API_KEY;
  }
  if (process.env.STITCH_API_KEY && !config.apiKeys.stitch) {
    config.apiKeys.stitch = process.env.STITCH_API_KEY;
  }
  if (process.env.GOOGLE_API_KEY && !config.apiKeys.google) {
    config.apiKeys.google = process.env.GOOGLE_API_KEY;
    if (!explicitlyDisabled.has('google')) config.enabledProviders.add('google');
  }
  if (process.env.MINIMAX_API_KEY && !config.apiKeys.minimax) {
    config.apiKeys.minimax = process.env.MINIMAX_API_KEY;
    if (!explicitlyDisabled.has('minimax')) config.enabledProviders.add('minimax');
  }
  if (process.env.QUANTUMLLAMA_API_KEY && !config.apiKeys.quantumllama) {
    config.apiKeys.quantumllama = process.env.QUANTUMLLAMA_API_KEY;
    if (!explicitlyDisabled.has('quantumllama')) config.enabledProviders.add('quantumllama');
  }
  if (process.env.ZAI_API_KEY && !config.apiKeys.zai) {
    config.apiKeys.zai = process.env.ZAI_API_KEY;
    if (!explicitlyDisabled.has('zai')) config.enabledProviders.add('zai');
  }
  const kimiKey = process.env.KIMI_CODING_API_KEY || process.env.KIMI_API_KEY;
  if (kimiKey && !config.apiKeys.kimi) {
    config.apiKeys.kimi = kimiKey;
    if (!explicitlyDisabled.has('kimi')) config.enabledProviders.add('kimi');
  }
  if (process.env.OPENROUTER_API_KEY && !config.apiKeys.openrouter) {
    config.apiKeys.openrouter = process.env.OPENROUTER_API_KEY;
    if (!explicitlyDisabled.has('openrouter')) config.enabledProviders.add('openrouter');
  }
  if (process.env.MIMO_API_KEY && !config.apiKeys.mimo) {
    config.apiKeys.mimo = process.env.MIMO_API_KEY;
    if (!explicitlyDisabled.has('mimo')) config.enabledProviders.add('mimo');
  }
  if (process.env.NOUS_API_KEY && !config.apiKeys.nous) {
    config.apiKeys.nous = process.env.NOUS_API_KEY;
    if (!explicitlyDisabled.has('nous')) config.enabledProviders.add('nous');
  }
  if (process.env.DASHSCOPE_API_KEY && !config.apiKeys.dashscope) {
    config.apiKeys.dashscope = process.env.DASHSCOPE_API_KEY;
    if (!explicitlyDisabled.has('dashscope')) config.enabledProviders.add('dashscope');
  }
  if (process.env.XAI_API_KEY && !config.apiKeys.xai) {
    config.apiKeys.xai = process.env.XAI_API_KEY;
    if (!explicitlyDisabled.has('xai')) config.enabledProviders.add('xai');
  }
  if (process.env.LINEAR_API_KEY && !config.trackerKeys.linear) config.trackerKeys.linear = process.env.LINEAR_API_KEY;
  if (process.env.GITHUB_TOKEN && !config.trackerKeys.github) config.trackerKeys.github = process.env.GITHUB_TOKEN;
  const gitlabToken = realToken(process.env.GITLAB_TOKEN);
  if (gitlabToken && !config.trackerKeys.gitlab) config.trackerKeys.gitlab = gitlabToken;
  if (process.env.RALLY_API_KEY && !config.trackerKeys.rally) config.trackerKeys.rally = process.env.RALLY_API_KEY;
  if (process.env.JIRA_API_TOKEN && !config.trackerKeys.jira) config.trackerKeys.jira = process.env.JIRA_API_TOKEN;
  if (process.env.JIRA_EMAIL && !config.trackerKeys.jiraEmail) config.trackerKeys.jiraEmail = process.env.JIRA_EMAIL;
  if (process.env.JIRA_BASE_URL && !config.trackerKeys.jiraBaseUrl) config.trackerKeys.jiraBaseUrl = process.env.JIRA_BASE_URL;
  if (process.env.SHADOW_MODE !== undefined) {
    config.shadow.enabled = ['true', '1', 'yes'].includes(process.env.SHADOW_MODE.toLowerCase());
  }
}

function getConfigMtimes(): { global: number; project: number } {
  let globalMtime = 0;
  let projectMtime = 0;

  try {
    if (existsSync(GLOBAL_CONFIG_PATH)) {
      globalMtime = statSync(GLOBAL_CONFIG_PATH).mtimeMs;
    }
  } catch { /* file may race */ }

  const projectRoot = findProjectRoot();
  if (projectRoot) {
    for (const name of ['.pan.yaml', '.overdeck.yaml']) {
      const path = join(projectRoot, name);
      try {
        if (existsSync(path)) {
          projectMtime = statSync(path).mtimeMs;
          break;
        }
      } catch { /* file may race */ }
    }
  }

  return { global: globalMtime, project: projectMtime };
}

async function getConfigMtimesFromDisk(): Promise<{ global: number; project: number }> {
  const globalMtime = await getMtimeFromDisk(GLOBAL_CONFIG_PATH);
  let projectMtime = 0;

  const projectRoot = await findProjectRootFromDisk();
  if (projectRoot) {
    for (const name of ['.pan.yaml', '.overdeck.yaml']) {
      projectMtime = await getMtimeFromDisk(join(projectRoot, name));
      if (projectMtime > 0) break;
    }
  }

  return { global: globalMtime, project: projectMtime };
}

async function getMtimeFromDisk(filePath: string): Promise<number> {
  try {
    return (await statAsync(filePath)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Read global and project config, merge with defaults and apply env fallbacks.
 * Cached by file mtime. Rejects on a parse
 * error or on an I/O failure reading either config file.
 */
export async function loadConfigNoMigration(): Promise<ConfigLoadResult> {
  const mtimes = await getConfigMtimesFromDisk();
  if (
    configCache &&
    configCache.globalMtime === mtimes.global &&
    configCache.projectMtime === mtimes.project
  ) {
    return configCache.result;
  }

  const [globalConfig, projectConfig] = await Promise.all([
    loadGlobalConfigFromDisk(),
    loadProjectConfigFromDisk(),
  ]);
  const { config, explicitlyDisabled } = mergeConfigs(projectConfig, globalConfig);
  applyEnvironmentFallbacks(config, explicitlyDisabled);

  const result: ConfigLoadResult = { config };
  const freshMtimes = await getConfigMtimesFromDisk();
  configCache = {
    globalMtime: freshMtimes.global,
    projectMtime: freshMtimes.project,
    cwd: process.cwd(),
    checkedAt: Date.now(),
    result,
  };
  return result;
}

/**
 * Global config.yaml merged over defaults, never a project file. For
 * machine-wide settings such as resources.quality_gate_slots (PAN-4546).
 * Rejects only if mergeConfigs throws; a missing or unreadable global file
 * yields the defaults (loadGlobalConfigFromDisk returns null).
 */
export async function loadGlobalConfigNoMigration(): Promise<ConfigLoadResult> {
  const { config } = mergeConfigs(await loadGlobalConfigFromDisk());
  return { config };
}

/**
 * Load complete configuration (global + project + defaults)
 * Also loads API keys from environment variables as fallback.
 * Never writes config.yaml.
 *
 * Results are cached in memory and invalidated when the underlying config
 * files change (checked via mtime, at most once a second per cwd outside
 * tests; `clearConfigCache()` invalidates at once).
 */
export function loadConfigSync(): ConfigLoadResult {
  const cwd = process.cwd();
  const now = Date.now();
  if (
    configCache &&
    configCache.cwd === cwd &&
    configStatCooldownMs > 0 &&
    now - configCache.checkedAt < configStatCooldownMs
  ) {
    return configCache.result;
  }

  const mtimes = getConfigMtimes();
  if (
    configCache &&
    configCache.globalMtime === mtimes.global &&
    configCache.projectMtime === mtimes.project
  ) {
    configCache.cwd = cwd;
    configCache.checkedAt = now;
    return configCache.result;
  }

  const globalConfig = loadGlobalConfig();
  const projectConfig = loadProjectConfig();

  const { config, explicitlyDisabled } = mergeConfigs(projectConfig, globalConfig);

  applyEnvironmentFallbacks(config, explicitlyDisabled);

  const result: ConfigLoadResult = { config };

  // Update cache with fresh mtimes
  const freshMtimes = getConfigMtimes();
  configCache = {
    globalMtime: freshMtimes.global,
    projectMtime: freshMtimes.project,
    cwd,
    checkedAt: now,
    result,
  };

  return result;
}

/**
 * The project file of a registered project folder (PAN-8154): the file in the folder itself, because a
 * polyrepo folder is no git repository, else the one in the git root above it, as a CLI there finds it.
 */
function projectFileOf(projectDir: string): string | null {
  const own = projectFileIn(projectDir);
  if (own) return own;
  const root = findProjectRoot(projectDir);
  return root ? projectFileIn(root) : null;
}

function mtimeOf(filePath: string | null): number {
  return (filePath && statSync(filePath, { throwIfNoEntry: false })?.mtimeMs) || 0;
}

/**
 * The complete configuration of one project (PAN-8154): the layers of `loadConfigSync`, but with the
 * project file of `projectDir` and never the one of the process cwd. Null means the global layer over
 * the defaults. Throws when the merged config is invalid.
 *
 * Sync because its callers are: the review mode, a relaunch's effort and the members of a review budget.
 */
export function loadProjectConfigSync(projectDir: string | null): ConfigLoadResult {
  const key = projectDir ?? '';
  const now = Date.now();
  const cached = projectConfigCache.get(key);
  if (cached && configStatCooldownMs > 0 && now - cached.checkedAt < configStatCooldownMs) return cached.result;

  // Taken before the read, so a file that changes in between is read again on the next check.
  const projectFile = projectDir === null ? null : projectFileOf(projectDir);
  const globalMtime = mtimeOf(GLOBAL_CONFIG_PATH);
  const projectMtime = mtimeOf(projectFile);
  if (cached && cached.projectFile === projectFile && cached.projectMtime === projectMtime && cached.globalMtime === globalMtime) {
    cached.checkedAt = now;
    return cached.result;
  }

  const { config, explicitlyDisabled } = mergeConfigs(projectFile ? readProjectFile(projectFile) : null, loadGlobalConfig());
  applyEnvironmentFallbacks(config, explicitlyDisabled);
  const result: ConfigLoadResult = { config };
  projectConfigCache.set(key, { globalMtime, projectFile, projectMtime, checkedAt: now, result });
  return result;
}

/**
 * Check if a project-level config exists (.pan.yaml or .overdeck.yaml)
 */
export function hasProjectConfig(): boolean {
  const projectRoot = findProjectRoot();
  if (!projectRoot) return false;
  return existsSync(join(projectRoot, '.pan.yaml')) || existsSync(join(projectRoot, '.overdeck.yaml'));
}

/**
 * Check if global config exists
 */
export function hasGlobalConfig(): boolean {
  return existsSync(GLOBAL_CONFIG_PATH);
}

/**
 * Get path to global config file
 */
export function getGlobalConfigPath(): string {
  return GLOBAL_CONFIG_PATH;
}

/**
 * Get path to project config file (null if not in a project).
 * Returns .pan.yaml if it exists, falls back to .overdeck.yaml, otherwise returns .pan.yaml as default.
 */
export function getProjectConfigPath(): string | null {
  const projectRoot = findProjectRoot();
  if (!projectRoot) return null;
  if (existsSync(join(projectRoot, '.pan.yaml'))) {
    return join(projectRoot, '.pan.yaml');
  }
  if (existsSync(join(projectRoot, '.overdeck.yaml'))) {
    return join(projectRoot, '.overdeck.yaml');
  }
  return join(projectRoot, '.pan.yaml');
}

/**
 * Returns whether the experimental Claude Code Channels prompt-delivery flag
 * is enabled. Resolves via loadConfig() so the value reflects merged global,
 * project, and env-var sources at the moment of the call.
 */
export function isClaudeCodeChannelsEnabled(): boolean {
  return loadConfigSync().config.experimental.claudeCodeChannels;
}

export function isClaudeCodeChannelsMcpEnabled(): boolean {
  return loadConfigSync().config.experimental.claudeCodeChannelsMcp;
}

/**
 * The `ui.open_in_editor_command` template (e.g. `cursor {path}`), or null when
 * unset. When it is set, the workspace band's "Editor" button runs it (PAN-3331);
 * without it the page offers the editor that it finds (PAN-8473).
 *
 * Async on purpose — dashboard request handlers read this, and the sync loader
 * stats and parses config files on the event loop, which would stall HTTP and
 * terminal traffic on a slow filesystem. It shares `loadConfigNoMigration`'s
 * cache, so a warm read costs one async mtime check.
 */
export const getOpenInEditorCommand = (): Effect.Effect<string | null> =>
  Effect.tryPromise({
    try: async () => (await loadConfigNoMigration()).config.ui.openInEditorCommand,
    catch: (cause) => cause,
  }).pipe(Effect.catchCause(() => Effect.succeed(DEFAULT_CONFIG.ui.openInEditorCommand)));

// ─── Effect API ───────────────────────────────────────────────────────────────

/**
 * The conversations config block with API keys and enabled providers merged in and `~/` watch dirs resolved.
 * Fails with `ConfigError` on a read or parse error.
 */
export const getConversationsConfig = (): Effect.Effect<
  RuntimeConversationsConfig,
  ConfigError | ConfigParseError
> =>
  Effect.gen(function* () {
    const { config } = yield* Effect.tryPromise({
      try: () => loadConfigNoMigration(),
      catch: (cause) =>
        new ConfigError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
    return resolveConversationWatchDirs({
      ...config.conversations,
      apiKeys: config.apiKeys,
      enabledProviders: config.enabledProviders,
    });
  });

/**
 * Effect-native updateConversationsConfig. Persists the supplied
 * ConversationsConfig overrides into config.yaml. Fails with ConfigError on
 * write failure.
 */
export const updateConversationsConfig = (
  updates: ConversationsConfig,
): Effect.Effect<void, ConfigError | ConfigParseError> =>
  Effect.tryPromise({
    try: async () => {
      await loadConfigNoMigration();
      let existingContent = '{}\n';
      try {
        const content = await readFileAsync(GLOBAL_CONFIG_PATH, 'utf-8');
        existingContent = content.trim().length > 0 ? content : '{}\n';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw error;
      }

      const doc = parseDocument(existingContent);
      if (doc.contents === null) {
        doc.contents = parseDocument('{}\n').contents;
      }

      for (const [key, value] of Object.entries(updates) as Array<[keyof ConversationsConfig, unknown]>) {
        if (value !== undefined) doc.setIn(['conversations', key], value);
      }

      await mkdirAsync(dirname(GLOBAL_CONFIG_PATH), { recursive: true });
      await writeFileAsync(GLOBAL_CONFIG_PATH, doc.toString({ lineWidth: 120 }), 'utf-8');
      // config.yaml contains API keys in api_keys.* — must not be world-readable.
      // writeFile's `mode` option is only honored on file creation, so chmod
      // explicitly to handle the case where the file already exists with looser
      // permissions (e.g. from an older install).
      await chmodAsync(GLOBAL_CONFIG_PATH, 0o600);
      clearConfigCache();
    },
    catch: (cause) =>
      new ConfigError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
