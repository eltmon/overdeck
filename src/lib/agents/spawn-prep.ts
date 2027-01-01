import { getPrimeAgentLauncherFields } from '../prime-agent/launcher-fields.js';
import { requirePrimeAgentSessionFile } from '../runtimes/storage/prime-agent.js';
import { basename, join } from 'path';
import { Effect } from 'effect';
import { getClaudePermissionFlagsString } from '../claude-permissions.js';
import { loadConfigSync } from '../config.js';
import { loadConfigSync as loadYamlConfig } from '../config-yaml.js';
import type { RoleEffort } from '../config-yaml.js';
import { createTrackerFromConfig, createTracker } from '../tracker/factory.js';
import type { IssueState } from '../tracker/interface.js';
import { transitionJiraIssue } from '../tracker/jira-lifecycle.js';
import { trackerStateToJiraTarget } from '../tracker/jira-status.js';
import { githubIssueWriteRefusal } from '../tracker/github-issue-write.js';
import { ticketStatusKeptReason, trackerOwnsStatus } from '../tracker/status-owner.js';
import { findProjectByPath, getIssuePrefix, resolveProjectFromIssueSync } from '../projects.js';
import { codeRepositoryOf, hasOwnTicketsRepository, ticketsRepositoryOf } from '../projects/issues-repo.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { launchWorkspaceEnv } from '../fleet/owner-restrict.js';
import { prepareCodexOverdeckMcp, prepareAgentLaunchAccess } from '../mcp/agent-injection.js';
import { relaunchGitGuardMode } from './worker/git-guard-mode.js';
import { getProviderForModel, setupCredentialFileAuth, clearCredentialFileAuth } from '../providers.js';
import type { ModelId } from '../settings.js';
import { requireModelOverride } from '../model-validation.js';
import type { EffortLevel, EffortSource, MemoryIdentity } from '@overdeck/contracts';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { ensureAutoApproveHookReady } from './hook-readiness.js';
import { readTierOverrides, readWorkspacePlanSync, type TierOverridesMap } from '../xbrief/io.js';
import type { XBriefDocument, XBriefDifficulty, XBriefItem, XBriefItemStatus } from '../xbrief/types.js';
import { type Role } from './agent-state.js';
import { resolveStaffing } from './staffing.js';
import { applyEffectiveDifficulty } from './tier-escalation.js';
import { checkStaffingFitness } from './tier-fitness.js';
import { buildTierFitnessContext } from './tier-fitness-context.js';
import { resolveTieredExecutionEnabled, resolveTieredExecutionEnabledForIssue, type ValidatedTieredExecutionConfig } from './tier-table.js';
import { getMuseLauncherFields } from './muse-launcher-fields.js';
import {
  buildCavemanExports,
  determineModel,
  getProviderEnvForModel,
  getProviderExportsForModel,
} from './provider-env.js';
import {
  claudeSystemPromptFiles,
  getAcpLauncherFields,
  getAgentRuntimeBaseCommand,
  getCodexLauncherFields,
  getKimiCodeLauncherFields,
  getOhmypiLauncherFields,
  inferMemoryProjectId,
  roleAgentDefinitionPath,
  roleSystemPromptInjection, getProviderAuthMode,
} from './runtime-command.js';

export function resolveAgentStartedBy(
  explicit: string | undefined,
  environmentToken = process.env['OVERDECK_AGENT_STARTED_BY'],
): string {
  const resolved = explicit?.trim() || environmentToken?.trim() || '';
  if (!resolved) throw new Error('Agent spawn provenance is required: pass startedBy at the launch entry point.');
  return resolved;
}

export interface SpawnOptions {
  issueId: string;
  workspace: string;
  /** Coding-agent harness (PAN-636). Defaults to 'claude-code' when omitted. */
  harness?: RuntimeName;
  model?: string;
  prompt?: string;
  /**
   * Spawn role. Defaults to 'work'. The 'strike' role is the bypass path that
   * skips plan/review/test/ship and ends with a PR the operator merges — see
   * roles/strike.md.
   * Strike sessions are named `strike-<issue-id>` instead of `agent-<issue-id>`.
   */
  role?: 'work' | 'strike' | 'knowledge';
  difficulty?: XBriefDifficulty;
  agentType?: 'review-agent' | 'test-agent' | 'merge-agent' | 'work-agent';

  // Work type system (PAN-118)
  phase?: 'exploration' | 'implementation' | 'testing' | 'documentation' | 'review-response' | 'planning' | 'synthesis';
  workType?: string; // Explicit work type ID (overrides phase-based detection)

  /**
   * Optional registered slot agent id. Omitted for the default one-work-agent
   * path; set only by spawnRun when launching a per-item slot.
   */
  agentId?: string;
  /** Registered swarm slot index for per-item work-agent spawning. */
  slotIndex?: number;
  /** xBRIEF item id assigned to the registered swarm slot. */
  slotItemId?: string;
  /** Marks the bare parent work agent as the swarm foreman. */
  foreman?: boolean;
  allowHost?: boolean;
  startedBy: string;
  /** True only when planning consent was the release authority for this autonomous work launch. */
  autoSpawnConsentRequired?: boolean;
  /** Claude Code `--effort` level for the spawned session (work/strike). */
  effort?: RoleEffort;
  /** Precedence layer that produced {@link SpawnOptions.effort}; persisted on AgentState. Defaults to 'explicit'. */
  effortSource?: EffortSource;
}

export interface SpawnRunOptions {
  workspace?: string;
  harness?: RuntimeName;
  model?: string;
  prompt?: string;
  agentId?: string;
  /**
   * Sub-role within the review convoy (PAN-1059).
   * When set alongside role='review', each convoy reviewer gets its own
   * isolated tmux session using the code-review-<subRole> agent definition.
   * Values: 'security' | 'correctness' | 'performance' | 'requirements'
   */
  subRole?: string;
  /**
   * Review convoy wiring (PAN-977). When spawning a review sub-role, the
   * synthesis agent id and the reviewer's output path are passed in up front
   * so the generated launcher can own the REVIEWER_READY/FAILED/TIMEOUT signal
   * deterministically on process exit. Persisted onto AgentState too.
   */
  reviewSynthesisAgentId?: string;
  reviewOutputPath?: string;
  /** Run-scoped reviewer metadata persisted before the tmux session launches. */
  reviewRunId?: string;
  reviewDeadlineAt?: string;
  reviewDispatchedAt?: string;
  allowHost?: boolean;
  registerConversation?: boolean;
  effort?: RoleEffort;
  /** Precedence layer that produced {@link SpawnRunOptions.effort}; persisted on AgentState. Defaults to 'explicit'. */
  effortSource?: EffortSource;
  extraEnvExports?: string[];
  resumeSessionId?: string;
  startedBy: string;
  /** True only when planning consent was the release authority for this autonomous work launch. */
  autoSpawnConsentRequired?: boolean;
  /** 1-based registered slot index for per-item work-agent spawning. */
  slotIndex?: number;
  /** xBRIEF item id assigned to this registered slot. Required with slotIndex. */
  slotItemId?: string;
  /** Marks the bare parent work agent as the swarm foreman. */
  foreman?: boolean;
  /** Attempt-specific branch used when a static slot id is safely reused. */
  slotBranch?: string;
  /** Optional per-spawn cap for registered work-agent slots. Defaults to the work-agent governor cap. */
  maxRegisteredSlots?: number;
  /** PAN-3920: agent or conversation that spawned this run (workers); stamped as the `parent` pane token. */
  parentId?: string;
  /** PAN-3920: `read-only` blocks git writes inside the run's workspace. */
  gitGuardMode?: 'default' | 'read-only';
}

export interface RegisteredSlotSpawn {
  agentId: string;
  branch: string;
  workspace: string;
  slotIndex: number;
  slotItemId: string;
}

export function resolveRegisteredSlotSpawn(
  issueId: string,
  baseWorkspace: string,
  options: Pick<SpawnRunOptions, 'slotIndex' | 'slotItemId' | 'slotBranch'>,
): RegisteredSlotSpawn | null {
  const { slotIndex, slotItemId: slotItemIdRaw } = options;
  if (slotIndex === undefined && slotItemIdRaw === undefined) return null;
  if (slotIndex === undefined || slotItemIdRaw === undefined) {
    throw new Error('Registered slot spawn requires both slotIndex and slotItemId.');
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 1) {
    throw new Error(`Registered slot index must be a positive integer; got ${slotIndex}.`);
  }
  const slotItemId = slotItemIdRaw.trim();
  if (!slotItemId) {
    throw new Error('Registered slot spawn requires a non-empty slotItemId.');
  }

  const issueLower = issueId.toLowerCase();
  return {
    agentId: `agent-${issueLower}-slot-${slotIndex}`,
    branch: options.slotBranch ?? `feature/${issueLower}-slot-${slotIndex}`,
    workspace: `${baseWorkspace}-slot-${slotIndex}`,
    slotIndex,
    slotItemId,
  };
}

export interface SlotTierSpawnParams {
  model?: string;
  harness?: RuntimeName;
  tierName?: string;
  /** The slot item's xBRIEF difficulty, when the plan item declares one. */
  difficulty?: XBriefDifficulty;
  /** Single-work path only: deduplicated difficulties across the plan's pending items. */
  planDifficulties?: XBriefDifficulty[];
  /** Single-work path only: pending items that carry a difficulty, as id/difficulty pairs. */
  planItems?: Array<{ id: string; difficulty?: XBriefDifficulty }>;
  /** PAN-2397: true when staffing came from the implicit roles.work tier.
   * Implicit staffing intentionally omits `harness` so the spawn keeps its
   * historical harness handling (provider-default derived from the model). */
  implicit?: boolean;
  /** PAN-3842: when the caller passed an explicit per-spawn model override,
   * the helpers still surface plan difficulty info but leave `model` and
   * `harness` unset so override precedence is preserved. This field echoes
   * the override for clarity in tests and logs. */
  explicitOverride?: string;
  /** PAN-4257: the staffed reasoning effort and its precedence source. Unset
   * on the explicit-model and {} returns (D5) — effort only accompanies a
   * resolved staffing. */
  effort?: EffortLevel;
  effortSource?: EffortSource;
}

/**
 * Tiered-execution model resolution for a registered slot spawn (PAN-1791,
 * fixing PAN-1196's "difficulty captured and ignored"). When tiered execution
 * is enabled for the plan, resolve the slot item's tier through the
 * resolution chain and return its (model, harness) as spawn params so the
 * dispatched bead runs on the tier its difficulty selected.
 *
 * Returns {} — leaving the existing model resolution untouched — when:
 * - tiered execution is disabled (globally and per-plan), or
 * - an explicit per-spawn model override was passed (same precedence as
 *   determineModel: an explicit override outranks routing), or
 * - the item carries no difficulty and no per-bead model override, in which
 *   case the chain's role-default step IS the existing configured
 *   role-default resolution in determineModel (nothing hardcoded here).
 */
export function resolveSlotTierSpawnParams(
  baseWorkspace: string,
  slotItemId: string,
  explicitModel?: string,
  spawnKey?: string,
): SlotTierSpawnParams {
  const doc = readWorkspacePlanSync(baseWorkspace);
  if (!doc) {
    // PAN-3842 (review): under an explicit --model a missing plan never
    // aborts the spawn — return the override marker and let the caller
    // proceed (FR-7 / NonGoal 1).
    if (explicitModel) return { explicitOverride: explicitModel };
    return {};
  }

  // PAN-3842 (review): override path short-circuits BEFORE the missing-item
  // throw so a slot/plan desync under an explicit --model never aborts the
  // spawn (FR-7 / NonGoal 1).
  if (explicitModel) {
    const item = doc.plan.items.find((candidate) => candidate.id === slotItemId);
    return {
      // PAN-3858: warn against the promoted difficulty, not the authored one.
      difficulty: item
        ? (applyEffectiveDifficulty(item, readTierOverrides(baseWorkspace)).metadata?.difficulty as XBriefDifficulty | undefined)
        : undefined,
      explicitOverride: explicitModel,
    };
  }

  const planMetadata = doc?.plan?.metadata;

  // Extract issueId from workspace path: feature-<issueId>
  const workspaceName = basename(baseWorkspace);
  const issueIdMatch = workspaceName.match(/^feature-(.+)$/i);
  const issueId = issueIdMatch ? issueIdMatch[1].toUpperCase() : null;

  const config = loadYamlConfig().config;
  const tiered = config.tieredExecution;
  // Use issue-aware resolver to honor record override (PAN-2383)
  const explicitTableActive = Boolean(
    tiered && (issueId ? resolveTieredExecutionEnabledForIssue(tiered, issueId, planMetadata) : resolveTieredExecutionEnabled(tiered, planMetadata))
  );

  const item = doc.plan.items.find((candidate) => candidate.id === slotItemId);
  if (!item) {
    // With an explicit table active a missing item is a data-integrity signal;
    // otherwise fall back to the historical role-default spawn path.
    if (explicitTableActive) {
      throw new Error(
        `Tiered execution is enabled but item '${slotItemId}' was not found in the plan for ${baseWorkspace}.`,
      );
    }
    return {};
  }

  // PAN-2397 (Always Tiered): staffing ALWAYS resolves — explicit tier table
  // when enabled, else the implicit roles.work tier (same resolveModel +
  // spawnKey as determineModel, so distributions stay deterministic).
  // PAN-3858: recorded promotions must reach staffing.
  const tierOverrides = readTierOverrides(baseWorkspace);
  const staffing = resolveStaffing(item, { planMetadata, spawnKey, config, issueId: issueId ?? undefined, tierOverrides });
  return {
    model: staffing.model,
    harness: staffing.implicit ? undefined : staffing.harness,
    tierName: staffing.tierName,
    implicit: staffing.implicit,
    effort: staffing.effort,
    effortSource: staffing.effortSource,
    // PAN-3858: staffing routed this item by its effective (promoted)
    // difficulty, so the fitness warning must judge the model against the
    // same difficulty.
    difficulty: applyEffectiveDifficulty(item, tierOverrides).metadata?.difficulty as XBriefDifficulty | undefined,
  };
}

/** Difficulty ordering for single-work staffing (PAN-3857 D4). */
const DIFFICULTY_RANK: Readonly<Record<XBriefDifficulty, number>> = {
  trivial: 0,
  simple: 1,
  medium: 2,
  complex: 3,
  expert: 4,
};

/** Statuses getDispatchableItems excludes. The single-work staffing candidate
 * set is the same item set — but ALL of it, not the first dispatchable item. */
const SINGLE_WORK_NON_CANDIDATE_STATUSES = new Set<XBriefItemStatus>(['completed', 'cancelled', 'running', 'blocked']);

/**
 * Effective dispatch difficulty of a plan item (PAN-3857 D4). by_kind routes
 * first — exactly as resolveTier applies it — so a `design` item counts as
 * the highest difficulty that maps to the tier its kind names; otherwise the
 * item's own metadata.difficulty.
 */
function effectiveItemDifficulty(
  item: Pick<XBriefItem, 'metadata'>,
  tiered: Pick<ValidatedTieredExecutionConfig, 'difficultyToTier' | 'byKind'> | undefined,
): XBriefDifficulty | undefined {
  const kind = item.metadata?.kind;
  const kindTierName = kind ? tiered?.byKind?.[kind] : undefined;
  if (kindTierName && tiered) {
    let best: XBriefDifficulty | undefined;
    for (const [difficulty, tierName] of Object.entries(tiered.difficultyToTier)) {
      if (tierName !== kindTierName) continue;
      const candidate = difficulty as XBriefDifficulty;
      if (best === undefined || DIFFICULTY_RANK[candidate] > DIFFICULTY_RANK[best]) best = candidate;
    }
    if (best !== undefined) return best;
  }
  return item.metadata?.difficulty;
}

/**
 * The item the single work agent is staffed for (PAN-3857 D4): the hardest
 * remaining item in the plan. The agent executes the whole plan, so keying on
 * the first dispatchable item misrouted every plan whose hard items come
 * later. Ties break to the earliest item in plan order; items with no
 * resolvable difficulty sort below every ranked item. Recorded tier
 * promotions (PAN-3858) raise an item's effective difficulty before ranking.
 */
function selectStaffingItem(
  doc: XBriefDocument,
  tiered: Pick<ValidatedTieredExecutionConfig, 'difficultyToTier' | 'byKind'> | undefined,
  tierOverrides?: TierOverridesMap,
): XBriefItem | undefined {
  return selectHardestItem(
    doc.plan.items.filter((item) => !SINGLE_WORK_NON_CANDIDATE_STATUSES.has(item.status)),
    tiered,
    tierOverrides,
  );
}

function selectHardestItem(
  items: readonly XBriefItem[],
  tiered: Pick<ValidatedTieredExecutionConfig, 'difficultyToTier' | 'byKind'> | undefined,
  tierOverrides?: TierOverridesMap,
): XBriefItem | undefined {
  let best: XBriefItem | undefined;
  let bestRank = -1;
  for (const item of items) {
    const effectiveItem = tierOverrides ? applyEffectiveDifficulty(item, tierOverrides) : item;
    const difficulty = effectiveItemDifficulty(effectiveItem, tiered);
    const rank = difficulty === undefined ? -1 : DIFFICULTY_RANK[difficulty];
    if (best === undefined || rank > bestRank) {
      best = item;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Statuses excluded from the single-work fitness sweep (PAN-3842). Deliberately
 * NARROWER than SINGLE_WORK_NON_CANDIDATE_STATUSES: that set picks the one item
 * staffing keys on, while this set answers "what will this agent actually
 * touch". A blocked item unblocks and gets worked by the same agent, so its
 * difficulty still belongs in the warning.
 */
const FITNESS_DONE_STATUSES: ReadonlySet<XBriefItemStatus> = new Set<XBriefItemStatus>(['completed', 'cancelled']);

/**
 * Pending-item difficulties for the single-work fitness warning (PAN-3842).
 * Recorded tier promotions (PAN-3858) are applied first, so an item escalated
 * to `expert` is warned about at `expert` — staffing already routes it that
 * way, and reading the raw metadata here would silently under-warn on exactly
 * the items the escalation path just raised.
 */
function collectPlanFitnessItems(
  doc: XBriefDocument,
  tierOverrides: TierOverridesMap,
): { planDifficulties: XBriefDifficulty[]; planItems: Array<{ id: string; difficulty?: XBriefDifficulty }> } {
  const planItems = doc.plan.items
    .filter((candidate) => !FITNESS_DONE_STATUSES.has(candidate.status))
    .map((candidate) => ({
      id: candidate.id,
      difficulty: applyEffectiveDifficulty(candidate, tierOverrides).metadata?.difficulty as XBriefDifficulty | undefined,
    }))
    .filter((candidate): candidate is { id: string; difficulty: XBriefDifficulty } => Boolean(candidate.difficulty));
  return {
    planDifficulties: [...new Set(planItems.map((candidate) => candidate.difficulty))],
    planItems,
  };
}

/**
 * PAN-3842: build the fitness-check payload for a slot spawn. Centralizes
 * the model reassignment + harness fallback so the fitness check always
 * sees the FINAL selected model, and tests can drive the production
 * ordering through this exported helper.
 */
export function resolveSlotSpawnFitness(
  role: Role,
  spawnKey: string,
  tierParams: SlotTierSpawnParams,
  optionsModel: string | undefined,
  optionsHarness: RuntimeName | undefined,
  slotItemId: string,
): {
  staffing: { tierName: string; model?: string; harness?: RuntimeName };
  difficulties: XBriefDifficulty[];
  items: Array<{ id: string; difficulty?: XBriefDifficulty }>;
} {
  // Reassign to the FINAL model — the same step spawn.ts performs after
  // resolveSlotTierSpawnParams so the agent genuinely spawns the staffed
  // model, not the pre-reassignment parent default.
  const finalModel = tierParams.model
    ? determineModel({ model: tierParams.model, role, spawnKey })
    : optionsModel;
  const finalHarness: RuntimeName | undefined = tierParams.model
    ? (tierParams.harness ?? optionsHarness)
    : optionsHarness;

  return {
    staffing: {
      tierName: tierParams.tierName ?? 'default',
      model: finalModel,
      harness: finalHarness,
    },
    difficulties: tierParams.difficulty ? [tierParams.difficulty] : [],
    items: [{ id: slotItemId, difficulty: tierParams.difficulty }],
  };
}

/**
 * PAN-3842: one `[spawn] tier fitness:` console.warn line per fitness warning
 * for the staffed (model, harness) at spawn time. Never throws — a fitness
 * check failure must not prevent a spawn.
 */
export function logTierFitnessAtSpawn(
  label: string,
  staffing: { tierName: string; model?: string; harness?: RuntimeName },
  difficulties: XBriefDifficulty[],
  items: Array<{ id: string; difficulty?: XBriefDifficulty }>,
  log: (line: string) => void = console.warn,
): void {
  if (!staffing.model || difficulties.length === 0) return;
  try {
    const ctx = buildTierFitnessContext(loadYamlConfig().config);
    const warnings = checkStaffingFitness(
      { tierName: staffing.tierName, model: staffing.model, harness: staffing.harness, path: `tier '${staffing.tierName}'` },
      difficulties,
      ctx,
    );
    for (const w of warnings) {
      // List only the items whose difficulty the warning names; fall back to
      // every item so the line never reads "(items: )".
      const offending = items.filter((i) => i.difficulty !== undefined && w.difficulties.includes(i.difficulty));
      const ids = (offending.length > 0 ? offending : items).map((i) => i.id);
      log(`[spawn] tier fitness: ${label} — ${w.message} (items: ${ids.join(', ')}) — PAN-3842`);
    }
  } catch (error) {
    log(`[spawn] tier fitness check skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Tiered-execution model resolution for the single work-agent path.
 * Auto-start and non-swarm issues still run one foreground work agent, and
 * that agent executes the whole plan — so it is staffed for the plan's
 * hardest remaining item (PAN-3857 D4). If tiered execution is enabled for
 * the issue, route the agent through that item's resolved tier; otherwise
 * leave role-default model resolution untouched.
 */
export function resolveSingleWorkTierSpawnParams(
  workspace: string,
  explicitModel?: string,
  spawnKey?: string,
): SlotTierSpawnParams {
  const doc = readWorkspacePlanSync(workspace);
  if (!doc) return {};
  const planMetadata = doc?.plan?.metadata;

  // PAN-3842: an override skips tier selection entirely, so it must also skip
  // staffing. Difficulty still comes off doc.plan.items so the caller warns
  // against the FINAL model; model and harness stay unset so options.model wins.
  if (explicitModel) {
    return {
      ...collectPlanFitnessItems(doc, readTierOverrides(workspace)),
      explicitOverride: explicitModel,
    };
  }

  // Extract issueId from workspace path: feature-<issueId>
  const workspaceName = basename(workspace);
  const issueIdMatch = workspaceName.match(/^feature-(.+)$/i);
  const issueId = issueIdMatch ? issueIdMatch[1].toUpperCase() : null;

  const config = loadYamlConfig().config;
  const tiered = config.tieredExecution;
  const effectiveTieredEnabled = issueId
    ? resolveTieredExecutionEnabledForIssue(tiered, issueId, planMetadata)
    : resolveTieredExecutionEnabled(tiered, planMetadata);

  // PAN-3858: recorded promotions must reach staffing — they raise an item's
  // effective difficulty both when picking the staffing item and when
  // resolving its tier.
  const tierOverrides = readTierOverrides(workspace);
  const item = selectStaffingItem(doc, tiered, tierOverrides);
  if (!item) return {};

  // PAN-2397 (Always Tiered): the single-work path staffs through the same
  // resolver as slots — explicit table when enabled, implicit roles.work
  // tier otherwise. Use issue-aware resolver to honor record override (PAN-2383).
  const staffing = resolveStaffing(item, {
    planMetadata,
    spawnKey,
    issueId: issueId ?? undefined,
    tierOverrides,
    config: { ...config, tieredExecution: { ...tiered, enabled: effectiveTieredEnabled } },
  });
  // PAN-3842: the single agent works the WHOLE plan, so its fitness check runs
  // against every pending item's difficulty (FR-6), not just the one item that
  // selected the tier.
  return {
    model: staffing.model,
    harness: staffing.implicit ? undefined : staffing.harness,
    tierName: staffing.tierName,
    implicit: staffing.implicit,
    effort: staffing.effort,
    effortSource: staffing.effortSource,
    ...collectPlanFitnessItems(doc, tierOverrides),
  };
}

/**
 * Shared tracker resolution logic for issue state transitions.
 *
 * Resolution order (by project tracker type):
 * 1. github_repo → GitHub Issues, in issues_repo when that is another repository (PAN-8020) (takes priority over issue_prefix, since projects
 *    like overdeck use GitHub Issues with a prefix, not Linear)
 * 2. rally_project → Rally
 * 3. issue_prefix (no github_repo) → Linear (covers gitlab+linear and pure-linear projects)
 * 4. gitlab_repo only → warn and skip (GitLab doesn't support label-based state transitions)
 *
 * Precedence rationale: issue_prefix was renamed from linear_team but is now also set on
 * GitHub-hosted projects (e.g. issue_prefix: PAN for overdeck GitHub Issues).
 * github_repo must be checked first so GitHub projects don't misroute to Linear.
 */
async function transitionIssueState(issueId: string, state: IssueState, workspacePath?: string): Promise<void> {
  // Guard: bare numeric IDs (no alphabetic prefix, e.g. "484") must never reach
  // any tracker API. Linear's searchIssues("484") would match MIN-484 in the wrong
  // team. Log a warning and skip — the workspace's project must use prefixed IDs.
  if (/^\d+$/.test(issueId)) {
    console.warn(
      `[agents] Skipping ${state} transition for bare numeric ID "${issueId}" — ` +
      `issue IDs must include a project prefix (e.g. PAN-${issueId}). ` +
      `This workspace was likely created before the pan- prefix convention.`
    );
    return;
  }

  // PAN-7108/PAN-6979: one rule (trackerOwnsStatus) covers both a per-project
  // status_owner: tracker setting and a ticket gathered from existing PRs on
  // Jira, Linear or Rally. Checked before the project-config requirement below,
  // because a gathered ticket's own check needs no project to be registered.
  if (trackerOwnsStatus(issueId)) {
    console.log(`[agents] ${ticketStatusKeptReason(issueId)} (wanted ${state})`);
    return;
  }

  // Resolve the project from workspacePath — its configured tracker is authoritative.
  // Every issue MUST belong to a registered project with a tracker configured.
  const projectConfig = workspacePath ? findProjectByPath(workspacePath) : null;
  if (!projectConfig) {
    throw new Error(`Cannot transition ${issueId}: no project config found for workspace ${workspacePath || '(none)'}. Register the project in projects.yaml.`);
  }

  // PAN-5152: a Jira project's issues live in Jira even when its code is on GitHub.
  if (projectConfig.tracker === 'jira') {
    const outcome = await transitionJiraIssue(issueId, trackerStateToJiraTarget(state));
    console.log(`[agents] ${issueId} → ${state} via Jira: ${outcome.kind}`);
    return;
  }

  // Project has a GitHub repo — use GitHub Issues tracker.
  // Checked BEFORE issue_prefix because github_repo projects (e.g. overdeck)
  // set issue_prefix for their GitHub Issue prefix (PAN-), not for Linear.
  const separateTickets = hasOwnTicketsRepository(projectConfig);
  if (projectConfig.github_repo || separateTickets) {
    const refusal = await githubIssueWriteRefusal(issueId);
    if (refusal) {
      console.warn(`[agents] ${refusal}`);
      return;
    }
    const repository = separateTickets ? ticketsRepositoryOf(projectConfig) : codeRepositoryOf(projectConfig);
    if (!repository) throw new Error(`Cannot transition ${issueId}: ${separateTickets ? 'issues_repo' : 'github_repo'} of ${projectConfig.name} is not owner/repo.`);
    const tracker = createTracker({ type: 'github', ...repository });
    await withGitHubEvent('issue-write', issueId.toUpperCase(), () => Effect.runPromise(tracker.transitionIssue(issueId, state)));
    console.log(`[agents] Transitioned ${issueId} to ${state} via GitHub (${repository.owner}/${repository.repo})`);
    return;
  }

  // Project has a Rally project — use Rally tracker
  if (projectConfig.rally_project) {
    const config = loadConfigSync();
    const trackersConfig = config.trackers;
    if (!trackersConfig?.rally) {
      throw new Error(`Project ${projectConfig.name} uses Rally (project: ${projectConfig.rally_project}) but no Rally tracker is configured in config.yaml`);
    }
    const tracker = createTrackerFromConfig(trackersConfig, 'rally');
    await Effect.runPromise(tracker.transitionIssue(issueId, state));
    console.log(`[agents] Transitioned ${issueId} to ${state} via Rally (project: ${projectConfig.rally_project})`);
    return;
  }

  // Project has a Linear team prefix (and no github_repo) — use Linear tracker.
  // This covers: pure-Linear projects and gitlab+Linear projects (e.g. mind-your-now).
  if (getIssuePrefix(projectConfig)) {
    const config = loadConfigSync();
    const trackersConfig = config.trackers;
    if (!trackersConfig?.linear) {
      throw new Error(`Project ${projectConfig.name} uses Linear (team: ${getIssuePrefix(projectConfig)}) but no Linear tracker is configured in config.yaml`);
    }
    const tracker = createTrackerFromConfig(trackersConfig, 'linear');
    await Effect.runPromise(tracker.transitionIssue(issueId, state));
    console.log(`[agents] Transitioned ${issueId} to ${state} via Linear (team: ${getIssuePrefix(projectConfig)})`);
    return;
  }

  if (projectConfig.gitlab_repo) {
    console.warn(`[agents] GitLab project detected (${projectConfig.gitlab_repo}) but GitLab does not support ${state} label transitions`);
    return;
  }

  throw new Error(`Project ${projectConfig.name} has no tracker configured (need issue_prefix, github_repo, or rally_project in projects.yaml)`);
}

export async function transitionIssueToInProgress(issueId: string, workspacePath?: string): Promise<void> {
  return transitionIssueState(issueId, 'in_progress', workspacePath);
}

/**
 * Transitions an issue to "in_review" state in the configured issue tracker.
 * Fire-and-forget — logs warnings on failure but never blocks the pipeline.
 */
export async function transitionIssueToInReview(issueId: string, workspacePath?: string): Promise<void> {
  return transitionIssueState(issueId, 'in_review', workspacePath);
}

export interface AgentLaunchConfig {
  launcherContent: string;
  providerEnv: Record<string, string>;
}

export async function buildAgentLaunchConfig(opts: {
  agentId: string;
  model: string;
  workspace: string;
  role: Role;
  spawnMode?: 'resume';
  resumeSessionId?: string;
  isPlanning?: boolean;
  /** Per-agent .mcp.json path for the experimental Channels bridge. */
  channelsBridgeMcpConfig?: string;
  /** MCP server name to load as a Channel; defaults to 'overdeck-bridge'. */
  channelsBridgeServerName?: string;
  useSupervisor?: boolean;
  supervisorScriptPath?: string;
  /** Claude Code session id for fresh launches that need a known id before boot. */
  sessionId?: string;
  /**
   * Coding-agent harness (PAN-636). Defaults to 'claude-code' when omitted —
   * preserves bit-for-bit pre-PAN-636 behavior. When 'pi', the launcher is
   * built via the Pi command-line generator instead of the claude path; opts
   * like agentId-as-name and agent-frontmatter are ignored because Pi has
   * no agent-definition system.
   */
  harness?: RuntimeName;
  /** Exact harness executable validated by the shared launch preflight. */
  harnessBinaryPath?: string;
  extraEnvExports?: string[];
  /** Claude Code `--effort` level threaded into the launcher command. */
  effort?: RoleEffort;
  /** Inline prompt to embed in launch commands that still support prompt arguments. */
  promptInline?: string;
}): Promise<AgentLaunchConfig> {
  const model = requireModelOverride(opts.model);

  // Substrate guard: inject permission deny rules for Overdeck infrastructure
  // paths (.claude/agents/, .claude/hooks/, ~/.overdeck/, JSONL session dirs)
  // into the workspace's .claude/settings.local.json. Idempotent. Without this
  // an xBRIEF action like "delete the legacy pan-*-agent.md files" can convince
  // an agent to brick its own runtime. PAN-1048 X1 incident, 2026-05-09.
  try {
    const { injectOverdeckInfraDeny } = await import('../claude-settings-overlay.js');
    await Effect.runPromise(injectOverdeckInfraDeny(opts.workspace));
  } catch (err) {
    console.warn(`[agents] injectOverdeckInfraDeny failed for ${opts.agentId} (non-fatal): ${err instanceof Error ? err.message : err}`);
  }

  const behavior = getHarnessBehavior(opts.harness);
  const isAcp = behavior.launchCommandKind === 'acp-host';
  // Prime Agent (PAN-3668): the host owns provider selection; its credential travels
  // in the pane env, never in provider exports or the launcher script (FR-14).
  const isPrime = behavior.launchCommandKind === 'prime-agent-host';
  if (isPrime && !opts.harnessBinaryPath) {
    throw new Error('Prime Agent launch requires the executable path resolved by preflight');
  }
  const primeLaunch = isPrime
    ? await getPrimeAgentLauncherFields(opts.agentId, model, opts.workspace, opts.harnessBinaryPath!, {
        authMode: await getProviderAuthMode(model), effort: opts.effort,
        resumeSessionFile: opts.spawnMode === 'resume' ? await requirePrimeAgentSessionFile(opts.agentId) : undefined,
      })
    : null;
  const providerEnv = isAcp ? {} : primeLaunch ? primeLaunch.paneEnv : await getProviderEnvForModel(model, opts.harness);

  if (!isAcp && !isPrime) {
    const provider = getProviderForModel(model as ModelId);
    if (provider.authType === 'credential-file') {
      setupCredentialFileAuth(provider, opts.workspace);
    } else {
      clearCredentialFileAuth(opts.workspace);
    }
  }

  const providerExports = isAcp || isPrime ? undefined : await getProviderExportsForModel(model, opts.harness);

  // PAN-1048: resume/restart launchers must respect the agent's role.
  // A resumed review/test/ship run loads the wrong frontmatter (and wrong
  // tool permissions) if it always points at roles/work.md.
  const launchRole: Role = opts.isPlanning ? 'plan' : opts.role;
  // PAN-5754: the MCP config plus, for an isolated role, the isolation fields (throws to refuse the launch).
  const overdeckMcp = await prepareAgentLaunchAccess({ agentId: opts.agentId, agentKind: 'agent', role: launchRole, harness: opts.harness ?? 'claude-code', cwd: opts.workspace });

  // PAN-1055: ohmypi harness needs --session-dir + fifo redirect threaded into
  // the launcher; getOhmypiLauncherFields() resolves them from the agent state
  // and they're spread into generateLauncherScriptSync() below.
  // PAN-1574: codex harness needs its per-agent CODEX_HOME path.
  const piLauncherFields = behavior.usesRpcFifo && opts.harness
    ? await getOhmypiLauncherFields(opts.agentId, model, opts.effort, opts.harness)
    : {};
  const codexLauncherFields = behavior.usesCodexHome
    ? getCodexLauncherFields(opts.agentId, model, opts.workspace, launchRole, opts.effort, await prepareCodexOverdeckMcp({ agentId: opts.agentId, agentKind: 'agent', role: launchRole, harness: opts.harness ?? 'claude-code', cwd: opts.workspace }))
    : {};
  const museLauncherFields = opts.harness === 'muse' ? await getMuseLauncherFields({
    agentId: opts.agentId, model, workspace: opts.workspace, role: launchRole, effort: opts.effort,
    resume: opts.spawnMode === 'resume', definitionPath: roleAgentDefinitionPath(launchRole),
  }) : {};
  const kimiCodeLauncherFields = behavior.launchCommandKind === 'kimi-code-tui'
    ? getKimiCodeLauncherFields(model, opts.effort)
    : {};
  if (isAcp && !opts.harnessBinaryPath) {
    throw new Error('ACP launch requires the executable path resolved by preflight');
  }
  const acpLauncherFields = isAcp
    ? await getAcpLauncherFields(
        opts.agentId,
        model,
        opts.workspace,
        opts.harnessBinaryPath!,
        launchRole,
        opts.effort, opts.harness,
      )
    : {};

  if (opts.spawnMode === 'resume' && opts.resumeSessionId) {
    // Resume sessions adopt the role definition via --agent.
    // Permissions/model/tools/hooks come from roles/<role>.md frontmatter.
    // --name <agentId> gives the resumed Claude session a human-readable handle.
    //
    // The frontmatter's permissionMode: bypassPermissions only bypasses prompts
    // INSIDE cwd. Tools that touch siblings of cwd (e.g. bd reading
    // .beads/issues.jsonl through git subprocesses, pan reading
    // ~/.overdeck/...) still hit "Do you want to proceed?" without DSP.
    // Mid-Bash dialog dismissals (deacon nudge, paste-buffer write, sibling
    // hook output) cancel the in-flight tool call and surface as
    // `Interrupted · What should Claude do instead?` (PAN-1024 reproduced
    // this loop on every fresh resume of PAN-1044/PAN-934).
    //
    // Match the fresh-spawn path: when permissionMode resolves to 'bypass'
    // (PAN_YOLO=true OR claude.permissionMode=bypass in config), prepend
    // --dangerously-skip-permissions on resume too.
    // Use the shared helper so the only string literal for DSP lives in
    // claude-permissions.ts (see scripts/lint-permissions.sh allowlist).
    if (behavior.launchCommandKind === 'claude-code') await ensureAutoApproveHookReady(); // PAN-5151
    const launcherContent = generateLauncherScript({
      role: launchRole,
      spawnMode: 'resume',
      workingDir: opts.workspace, workspaceEnv: await launchWorkspaceEnv(opts.workspace),
      changeDir: false,
      setTerminalEnv: true,
      providerExports,
      // PAN-2087: claude-code resumes inject the role body (+ effort) as an
      // appended system prompt instead of `--agent <file>` (Claude Code 2.1.195
      // dropped --agent file support); permission flags come from the global
      // resolver. ohmypi/codex resumes route through getAgentRuntimeBaseCommand
      // which short-circuits to the omp/codex form. The injected effort is
      // opts.effort when set, else the role frontmatter's.
      baseCommand: behavior.launchCommandKind !== 'claude-code'
        ? await getAgentRuntimeBaseCommand(model, opts.agentId, launchRole, opts.harness)
        : `claude ${getClaudePermissionFlagsString()}${roleSystemPromptInjection(roleAgentDefinitionPath(launchRole), opts.effort)}`,
      resumeSessionId: opts.resumeSessionId,
      // PAN-3189: the git guard is emitted for launchers that carry an agent
      // id. Work/strike/review agents — the ones the stash/rebase rules exist
      // for — were the only launchers omitting it, so they ran unguarded and
      // inherited whichever guard their spawner happened to have on PATH.
      overdeckEnv: { agentId: opts.agentId },
      gitGuardMode: relaunchGitGuardMode(opts.agentId, opts.role),
      model: behavior.launchCommandKind !== 'claude-code' || providerExports?.includes('ANTHROPIC_BASE_URL') ? model : undefined,
      extraArgs: behavior.launchCommandKind !== 'claude-code' ? undefined : `--name ${opts.agentId}`,
      appendSystemPromptFiles: await claudeSystemPromptFiles(opts.workspace, opts.harness),
      extraEnvExports: opts.extraEnvExports,
      useSupervisor: opts.useSupervisor,
      supervisorScriptPath: opts.supervisorScriptPath,
      promptInline: opts.promptInline,
      ...piLauncherFields,
      ...codexLauncherFields,
      ...acpLauncherFields,
      ...kimiCodeLauncherFields,
      ...museLauncherFields,
      ...(primeLaunch?.fields ?? {}),
      ...overdeckMcp,
    });
    return { launcherContent, providerEnv };
  }

  const yamlConfig = loadYamlConfig();
  const cavemanExports = await buildCavemanExports(
    opts.workspace,
    yamlConfig.config.caveman,
    opts.isPlanning ?? false,
  );

  // PAN-982: pass the role definition path + agentId through getAgentRuntimeBaseCommand so it
  // emits 'claude --agent roles/<role>.md --name <agentId>'.
  // PAN-636: when the harness uses the ohmypi RPC command, the helper
  // short-circuits to an omp --mode rpc line and the
  // agentName/agentDefinition arguments are ignored (Pi has no agent
  // definitions). The launcher generator's Pi branch then layers --session-dir
  // and the fifo redirect on top.
  const agentDefinition = roleAgentDefinitionPath(launchRole);
  const launcherContent = generateLauncherScript({
    role: launchRole,
    workingDir: opts.workspace, workspaceEnv: await launchWorkspaceEnv(opts.workspace),
    changeDir: false,
    setTerminalEnv: true,
    providerExports,
    cavemanExports,
    baseCommand: await getAgentRuntimeBaseCommand(model, opts.agentId, agentDefinition, opts.harness ?? 'claude-code', opts.effort),
    // PAN-3189: see the resume branch above — same reason, fresh-spawn path.
    overdeckEnv: { agentId: opts.agentId },
    gitGuardMode: relaunchGitGuardMode(opts.agentId, opts.role),
    sessionId: behavior.sessionIdSource === 'launcher-session-id' ? opts.sessionId : undefined,
    appendSystemPromptFiles: await claudeSystemPromptFiles(opts.workspace, opts.harness),
    extraEnvExports: opts.extraEnvExports,
    useSupervisor: opts.useSupervisor,
    supervisorScriptPath: opts.supervisorScriptPath,
    promptInline: opts.promptInline,
    ...piLauncherFields,
    ...codexLauncherFields,
    ...acpLauncherFields,
    ...kimiCodeLauncherFields,
    ...museLauncherFields,
    ...(primeLaunch?.fields ?? {}),
    ...overdeckMcp,
    ...(opts.channelsBridgeMcpConfig
      ? {
          channelsBridgeMcpConfig: opts.channelsBridgeMcpConfig,
          channelsBridgeServerName: opts.channelsBridgeServerName ?? 'overdeck-bridge',
        }
      : {}),
  });

  return { launcherContent, providerEnv };
}

export function defaultRunWorkspace(issueId: string): string {
  const project = resolveProjectFromIssueSync(issueId);
  if (!project) {
    throw new Error(`Cannot spawn role run for ${issueId}: no project is configured for this issue prefix`);
  }
  return join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
}

export async function retrieveSpawnTimeMemoryContext(input: {
  prompt: string;
  issueId: string;
  workspace: string;
  agentId: string;
  role: Role;
  harness: RuntimeName;
}): Promise<string> {
  if (!input.prompt.trim()) return '';

  try {
    const identity: MemoryIdentity = {
      projectId: inferMemoryProjectId(input.workspace),
      workspaceId: basename(input.workspace),
      issueId: input.issueId,
      runId: input.agentId,
      sessionId: input.agentId,
      agentRole: input.role,
      agentHarness: input.harness,
    };
    const { injectPromptTimeMemory } = await import('../memory/injection.js');
    return (await injectPromptTimeMemory({ prompt: input.prompt, identity, surface: 'spawn' })).context;
  } catch (error) {
    console.warn(`[agents] Spawn-time memory context unavailable for ${input.agentId}:`, error instanceof Error ? error.message : String(error));
    return '';
  }
}

export async function withSpawnTimeMemoryContext(input: {
  prompt: string;
  issueId: string;
  workspace: string;
  agentId: string;
  role: Role;
  harness: RuntimeName;
}): Promise<string> {
  const context = await retrieveSpawnTimeMemoryContext(input);
  return context ? `${context}\n\n---\n\n${input.prompt}` : input.prompt;
}

export function runAgentId(issueId: string, role: Role, subRole?: string): string {
  const base = role === 'work'
    ? `agent-${issueId.toLowerCase()}`
    : `agent-${issueId.toLowerCase()}-${role}`;
  return subRole ? `${base}-${subRole}` : base;
}

// PAN-4690: the stack-health spawn gate lives in its own module; re-exported so
// existing importers and vi.mock(spawn-prep) seams keep resolving.
export { prepareWorkspaceForAgentSpawn, assertWorkspaceStackHealthyForSpawn, stackSpawnRefusalDetail } from './workspace-stack-spawn-gate.js';
