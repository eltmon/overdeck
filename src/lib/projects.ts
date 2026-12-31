/**
 * Project Registry - Multi-project support for Overdeck
 *
 * Maps Linear team prefixes and labels to project paths for workspace creation.
 */

/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `getProjectSync` (async: `getProject`): 24 sites in cli/commands/admin/seed-uat-fixtures.ts,
 *   cli/commands/conversations/move.ts, cli/commands/doctor-duplicate-stacks.ts, cli/commands/orders.ts,
 *   cli/commands/strike.ts, cli/commands/task.ts, dashboard/server/routes/issues.ts,
 *   dashboard/server/routes/orders.ts, dashboard/server/routes/projects.ts,
 *   dashboard/server/routes/workspace-registry.ts, dashboard/server/routes/workspaces/uat-stack-actions.ts,
 *   lib/cloister/auto-merge-policy.ts, lib/cloister/merge-eligibility.ts, lib/cloister/merge-gate.ts,
 *   lib/cloister/merge-train.ts, lib/cloister/verification-tests-mode.ts,
 *   lib/overdeck/issue-projects.ts, lib/pan-dir/migrate-plan-home.ts, lib/project-repos.ts, lib/projects.ts,
 *   lib/swarm-policy.ts, lib/workspace/ensure-devcontainer.ts, lib/workspace/rebuild-stack.ts,
 *   lib/workspace/stack-health.ts.
 * - `listProjectsSync` (async: `listProjectsAsync`): 29 sites in scripts/reconcile-work-model-stamps.ts,
 *   cli/commands/conversations/move.ts, cli/commands/doctor-plan-home-ignore.ts, cli/commands/doctor.ts,
 *   cli/commands/workspace-list.ts, dashboard/server/routes/misc/meta.ts,
 *   dashboard/server/routes/misc/trackers.ts, dashboard/server/routes/orders.ts,
 *   dashboard/server/routes/palette.ts, dashboard/server/routes/projects.ts,
 *   dashboard/server/routes/workspaces.ts, dashboard/server/services/generation-ship.ts,
 *   dashboard/server/services/project-resource-refresh-queue.ts, dashboard/server/services/resource-discovery.ts,
 *   dashboard/server/services/resource-refresh-triggers.ts, dashboard/server/telemetry.ts,
 *   dashboard/server/ws-rpc.ts, lib/ci/project-ci-observation.ts, lib/cloister/closed-issue-reaper.ts,
 *   lib/cloister/deacon-main-divergence.ts, lib/cloister/deacon-workspaces.ts, lib/context-layers/detach.ts,
 *   lib/conversations/hash-resolver.ts, lib/costs/wal.ts, lib/overdeck/project-pipelines.ts,
 *   lib/pan-dir/fs-lock.ts, lib/prd-draft.ts, lib/sync-startup-gate.ts, lib/workspaces/rebuild.ts.
 * - `loadProjectsConfigSync` (async: `loadProjectsConfig`): 18 sites in cli/commands/db.ts,
 *   cli/commands/issues.ts, cli/commands/workspace-render-devcontainer.ts, lib/overdeck/config.ts,
 *   lib/overdeck/control-settings.ts, lib/projects.ts, lib/projects/project-key.ts, lib/tracker-utils.ts,
 *   lib/traefik.ts.
 * - `resolveProjectFromIssueSync` (async: `resolveProjectFromIssue`): 70 sites in
 *   cli/commands/admin/seed-uat-fixtures.ts, cli/commands/doctor-duplicate-stacks.ts, cli/commands/reopen.ts,
 *   cli/commands/scope.ts, cli/commands/start.ts, cli/commands/strike.ts, cli/commands/swarm-gates.ts,
 *   cli/commands/swarm-status.ts, cli/commands/swarm.ts, cli/commands/task.ts, cli/commands/workspace-migrate.ts,
 *   dashboard/server/routes/agents/shared.ts, dashboard/server/routes/command-deck.ts,
 *   dashboard/server/routes/issues.ts, dashboard/server/routes/merge-train.ts,
 *   dashboard/server/routes/specialists/legacy-routes.ts, dashboard/server/routes/specialists/shared.ts,
 *   dashboard/server/routes/workspaces.ts, dashboard/server/routes/workspaces/uat-stack-actions.ts,
 *   dashboard/server/services/agent-directory.ts, dashboard/server/services/issue-data-service.ts,
 *   dashboard/server/services/resource-discovery.ts, dashboard/server/services/resource-refresh-triggers.ts,
 *   dashboard/server/services/system-health-service.ts, dashboard/server/services/uat-train.ts,
 *   dashboard/server/services/workspace-service.ts, lib/agent-enrichment.ts, lib/agents/spawn-prep.ts,
 *   lib/cloister/auto-merge-policy.ts, lib/cloister/autonomous-work-dispatch.ts,
 *   lib/cloister/ci-failure-feedback.ts, lib/cloister/merge-eligibility.ts, lib/cloister/merge-gate.ts,
 *   lib/cloister/merge-train-deps.ts, lib/cloister/merge-train.ts, lib/cloister/merge-verification.ts,
 *   lib/cloister/swarm-foreman.ts, lib/cloister/verification-tests-mode.ts, lib/merge-set.ts,
 *   lib/overdeck/issue-close-out.ts, lib/overdeck/issue-projects.ts, lib/overdeck/issue-reads.ts,
 *   lib/overdeck/issue-transitions.ts, lib/overdeck/planning-promotion.ts, lib/overdeck/planning-sessions.ts,
 *   lib/parked/resolver.ts, lib/prd-draft.ts, lib/project-repos.ts, lib/swarm-policy.ts,
 *   lib/workspace/ensure-devcontainer.ts, lib/workspace/rebuild-stack.ts, lib/workspace/stack-health.ts.
 * Long lists name files under src/; `node scripts/audit-effect-boundary.mjs --json --usage` has the lines.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { isAbsolute, join, resolve } from 'path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { Effect } from 'effect';
import { ConfigParseError, FsError } from './errors.js';
import { configLoadErrorSummary } from './config-yaml/load-error-summary.js';
import { OVERDECK_HOME } from './paths.js';
import {
  atomicWriteProjectsConfigSync,
  updateProjectsConfigText,
  updateProjectsConfigTextSync,
  withProjectsConfigWriteSync,
} from './projects-config-write.js';
import { extractPrefix, parseIssueId } from './issue-id.js';
import { notifyProjectsConfigInvalidated } from './projects-cache-events.js';
import { homeAmongSharers } from './issue-home-record.js';
import { markProjectsStatChecked, prefixSharers, projectsPrefixIndex, projectsStatFresh, resetProjectsStatCheck } from './projects-lookup-cache.js';
import { findContainingProject, findContainingProjectAsync } from './projects/path-containment.js';
import { editProjectsYaml } from './projects/registry-text.js';
import type { DatabaseConfig, ProjectVerificationConfig, QualityGateConfig, RepoConfig } from './workspace-config.js';
import type { EffortLevel } from '@overdeck/contracts';

export const PROJECTS_CONFIG_FILE = join(OVERDECK_HOME, 'projects.yaml');

/**
 * Issue routing rule - routes issues with certain labels to specific paths
 */
export interface IssueRoutingRule {
  labels?: string[];
  default?: boolean;
  path: string;
}

/**
 * PAN-1908: where per-issue permanent records (xBRIEF continue + pipeline +
 * close-out + owner lease) are committed in git.
 */
export interface PanRecordsConfig {
  /** Repo name from workspace.repos[] (polyrepo) or "." (monorepo/default). */
  repo?: string;
  /** Subdirectory within the infra repo (default: ".pan"). */
  path?: string;
}

/** Workspace configuration (imported from workspace-config.ts for full details) */
export interface WorkspaceConfig {
  type?: 'polyrepo' | 'monorepo';
  workspaces_dir?: string;
  default_branch?: string;
  repos?: RepoConfig[];
  dns?: { domain: string; entries: string[]; sync_method?: 'wsl2hosts' | 'hosts_file' | 'dnsmasq' };
  ports?: Record<string, { range: [number, number] }>;
  docker?: { traefik?: string; compose_template?: string; idle_stop?: { minutes?: number; services?: string[] }; work_without_containers?: boolean };
  database?: DatabaseConfig;
  agent?: { template_dir: string; templates?: Array<{ source: string; target: string }>; copy_dirs?: string[]; symlinks?: string[] };
  env?: { template?: string; secrets_file?: string; load?: boolean };
  services?: Array<{ name: string; path: string; start_command: string; docker_command?: string; health_url?: string; port?: number }>;
  progressive?: boolean;
  always_include?: string[];
  pr_target?: string;
  groups_file?: string;
}

/**
 * Test configuration
 */
export interface TestConfig {
  type: string;
  path: string;
  command: string;
  container?: boolean;
  container_name?: string;
  env?: Record<string, string>;
}

/**
 * Specialist configuration for per-project specialists
 */
export interface SpecialistConfig {
  /** @deprecated Not read: specialist run logs and context digests were removed (PAN-4052). */
  context_runs?: number;
  /** @deprecated Not read: specialist run logs and context digests were removed (PAN-4052). */
  digest_model?: string | null;
  /** @deprecated Not read: specialist run logs and context digests were removed (PAN-4052). */
  retention?: {
    /** Maximum days to keep logs */
    max_days: number;
    /** Maximum number of runs to keep (whichever is more permissive) */
    max_runs: number;
  };
  /** Per-specialist prompt overrides */
  prompts?: {
    'review-agent'?: string;
    'test-agent'?: string;
    'merge-agent'?: string;
  };
}

export interface SwarmConfig {
  /** File paths/globs that are intentionally high-churn and ignored for overlap scheduling. */
  hotspots?: string[];
  mode?: 'off' | 'auto' | 'always';
  maxSlots?: number;
  autoAdvance?: boolean;
}

export interface ReleaseComponentConfig {
  provider?: string;
  trigger: 'auto' | 'manual' | 'skip';
  depends_on?: string[];
  health_url?: string;
  version_check?: string;
  smoke_test?: string;
  rollback?: string;
}

export interface ReleaseConfig {
  components: Record<string, ReleaseComponentConfig>;
}

export interface VersionSyncConfig {
  set?: Array<{ path: string; json_field: string }>;
  replace?: Array<{ path: string; pattern: string; value: '{version}' | '{majorMinor}' }>;
  command?: string;
  command_cwd?: string;
  command_image?: string;
  expect?: Array<{ path: string; pattern: string }>;
  commit_message?: string;
  push?: string[];
}

export type VersionSyncValidationResult =
  | { ok: true; config: VersionSyncConfig }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pathEscapesProjectRoot(path: string): boolean {
  const root = resolve('/project');
  const resolvedPath = resolve(root, path);
  return resolvedPath !== root && !resolvedPath.startsWith(`${root}/`);
}

export function validateVersionSyncConfig(raw: unknown): VersionSyncValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['version_sync must be an object'] };
  }

  const errors: string[] = [];
  const validatePath = (field: string, value: unknown): value is string => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      errors.push(`${field} must be a non-empty string`);
      return false;
    }
    if (pathEscapesProjectRoot(value)) {
      errors.push(`${field} must not escape the project root`);
      return false;
    }
    return true;
  };

  if (raw.set !== undefined) {
    if (!Array.isArray(raw.set)) {
      errors.push('version_sync.set must be an array');
    } else {
      raw.set.forEach((entry, index) => {
        if (!isRecord(entry)) {
          errors.push(`version_sync.set[${index}] must be an object`);
          return;
        }
        validatePath(`version_sync.set[${index}].path`, entry.path);
        if (typeof entry.json_field !== 'string' || entry.json_field.trim().length === 0) {
          errors.push(`version_sync.set[${index}].json_field must be a non-empty string`);
        }
      });
    }
  }

  if (raw.replace !== undefined) {
    if (!Array.isArray(raw.replace)) {
      errors.push('version_sync.replace must be an array');
    } else {
      raw.replace.forEach((entry, index) => {
        if (!isRecord(entry)) {
          errors.push(`version_sync.replace[${index}] must be an object`);
          return;
        }
        validatePath(`version_sync.replace[${index}].path`, entry.path);
        if (typeof entry.pattern !== 'string' || entry.pattern.length === 0) {
          errors.push(`version_sync.replace[${index}].pattern must be a non-empty string`);
        } else if (entry.pattern.length > 512) {
          errors.push(`version_sync.replace[${index}].pattern must be at most 512 characters`);
        } else if ((entry.pattern.match(/\(\?<version>/g) ?? []).length !== 1) {
          errors.push(`version_sync.replace[${index}].pattern must contain exactly one named capture (?<version>...)`);
        } else {
          try {
            new RegExp(entry.pattern, 'd');
          } catch {
            errors.push(`version_sync.replace[${index}].pattern must be a valid regular expression`);
          }
        }
        if (entry.value !== '{version}' && entry.value !== '{majorMinor}') {
          errors.push(`version_sync.replace[${index}].value must be {version} or {majorMinor}`);
        }
      });
    }
  }

  if (raw.expect !== undefined) {
    if (!Array.isArray(raw.expect)) {
      errors.push('version_sync.expect must be an array');
    } else {
      raw.expect.forEach((entry, index) => {
        if (!isRecord(entry)) {
          errors.push(`version_sync.expect[${index}] must be an object`);
          return;
        }
        validatePath(`version_sync.expect[${index}].path`, entry.path);
        if (typeof entry.pattern !== 'string' || entry.pattern.length === 0) {
          errors.push(`version_sync.expect[${index}].pattern must be a non-empty string`);
          return;
        }
        if (entry.pattern.length > 512) {
          errors.push(`version_sync.expect[${index}].pattern must be at most 512 characters`);
          return;
        }
        try {
          new RegExp(entry.pattern);
        } catch {
          errors.push(`version_sync.expect[${index}].pattern must be a valid regular expression`);
        }
      });
    }
  }
  if (raw.expect === undefined || (Array.isArray(raw.expect) && raw.expect.length === 0)) {
    errors.push('version_sync.expect must contain at least one entry');
  }

  if (
    Array.isArray(raw.replace)
    && raw.replace.length > 0
    && (typeof raw.command !== 'string' || raw.command.trim().length === 0)
  ) {
    errors.push('version_sync.command is required when version_sync.replace is set');
  }

  if (raw.command !== undefined) {
    if (typeof raw.command !== 'string' || raw.command.trim().length === 0) {
      errors.push('version_sync.command must be a non-empty string');
    } else if (/[\r\n]/.test(raw.command)) {
      errors.push('version_sync.command must be a single command line');
    }
  }

  if (raw.command_cwd !== undefined) {
    validatePath('version_sync.command_cwd', raw.command_cwd);
  }

  if (raw.command_image !== undefined) {
    if (
      typeof raw.command_image !== 'string'
      || raw.command_image.length > 255
      || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(raw.command_image)
    ) {
      errors.push('version_sync.command_image must be a valid container image reference');
    }
  } else if (
    typeof raw.command === 'string'
    && raw.command.trim().length > 0
    && !/[\r\n]/.test(raw.command)
  ) {
    errors.push('version_sync.command_image is required when version_sync.command is set');
  }

  if (raw.commit_message !== undefined) {
    if (typeof raw.commit_message !== 'string' || raw.commit_message.trim().length === 0) {
      errors.push('version_sync.commit_message must be a non-empty string');
    }
  }

  if (raw.push !== undefined) {
    if (!Array.isArray(raw.push)) {
      errors.push('version_sync.push must be an array');
    } else {
      raw.push.forEach((path, index) => validatePath(`version_sync.push[${index}]`, path));
    }
  }
  if (raw.push === undefined || (Array.isArray(raw.push) && raw.push.length === 0)) {
    errors.push('version_sync.push must contain at least one repository');
  }

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, config: raw as VersionSyncConfig };
}

/** Gauntlet lane roles (PAN-4223): mirrors LANE_ROLES without importing it (an import cycle); lanes/config.ts checks they agree. */
export const GAUNTLET_ROLE_KEYS = ['builder', 'critic', 'verifier', 'play', 'orchestrator'] as const;

export interface GauntletRoleConfig {
  model?: string;
  harness?: string;
  effort?: string;
}

/** Gauntlet lanes (.pan/drafts/pan-4223.md). All optional; defaults are applied by resolveLaneConfig. */
export interface GauntletConfig {
  /** Absolute path under $HOME. Default: <dirname(path)>/<basename(path)>-lanes. */
  lanes_root?: string;
  /** Default: origin/<workspace.default_branch ?? 'main'>. */
  base_ref?: string;
  /** git sparse-checkout --no-cone patterns applied to builder worktrees. */
  sparse_checkout?: string[];
  roles?: Partial<Record<(typeof GAUNTLET_ROLE_KEYS)[number], GauntletRoleConfig>>;
}

export type GauntletValidationResult =
  | { ok: true; config: GauntletConfig }
  | { ok: false; errors: string[] };

export function validateGauntletConfig(raw: unknown): GauntletValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['gauntlet must be an object'] };
  }

  const errors: string[] = [];
  if (raw.lanes_root !== undefined && (typeof raw.lanes_root !== 'string' || !isAbsolute(raw.lanes_root))) {
    errors.push('gauntlet.lanes_root must be an absolute path');
  }
  if (raw.base_ref !== undefined && (typeof raw.base_ref !== 'string' || raw.base_ref.trim() === '')) {
    errors.push('gauntlet.base_ref must be a non-empty string');
  }
  if (raw.sparse_checkout !== undefined) {
    if (!Array.isArray(raw.sparse_checkout)) {
      errors.push('gauntlet.sparse_checkout must be an array of non-empty strings');
    } else {
      raw.sparse_checkout.forEach((pattern, index) => {
        if (typeof pattern !== 'string' || pattern.trim() === '') {
          errors.push(`gauntlet.sparse_checkout[${index}] must be a non-empty string`);
        }
      });
    }
  }
  if (raw.roles !== undefined) {
    if (!isRecord(raw.roles)) {
      errors.push('gauntlet.roles must be an object');
    } else {
      for (const [role, roleConfig] of Object.entries(raw.roles)) {
        if (!(GAUNTLET_ROLE_KEYS as readonly string[]).includes(role)) {
          errors.push(`gauntlet.roles.${role} is not a lane role (expected one of: ${GAUNTLET_ROLE_KEYS.join(', ')})`);
          continue;
        }
        if (!isRecord(roleConfig)) {
          errors.push(`gauntlet.roles.${role} must be an object`);
          continue;
        }
        for (const field of ['model', 'harness', 'effort'] as const) {
          const value = roleConfig[field];
          if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
            errors.push(`gauntlet.roles.${role}.${field} must be a non-empty string`);
          }
        }
      }
    }
  }

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, config: raw as GauntletConfig };
}

/**
 * Project configuration
 */
export interface ProjectConfig {
  name: string;
  path: string;
  /** Issue prefix for identifier construction (e.g., "PAN" → PAN-123) */
  issue_prefix?: string;
  github_repo?: string;  // e.g. "owner/repo"
  /** PAN-8020: the GitHub repository of the tickets when it is not `github_repo` (`projects/issues-repo.ts`). */
  issues_repo?: string;
  gitlab_repo?: string;  // e.g. "group/repo"
  /**
   * PAN-5161: sidebar owner group label. Display only; it never changes which
   * identity acts on a repository. Unset: the GitHub owner, then the GitLab group.
   */
  owner?: string;
  /** Tracker type for this project. Affects ID parsing and state management. */
  tracker?: 'linear' | 'github' | 'gitlab' | 'rally' | 'jira';
  /**
   * Custom regex pattern for issue ID parsing. Must have two capture groups:
   * group 1 = prefix, group 2 = number. Example: "^(PROJ)-(\\d+)$"
   */
  issue_pattern?: string;
  /**
   * Multiple prefixes that map to this project.
   * For Rally: ['F', 'US', 'DE', 'TA'] — all artifact types route here.
   * For standard trackers: usually just one prefix via issue_prefix.
   */
  issue_prefixes?: string[];
  issue_routing?: IssueRoutingRule[];
  /** Workspace configuration */
  workspace?: WorkspaceConfig;
  /** Test configuration by name */
  tests?: Record<string, TestConfig>;
  /** Custom command to create workspaces (e.g., infra/new-feature for MYN) */
  workspace_command?: string;
  /** Custom command to remove workspaces */
  workspace_remove_command?: string;
  /** Rally project OID (e.g., "/project/822404704163") for per-project Rally scoping */
  rally_project?: string;
  jira?: import('./tracker/jira-config.js').JiraProjectConfig; // PAN-5152
  /** Specialist agent configuration */
  specialists?: SpecialistConfig;
  /** Path to the project's OKF knowledge bundle. Relative paths resolve from the project path. */
  knowledge_repo?: string;
  /** Per-project foreman/swarm settings. */
  swarm?: SwarmConfig;
  /**
   * PAN-1695: per-project auto-merge default for issues with no explicit
   * per-issue setting. 'auto' = auto-merge when ready, 'hold' = hold for UAT.
   * Unset = fall through to the global require-UAT setting.
   */
  auto_merge_default?: 'auto' | 'hold';
  /** PAN-6070: `true` opts a polyrepo project in to automatic merge-set merges; unset, none merge on their own. */
  auto_merge_polyrepo?: boolean;
  /**
   * PAN-1696: per-project merge-train opt-out. The global merge_train.enabled
   * flag is the master switch (PAN-4753 R6): 'disabled' turns the train off for
   * this project only; 'enabled' and absent both follow the global flag. With
   * the train on, normal-priority PRs batch and ready siblings are rebased after
   * a merge; with it off, every ready PR merges on its own.
   */
  merge_train?: 'enabled' | 'disabled';
  /** Merge checks: pre-push quality gates and main-verification fallback requirements. */
  quality_gates?: Record<string, QualityGateConfig>; main_verify_required_checks?: string[]; verification?: ProjectVerificationConfig; feedback?: import('./cloister/factory-signals-model.js').ProjectFeedbackConfig;
  /** Version-string propagation performed after a UAT batch merge. */
  version_sync?: VersionSyncConfig;
  /** Release components and rollout checks for coordinated post-merge release. */
  release?: ReleaseConfig;
  /**
   * PAN-2555: publish/release pipeline visibility on the Command Deck.
   * `npm_packages` lists published package names (inferred from the project
   * root package.json name when unset and not private); `release_workflow`
   * names the tag-triggered workflow file (inferred as release.yml when the
   * file exists in the checkout).
   */
  publish?: {
    npm_packages?: string[];
    release_workflow?: string;
  };
  /** Package manager for dependency installation in workspaces (bun, npm, pnpm) */
  package_manager?: 'bun' | 'npm' | 'pnpm';
  /** Local workspace packages that need building before quality gates (e.g., @overdeck/contracts) */
  workspace_packages?: Array<{ path: string; build_command: string }>;
  /**
   * Directory name for xBRIEF lifecycle directories (proposed/active/completed/cancelled).
   * Defaults to "vbrief". Relative to the project root.
   */
  vbrief_dir?: string;
  /**
   * Path to the repo where per-project cost WAL files live.
   * Defaults to `path` (the project repo itself).
   * For polyrepo setups, point this at the docs/shared repo.
   */
  events_repo?: string;
  /**
   * Subdirectory within events_repo where cost JSONL files are stored.
   * Defaults to ".pan/events".
   */
  events_path?: string;
  /**
   * PAN-1908: infra-repo declaration for git-backed per-issue permanent records.
   * Defaults to the project repo itself (monorepo) when absent.
   */
  pan_records?: PanRecordsConfig;
  /** PAN-4223: gauntlet lanes config (lanes root, base ref, sparse checkout, per-role model/harness/effort). */
  gauntlet?: GauntletConfig;
  /**
   * Per-project default reasoning effort, below role/sub-role/tier/plan/item
   * in resolveEffort's precedence but above the global default. resolveEffort
   * ignores a non-canonical value here with a warning rather than failing —
   * this is config, not a validated schema.
   */
  effort?: EffortLevel;
  /** PAN-5061: MCP servers for this project's agents (role `mcpServers:` shape) and the Claude `--strict-mcp-config` opt-in; see src/lib/projects/project-mcp.ts. */
  mcp_servers?: unknown; mcp_strict?: boolean; commit_trailers?: boolean; // PAN-6715: false = shims add no Overdeck-* trailer
  commit_project_artifacts?: boolean; // PAN-6945: true commits+pushes project-level .pan files; false keeps them local; unset = upstream decides
  push_policy?: unknown; // PAN-7128: parsed by projects/push-policy.ts
  status_owner?: 'overdeck' | 'tracker'; // PAN-7108: 'tracker' = Overdeck never writes a Jira, Linear or Rally ticket's status
  budget?: unknown; // PAN-6517: parsed by parseProjectBudget in cloister/factory-limits.ts
}

/** Resolve the issue prefix for a project. */
export function getIssuePrefix(config: ProjectConfig): string | undefined {
  return config.issue_prefix;
}

export function getProjectSwarmHotspots(project: ProjectConfig | null | undefined): string[] {
  return Array.isArray(project?.swarm?.hotspots)
    ? project.swarm.hotspots.filter((hotspot): hotspot is string => typeof hotspot === 'string' && hotspot.length > 0)
    : [];
}

/**
 * Full projects configuration file
 */
export interface ProjectsConfig {
  projects: Record<string, ProjectConfig>;
}

/**
 * Resolved project info for workspace creation
 */
export interface ResolvedProject {
  projectKey: string;
  projectName: string;
  projectPath: string;
  linearTeam?: string;
}

export type ProjectRenameErrorReason = 'not-found' | 'empty' | 'conflict';

export class ProjectRenameError extends Error {
  constructor(
    readonly reason: ProjectRenameErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectRenameError';
  }
}

interface ProjectRenamePlan {
  key: string;
  name: string;
  config: ProjectsConfig;
  changed: boolean;
}

// Re-parse projects.yaml only when its mtime changes. Re-reading it on every
// resolver call consumed ~50% of the server's non-idle CPU and caused event-loop
// stalls.
let _projectsCache: { mtime: number; config: ProjectsConfig } | null = null;

export function invalidateProjectsConfigCache(): void {
  _projectsCache = null;
  resetProjectsStatCheck();
  notifyProjectsConfigInvalidated();
}

/** PAN-5743: a YAML parse error quotes the file's lines, so only its code and position leave here. */
const projectsParseMessage = (cause: unknown): string =>
  cause instanceof Error && !cause.name.startsWith('YAML') ? cause.message : configLoadErrorSummary(cause);

/** PAN-8059: `projects:` without a value, which is what `pan project init` writes, is an empty registry. */
function parseProjectsYaml(content: string): ProjectsConfig | null {
  const config = parseYaml(content) as ProjectsConfig | null;
  if (config && config.projects === null) config.projects = {};
  return config;
}

export function loadProjectsConfigSync(): ProjectsConfig {
  const now = Date.now();
  if (_projectsCache && projectsStatFresh(now)) return _projectsCache.config;
  if (!existsSync(PROJECTS_CONFIG_FILE)) {
    return { projects: {} };
  }

  try {
    const mtime = statSync(PROJECTS_CONFIG_FILE).mtimeMs;
    markProjectsStatChecked(now);
    if (_projectsCache && _projectsCache.mtime === mtime) {
      return _projectsCache.config;
    }
    const content = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
    const config = parseProjectsYaml(content) || { projects: {} };
    _projectsCache = { mtime, config };
    return config;
  } catch (error: any) {
    console.error(`Failed to parse projects.yaml: ${projectsParseMessage(error)}`);
    throw String(error?.name).startsWith('YAML') ? new Error(`Failed to parse projects.yaml: ${projectsParseMessage(error)}`) : error;
  }
}

export interface ProjectsConfigMutation<T> {
  config: ProjectsConfig;
  result: T;
  changed: boolean;
}

function parseProjectsConfigForUpdate(content: string): ProjectsConfig {
  try {
    const config = parseProjectsYaml(content);
    if (!config || typeof config !== 'object' || !config.projects || typeof config.projects !== 'object') {
      throw new Error('projects.yaml must contain a projects mapping');
    }
    return config;
  } catch (cause) {
    throw new ConfigParseError({
      path: PROJECTS_CONFIG_FILE,
      message: projectsParseMessage(cause),
    });
  }
}

/** The text to write for `config`: only the changed lines differ, so comments survive (PAN-8059). */
function projectsYamlFor(content: string, config: ProjectsConfig): string {
  const edited = editProjectsYaml(content, config);
  if (!edited.keptLayout) {
    console.warn('projects.yaml: this change could not keep the comments and layout; the file was written from its values.');
  }
  return edited.content;
}

function updateProjectsConfigSync<T>(
  transform: (config: ProjectsConfig) => ProjectsConfigMutation<T>,
): T {
  const result = updateProjectsConfigTextSync(PROJECTS_CONFIG_FILE, 'projects: {}\n', content => {
    const mutation = transform(parseProjectsConfigForUpdate(content));
    return {
      content: mutation.changed ? projectsYamlFor(content, mutation.config) : content,
      result: mutation.result,
    };
  });
  invalidateProjectsConfigCache();
  return result;
}

export async function updateProjectsConfigAsync<T>(
  transform: (config: ProjectsConfig) => ProjectsConfigMutation<T>,
): Promise<T> {
  const result = await updateProjectsConfigText(PROJECTS_CONFIG_FILE, 'projects: {}\n', content => {
    const mutation = transform(parseProjectsConfigForUpdate(content));
    return {
      content: mutation.changed ? projectsYamlFor(content, mutation.config) : content,
      result: mutation.result,
    };
  });
  invalidateProjectsConfigCache();
  return result;
}

/**
 * Save projects configuration
 */
export function saveProjectsConfig(config: ProjectsConfig): void {
  updateProjectsConfigTextSync(PROJECTS_CONFIG_FILE, '', content => ({
    content: content === '' ? stringifyYaml(config, { indent: 2 }) : projectsYamlFor(content, config),
    result: undefined,
  }));
  invalidateProjectsConfigCache();
}

/**
 * Get a list of all registered projects
 */
export function listProjectsSync(): Array<{ key: string; config: ProjectConfig }> {
  const config = loadProjectsConfigSync();
  return Object.entries(config.projects).map(([key, projectConfig]) => ({
    key,
    config: projectConfig,
  }));
}

/** Resolve the registered project that contains `cwd` (request path; reads projects.yaml asynchronously). */
export async function resolveProjectKeyForCwdAsync(cwd: string): Promise<string | null> {
  const projects = Object.fromEntries((await listProjectsAsync()).map(({ key, config }) => [key, config]));
  return (await findContainingProjectAsync(projects, cwd))?.[0] ?? null;
}

/**
 * Add or update a project in the registry
 */
export function registerProject(key: string, projectConfig: ProjectConfig): void {
  updateProjectsConfigSync(config => {
    config.projects[key] = projectConfig;
    return { config, result: undefined, changed: true };
  });
}

/**
 * PAN-1695: set or clear a project's auto-merge default. `value === null`
 * removes the field so the project falls through to the global require-UAT
 * setting. Preserves all other project config.
 */
function setProjectAutoMergeDefaultMutation(
  config: ProjectsConfig,
  key: string,
  value: 'auto' | 'hold' | null,
): ProjectsConfigMutation<void> {
  const project = config.projects[key];
  if (!project) throw new Error(`Unknown project: ${key}`);
  const updated: ProjectConfig = { ...project };
  if (value === null) delete updated.auto_merge_default;
  else updated.auto_merge_default = value;
  config.projects[key] = updated;
  return { config, result: undefined, changed: true };
}

export async function setProjectAutoMergeDefault(key: string, value: 'auto' | 'hold' | null): Promise<void> {
  await updateProjectsConfigAsync(config => setProjectAutoMergeDefaultMutation(config, key, value));
}

function prepareProjectRename(
  config: ProjectsConfig,
  projectIdentifier: string,
  newName: string,
): ProjectRenamePlan | ProjectRenameError {
  const key = config.projects[projectIdentifier]
    ? projectIdentifier
    : Object.entries(config.projects).find(([, project]) => project.name === projectIdentifier)?.[0];
  if (!key) {
    return new ProjectRenameError('not-found', `Unknown project: ${projectIdentifier}`);
  }

  const project = config.projects[key]!;
  const name = newName.trim();
  if (!name) {
    return new ProjectRenameError('empty', 'Project name must not be empty');
  }
  if (name === project.name) {
    return { key, name, config, changed: false };
  }

  const normalizedName = name.toLowerCase();
  for (const [otherKey, otherProject] of Object.entries(config.projects)) {
    if (otherKey === key) continue;
    if (otherKey.toLowerCase() === normalizedName || otherProject.name.toLowerCase() === normalizedName) {
      return new ProjectRenameError(
        'conflict',
        `Project name '${name}' conflicts with existing project '${otherKey}'`,
      );
    }
  }

  return {
    key,
    name,
    config: {
      ...config,
      projects: {
        ...config.projects,
        [key]: { ...project, name },
      },
    },
    changed: true,
  };
}

function setProjectSwarmPolicyMutation(
  config: ProjectsConfig,
  key: string,
  value: Omit<SwarmConfig, 'hotspots'> | null,
): ProjectsConfigMutation<void> {
  const project = config.projects[key];
  if (!project) throw new Error(`Unknown project: ${key}`);
  const updated: ProjectConfig = { ...project };
  const hotspots = project.swarm?.hotspots;
  if (value === null && !hotspots?.length) delete updated.swarm;
  else updated.swarm = { ...(hotspots?.length ? { hotspots } : {}), ...(value ?? {}) };
  config.projects[key] = updated;
  return { config, result: undefined, changed: true };
}

export async function setProjectSwarmPolicy(
  key: string,
  value: Omit<SwarmConfig, 'hotspots'> | null,
): Promise<void> {
  await updateProjectsConfigAsync(config => setProjectSwarmPolicyMutation(config, key, value));
}

/**
 * PAN-1696: Set or clear the per-project merge-train override.
 * Pass 'enabled' or 'disabled' to override the global flag, or null to use the global setting.
 */
function setProjectMergeTrainMutation(
  config: ProjectsConfig,
  key: string,
  value: 'enabled' | 'disabled' | null,
): ProjectsConfigMutation<void> {
  const project = config.projects[key];
  if (!project) throw new Error(`Unknown project: ${key}`);
  const updated: ProjectConfig = { ...project };
  if (value === null) delete updated.merge_train;
  else updated.merge_train = value;
  config.projects[key] = updated;
  return { config, result: undefined, changed: true };
}

export async function setProjectMergeTrain(key: string, value: 'enabled' | 'disabled' | null): Promise<void> {
  await updateProjectsConfigAsync(config => setProjectMergeTrainMutation(config, key, value));
}

/**
 * Remove a project from the registry
 */
export function unregisterProject(key: string): boolean {
  return updateProjectsConfigSync(config => {
    if (!config.projects[key]) return { config, result: false, changed: false };
    delete config.projects[key];
    return { config, result: true, changed: true };
  });
}

/**
 * Extract Linear team prefix from an issue ID.
 * Supports standard (MIN-123), Rally (F29698), and custom formats.
 * @deprecated Use extractPrefix from issue-id.ts for unified parsing
 */
export function extractTeamPrefix(issueId: string): string | null {
  return extractPrefix(issueId);
}

/**
 * Find project by workspace path: the project whose root contains it, deepest
 * root first. `~` is expanded and symlinks resolved on both sides (PAN-4046).
 * Used to resolve the tracker (GitHub/GitLab) from a workspace directory.
 */
export function findProjectByPath(workspacePath: string): ProjectConfig | null {
  return findContainingProject(loadProjectsConfigSync().projects, workspacePath)?.[1] ?? null;
}


/**
 * Resolve the correct project path for an issue based on labels
 *
 * @param project - The project config
 * @param labels - Array of label names from the Linear issue
 * @returns The resolved path (may differ from project.path based on routing rules)
 */
/**
 * PAN-1908: resolve the plan-home checkout path and `.pan` subdir for a project.
 *
 * - monorepo / missing pan_records: repoPath = root, recordsPath = .pan
 * - polyrepo with pan_records.repo: look up named repo in workspace.repos[]
 * - pan_records.repo = ".": repoPath = root
 *
 * `root` defaults to the registered project checkout. Callers that work inside
 * a worktree pass that worktree so the polyrepo sub-repo resolves relative to
 * it, and the artifacts land on the branch the agent is committing (PAN-3917).
 */
export function resolveInfraRepo(project: ProjectConfig, root: string = project.path): {
  repoPath: string;
  recordsPath: string;
} {
  const recordsPath = project.pan_records?.path ?? '.pan';
  const repoName = project.pan_records?.repo;

  if (!repoName || repoName === '.') {
    return { repoPath: root, recordsPath };
  }

  const repos = project.workspace?.repos ?? [];
  const matching = repos.find(r => r.name === repoName);
  if (!matching) {
    throw new Error(
      `Project pan_records.repo "${repoName}" not found in workspace.repos. ` +
      `Available repos: ${repos.map(r => r.name).join(', ') || 'none'}`
    );
  }

  return { repoPath: resolve(root, matching.path), recordsPath };
}

export function resolveProjectPath(project: ProjectConfig, labels: string[] = []): string {
  if (!project.issue_routing || project.issue_routing.length === 0) {
    return project.path;
  }

  // Normalize labels to lowercase for comparison
  const normalizedLabels = labels.map(l => l.toLowerCase());

  // First, check label-based routing rules
  for (const rule of project.issue_routing) {
    if (rule.labels && rule.labels.length > 0) {
      const ruleLabels = rule.labels.map(l => l.toLowerCase());
      const hasMatch = ruleLabels.some(label => normalizedLabels.includes(label));
      if (hasMatch) {
        return rule.path;
      }
    }
  }

  // Then, find default rule
  for (const rule of project.issue_routing) {
    if (rule.default) {
      return rule.path;
    }
  }

  // Fall back to project path
  return project.path;
}

/**
 * PAN-7807: the projects that claim an issue prefix, in registry order. For facts that belong to the
 * prefix (tracker, site, status owner). The project of one ticket is `resolveProjectFromIssueSync`.
 */
export function projectsForPrefix(prefix: string, config?: ProjectsConfig): Array<{ key: string; config: ProjectConfig }> {
  const projects = (config ?? loadProjectsConfigSync()).projects ?? {};
  const wanted = prefix.toUpperCase();
  const only = projectsPrefixIndex(projects, getIssuePrefix).get(wanted);
  const claimants = prefixSharers(projects, getIssuePrefix).get(wanted) ?? (only ? [only] : []);
  return claimants.map(({ key, project }) => ({ key, config: project }));
}

/** The one lookup behind both resolver variants. PAN-6440: a map lookup, not a scan over every project. */
function resolveIssueIn(config: ProjectsConfig, issueId: string, labels: string[]): ResolvedProject | null {
  const parsed = parseIssueId(issueId);
  if (!parsed) return null;
  const projects = config.projects ?? {};
  const sharers = prefixSharers(projects, getIssuePrefix).get(parsed.prefix);
  const entry = sharers ? homeAmongSharers(issueId, sharers) : projectsPrefixIndex(projects, getIssuePrefix).get(parsed.prefix);
  if (!entry) return null;
  return {
    projectKey: entry.key,
    projectName: entry.project.name,
    projectPath: resolveProjectPath(entry.project, labels),
    linearTeam: entry.linearTeam,
  };
}

/**
 * The project a ticket runs in (and its path for the optional labels).
 *
 * PAN-7807: when several projects share the prefix, this is the ticket's home: the stored one, else
 * the one sharer that has its workspace. Null then means that no home was chosen, so a reader skips
 * the ticket and a door refuses with `requireIssueHome` (`issue-home.ts`).
 *
 * @param issueId - Issue ID in any supported format (e.g., "MIN-123", "F29698")
 * @param labels - Optional array of label names
 * @param config - Optional config snapshot to resolve against; defaults to `loadProjectsConfigSync()`
 */
export function resolveProjectFromIssueSync(
  issueId: string,
  labels: string[] = [],
  config?: ProjectsConfig,
): ResolvedProject | null {
  return resolveIssueIn(config ?? loadProjectsConfigSync(), issueId, labels);
}

/**
 * Get a project by key
 */
export function getProjectSync(key: string): ProjectConfig | null {
  const config = loadProjectsConfigSync();
  return config.projects[key] || null;
}

/**
 * Check if projects.yaml exists and has any projects
 */
export function hasProjects(): boolean {
  const config = loadProjectsConfigSync();
  return Object.keys(config.projects).length > 0;
}

/**
 * Initialize projects.yaml with example configuration
 */
export function initializeProjectsConfig(): void {
  if (existsSync(PROJECTS_CONFIG_FILE)) {
    console.log(`Projects config already exists at ${PROJECTS_CONFIG_FILE}`);
    return;
  }

  const exampleYaml = `# Overdeck Project Registry
# Maps Linear teams to project paths for workspace creation

projects:
  # Example: Mind Your Now project
  # myn:
  #   name: "Mind Your Now"
  #   path: /home/user/projects/myn
  #   linear_team: MIN
  #   issue_routing:
  #     # Route docs/marketing issues to docs repo
  #     - labels: [docs, marketing, seo, landing-pages]
  #       path: /home/user/projects/myn/docs
  #     # Default: main repo
  #     - default: true
  #       path: /home/user/projects/myn
  #   specialists:
  #     context_runs: 5
  #     digest_model: null  # Use same model as specialist
  #     retention:
  #       max_days: 30
  #       max_runs: 50
  #     prompts:
  #       review-agent: |
  #         Pay special attention to:
  #         - Database migration safety
  #         - API backward compatibility
  #   quality_gates:
  #     typecheck:
  #       command: npm run typecheck
  #       required: true
  #     lint:
  #       command: npm run lint
  #       required: true
  #     test:
  #       # Keep per-change gates fast. Put e2e/Playwright in CI-only or @slow tiers.
  #       command: npx vitest run --changed {{CHANGED_BASE}}
  #       required: true

  # Example: Overdeck itself
  # overdeck:
  #   name: "Overdeck"
  #   path: /home/user/projects/overdeck
  #   linear_team: PAN
`;

  withProjectsConfigWriteSync(PROJECTS_CONFIG_FILE, () => {
    if (!existsSync(PROJECTS_CONFIG_FILE)) {
      atomicWriteProjectsConfigSync(PROJECTS_CONFIG_FILE, exampleYaml);
    }
  });
  console.log(`Created example projects config at ${PROJECTS_CONFIG_FILE}`);
}

// ─── Effect API ───────────────────────────────────────────────────────────────

/**
 * Effect variant of {@link loadProjectsConfigSync}.
 *
 * Reuses the mtime-cache from the sync implementation but reads the YAML
 * asynchronously when a cache miss occurs. Parse failures surface as
 * `ConfigParseError` instead of being swallowed.
 */
export const loadProjectsConfig = (): Effect.Effect<ProjectsConfig, ConfigParseError | FsError> =>
  Effect.gen(function* () {
    // The single `stat` doubles as the existence check. An `existsSync`
    // preflight here would put a synchronous syscall on the dashboard's event
    // loop for every live resolve, which is exactly what this loader exists to
    // avoid — and it ran ahead of the mtime cache, so nothing short-circuited
    // it (PAN-3330 review).
    const mtime = yield* Effect.tryPromise({
      try: async (): Promise<number | null> => {
        try {
          return (await stat(PROJECTS_CONFIG_FILE)).mtimeMs;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
          throw cause;
        }
      },
      catch: (cause) =>
        new FsError({ path: PROJECTS_CONFIG_FILE, operation: 'stat', cause }),
    });
    if (mtime === null) return { projects: {} } as ProjectsConfig;
    if (_projectsCache && _projectsCache.mtime === mtime) {
      return _projectsCache.config;
    }
    const content = yield* Effect.tryPromise({
      try: () => readFile(PROJECTS_CONFIG_FILE, 'utf-8'),
      catch: (cause) =>
        new FsError({ path: PROJECTS_CONFIG_FILE, operation: 'readFile', cause }),
    });
    const config = yield* Effect.try({
      try: () => parseProjectsYaml(content) || { projects: {} },
      catch: (cause) =>
        new ConfigParseError({
          path: PROJECTS_CONFIG_FILE,
          message: projectsParseMessage(cause),
        }),
    });
    _projectsCache = { mtime, config };
    return config;
  });

/**
 * Async variant of {@link listProjectsSync}, for server-reachable callers.
 *
 * `listProjectsSync` reads and parses projects.yaml on the calling thread; on
 * the dashboard's single event loop that stalls every other request
 * (PAN-3330 review).
 */
export async function listProjectsAsync(): Promise<Array<{ key: string; config: ProjectConfig }>> {
  const config = await Effect.runPromise(loadProjectsConfig());
  return Object.entries(config.projects).map(([key, projectConfig]) => ({ key, config: projectConfig }));
}

/**
 * Rename a project's display name by registration key or exact display name.
 * Loads and persists the registry once so long-lived callers avoid sync I/O.
 */
export async function renameProject(
  projectIdentifier: string,
  newName: string,
): Promise<{ key: string; name: string }> {
  try {
    return await updateProjectsConfigAsync(config => {
      const plan = prepareProjectRename(config, projectIdentifier, newName);
      if (plan instanceof ProjectRenameError) throw plan;
      return {
        config: plan.config,
        result: { key: plan.key, name: plan.name },
        changed: plan.changed,
      };
    });
  } catch (cause) {
    // Rejects only with ProjectRenameError, ConfigParseError or FsError.
    if (cause instanceof ProjectRenameError || cause instanceof ConfigParseError) throw cause;
    throw new FsError({ path: PROJECTS_CONFIG_FILE, operation: 'renameProject', cause });
  }
}

/** Effect variant of {@link resolveProjectFromIssueSync}. */
export const resolveProjectFromIssue = (
  issueId: string,
  labels: string[] = [],
): Effect.Effect<ResolvedProject | null, ConfigParseError | FsError> =>
  loadProjectsConfig().pipe(Effect.map((config) => resolveIssueIn(config, issueId, labels)));

/** Effect variant of {@link getProjectSync}. */
export const getProject = (key: string): Effect.Effect<ProjectConfig | null, ConfigParseError | FsError> =>
  loadProjectsConfig().pipe(Effect.map((config) => config.projects[key] || null));
