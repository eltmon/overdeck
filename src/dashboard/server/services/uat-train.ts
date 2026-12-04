/**
 * UAT batch train service (PAN-1737) — real wiring for the reconciler,
 * assembly engine, stacks, and promote path, plus the payload builders the
 * /api/merge-train/* routes expose.
 *
 * The reconciler interval is the heartbeat of "always one batch ready": every
 * 60s it walks every tracked project whose effective merge-train flag is on,
 * comparing that project's ready set against its generation chain and
 * assembling/invalidating as needed. PAN-3917: the ready set is the forge's —
 * approvals, green checks, and mergeability (FR-9) — so batches assemble with
 * no flywheel run and no review-status record at all. Assemblies run minutes;
 * the reconciler is single-flight per project, so ticks never pile up.
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Effect } from 'effect';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import {
  assembleUatGeneration,
  cleanupUatGenerations,
  type GenerationStorePort,
  type ReadyFeature,
} from '../../../lib/cloister/uat-generation-engine.js';
import {
  buildPolyrepoCleanupGit,
  buildPolyrepoGitDeps,
  buildUatGenerationGitDeps,
  featureNamespaceOf,
  buildUatGenerationStore,
  buildUatGenerationCleanupGit,
  listRemoteUatBranches,
  listRemoteUatBranchesMulti,
} from '../../../lib/cloister/uat-generation-deps.js';
import {
  assemblePolyrepoUatGeneration,
  compositeAnchor,
  compositeMemberAnchor,
} from '../../../lib/cloister/uat-polyrepo-engine.js';
import type { BaseMove } from '../../../lib/cloister/bookkeeping-paths.js';
import { buildConflictAgentHook } from '../../../lib/cloister/uat-conflict-agent.js';
import { reconcileUatGenerations, type ReconcileResult } from '../../../lib/cloister/uat-reconciler.js';
import { isUatGenerationPartiallyPromoted, PARTIALLY_PROMOTED_REASON } from '../../../lib/cloister/uat-promote-inflight.js';
import { mergePathOwner } from './merge-path-owner.js';
import { ensureLegacyReviewImport } from '../../../lib/cloister/review-records-legacy-import.js';
import { keepPinnedFeatures, memberReviewedHeadsRefusal, pinReadySetToReviewedHeads, reportDroppedMember } from './uat-reviewed-heads.js';
import {
  batchWindowAppliesToProject,
  buildSelectBatch,
  combineLaneResults,
  laneStore,
  splitReadySetByLane,
  WINDOW_LANE_LABEL_SUFFIX,
  type BatchLane,
} from './merge-train-batching.js';
import { ensureUatStack, probeUatStack, teardownUatStack, teardownUatStackWithin } from '../../../lib/cloister/uat-stack.js';
import {
  promoteUatGeneration,
  promoteStatusRefusal,
  buildPolyrepoUatPromoteGitDeps,
  buildUatPromoteGitDeps,
  type PromoteResult,
  type UatPromoteDeps,
} from '../../../lib/cloister/uat-promote.js';
import {
  getUatGeneration,
  hasUncleanedTerminalUatGeneration,
  isMergeTrainEnabled,
  listUatGenerations,
  markUatGenerationRepoPromoted,
  type UatGeneration,
  type UatGenerationRepo,
} from '../../../lib/overdeck/merge-sync.js';
import { forgeForProject, listReadyIssuesForProject, mergedIssueIdsForProject, ReadySetUnavailableError } from './derived-issue-state.js';
import { readOpenRepoPullRequests } from '../../../lib/overdeck/pr-listing.js';
import { MERGE_QUEUE_DEADLINE_MS, orderPolyrepoQueue, PolyrepoRefsUnavailableError, resolveReposForIssue } from './polyrepo-queue.js';
import { evaluateIssueMergeGate } from '../../../lib/cloister/merge-gate.js';
import { extractACFromDocument } from '../../../lib/xbrief/acceptance-criteria.js';
import { findXBriefByIssue, invalidateXBriefIndex, readXBriefDocument } from '../../../lib/xbrief/xbrief-index.js';
import { findProjectByPath, listProjectsSync } from '../../../lib/projects.js';
import { resolveConfiguredRepos, type ResolvedProjectRepo } from '../../../lib/project-repos.js';
import { getDashboardIdentity } from '../identity.js';
import { issueHoldsForUat } from '../../../lib/cloister/auto-merge-eligibility.js';
import { isFlywheelRequireUatBeforeMerge } from '../../../lib/overdeck/control-settings.js';
import { memberSpecRoots } from './uat-member-spec-roots.js';
import { departureEvidenceFor } from './uat-departure-evidence.js';
import { getWorkspaceInfoForIssue } from '../routes/workspaces.js';
import { promoteStackHealthRefusal, type StackHealthOverride } from './promote-stack-gate.js';
import { BOARD_SCAN_LIMIT, selectBoardChain } from './uat-board-chain.js';

const RECONCILE_INTERVAL_MS = 60_000;
const CHAIN_PAYLOAD_LIMIT = 10;
const ACCEPTANCE_CRITERIA_READ_CONCURRENCY = 4;

type AcceptanceCriteriaSummary = Array<{ title: string; status: string }>;

/**
 * PAN-3165: an unresolvable plan is not a plan with no criteria. Collapsing the
 * two let a resolver bug render as the confident claim "No UAT steps in plan",
 * silently deleting the operator's checklist, so the lookup outcome travels
 * alongside the criteria all the way to the UI.
 */
interface AcceptanceCriteriaLookup {
  planResolved: boolean;
  criteria: AcceptanceCriteriaSummary;
}

interface AcceptanceCriteriaCacheEntry {
  path: string;
  mtimeMs: number;
  criteria: AcceptanceCriteriaSummary;
  rootsKey: string;
}

const acceptanceCriteriaByIssue = new Map<string, AcceptanceCriteriaCacheEntry>();

export function resolveUatProjectRoot(cwdPath = process.cwd()): string {
  const registeredProject = findProjectByPath(cwdPath);
  if (registeredProject) return resolve(registeredProject.path);

  const normalized = resolve(cwdPath);
  const workspaceMatch = normalized.match(/^(.*)\/workspaces\/feature-[^/]+(?:\/.*)?$/i);
  return workspaceMatch?.[1] ? resolve(workspaceMatch[1]) : normalized;
}

function projectRoot(): string {
  return resolveUatProjectRoot();
}

export function canStartUatTrainReconciler(): boolean {
  const identity = getDashboardIdentity();
  // identity.mode is isPeerDashboardProcess(); keeping the check here means one
  // answer to "is this a peer" for every spawn-capable starter (fix10).
  return identity.mode === 'primary' && resolve(identity.repoRoot) === projectRoot();
}

function codenameLabel(features: readonly ReadyFeature[]): string {
  const prefix = features[0]?.issueId.split('-')[0];
  return (prefix ?? 'uat').toLowerCase();
}

/**
 * PAN-1696 reconciler-decouple: Per-project cleanup function factory.
 */
function makeCleanupForProject(projectPath: string, store: GenerationStorePort = buildUatGenerationStore()): () => Promise<void> {
  return async () => {
    // A polyrepo generation's artifacts live in N repos plus a wrapper folder,
    // none of them reachable from the wrapper path the monorepo cleanup uses.
    const projectConfig = findProjectByPath(projectPath);
    const cleanupGit = projectConfig?.workspace?.type === 'polyrepo'
      ? buildPolyrepoCleanupGit(await resolveProjectRepos(projectPath), projectPath)
      : buildUatGenerationCleanupGit(projectPath);

    await cleanupUatGenerations(projectPath, {
      store,
      ...cleanupGit,
      teardownStack: (gen) => teardownUatStackWithin(gen),
      log: (msg) => console.log(msg),
    });
  };
}

/** One reconciler pass. `force` rebuilds even when a live generation matches. */
/**
 * PAN-1696 reconciler-decouple: Internal per-project reconciler.
 * Runs the UAT train reconciliation for a specific project.
 */
async function runUatTrainReconcileForProject(
  projectPath: string,
  options: { force?: boolean } = {},
): Promise<ReconcileResult> {
  const { isMergeTrainEnabledForProject } = await import('../../../lib/overdeck/merge-sync.js');
  const projectConfig = findProjectByPath(projectPath);

  // Fail closed: if project cannot be resolved, don't proceed
  if (!projectConfig) {
    console.log(`[uat-train] project at ${projectPath} not found in config — skipping`);
    return { action: 'no-queue', invalidated: [] };
  }

  // PAN-5966: train off still invalidates and cleans up EXISTING generations
  // (the reconciler never assembles while off). With nothing live, only DB
  // reads run: an idle train-off project costs no forge or git read.
  const trainOn = isMergeTrainEnabledForProject(projectConfig);
  const liveGenerations = listUatGenerations({
    projectRoot: projectPath,
    statuses: ['assembling', 'ready', 'superseded'],
    limit: 1,
  });
  const candidates = trainOn || liveGenerations.length > 0 ? await listReadyIssuesForProject(projectPath) : [];
  if (candidates.length === 0 && liveGenerations.length === 0) {
    // Terminal generations still own branches, worktrees, and a wrapper folder.
    // Promoting the LAST ready batch lands exactly here — no candidates, no
    // live rows — so returning early without cleanup leaks every artifact the
    // batch created, permanently. Cleanup is idempotent and skips rows already
    // marked cleaned, so running it on an otherwise idle tick is cheap.
    // An existence check, not a load: generation rows are retained as an audit
    // trail, so hydrating every terminal row and its four child tables to answer
    // a yes/no question would make the idle minute cost grow with history.
    if (hasUncleanedTerminalUatGeneration(projectPath)) {
      await makeCleanupForProject(projectPath)().catch((err) => {
        console.log(`[uat-train] terminal cleanup failed for ${projectPath}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return { action: trainOn ? 'idle' : 'disabled', invalidated: [] };
  }

  // A polyrepo project has no git repo at its own path, so every git dep must
  // be per member repo and staleness must compare composite anchors.
  if (projectConfig.workspace?.type === 'polyrepo') {
    // The base anchor must cover exactly the ready set's contributing repos, so
    // both callbacks read one memoized ready set — recomputing it would also
    // re-run every git probe.
    let readySetOnce: Promise<ReadyFeature[] | null> | undefined;
    const readySet = () => (readySetOnce ??= getPolyrepoReadySetForProject(projectPath));

    return reconcileUatGenerations(projectPath, {
      isEnabled: () => trainOn,
      getReadySet: readySet,
      // Unused on this path — getBaseAnchor/getFeatureAnchor take over — but
      // the deps contract still requires them.
      getMainHeadSha: async () => '',
      getBranchHeadSha: async () => '',
      getBaseAnchor: async () => getPolyrepoBaseAnchor(projectPath, await readySet()),
      getFeatureAnchor: (feature) => getPolyrepoFeatureAnchor(feature),
      isGenerationContainedInMain: async (generation) => {
        const repoGit = buildPolyrepoGitDeps(await resolveProjectRepos(projectPath), { includeReadOnly: true });
        const repos = generation.repos ?? [];
        return repos.length > 0 && Promise.all(repos.map((repo) =>
          repoGit.get(repo.repoKey)?.isBranchContainedInMain?.(repo.branch) ?? Promise.resolve(false)))
          .then((contained) => contained.every(Boolean));
      },
      store: buildUatGenerationStore(),
      assemble: (features) => assemblePolyrepoFromReadySetForProject(projectPath, features),
      teardownStack: (gen) => teardownUatStackWithin(gen),
      cleanup: makeCleanupForProject(projectPath),
      holdsForUat: (feature) => issueHoldsForUat(feature.issueId, projectConfig, isFlywheelRequireUatBeforeMerge()),
      mergesPerPr: async (feature) => (await mergePathOwner(feature.issueId, projectPath, projectConfig)) === 'per-pr',
      mergedIssueIds: () => mergedIssueIdsForProject(projectPath),
      departureEvidence: departureEvidenceFor(projectPath, projectConfig),
      log: (msg) => console.log(msg),
    }, options);
  }

  const gitDeps = buildUatGenerationGitDeps(projectPath);
  // PAN-4753: one lane (today) unless the batch window applies; then the
  // window lane (unheld features) and the UAT lane (held ones) run in turn.
  let readyOnce: Promise<ReadyFeature[] | null> | undefined;
  const readySet = () => (readyOnce ??= getReadySetForProject(projectPath));
  let splitOnce: Promise<Record<BatchLane, ReadyFeature[]> | null> | undefined;
  const split = () => (splitOnce ??= readySet().then((all) => all && splitReadySetByLane(all, projectPath, projectConfig)));
  const laneDeps = (lane?: BatchLane) => {
    const store = lane ? laneStore(buildUatGenerationStore(), lane) : buildUatGenerationStore();
    return {
      isEnabled: () => trainOn,
      getReadySet: async () => (lane ? (await split())?.[lane] ?? null : readySet()),
      getMainHeadSha: () => gitDeps.fetchMain(),
      getBranchHeadSha: (branch: string) => gitDeps.branchHeadSha(branch),
      isGenerationContainedInMain: (generation: UatGeneration) => gitDeps.isBranchContainedInMain?.(generation.name) ?? Promise.resolve(false),
      isBookkeepingOnlyBaseMove: (move: BaseMove) => gitDeps.isBookkeepingOnlyBaseMove?.(move) ?? Promise.resolve(false),
      store,
      assemble: (features: readonly ReadyFeature[]) => assembleFromReadySetForProject(projectPath, features, {
        store, ...(lane === 'window' ? { labelSuffix: WINDOW_LANE_LABEL_SUFFIX } : {}),
      }),
      teardownStack: (gen: UatGeneration) => teardownUatStackWithin(gen),
      cleanup: makeCleanupForProject(projectPath, store),
      holdsForUat: (feature: ReadyFeature) => issueHoldsForUat(feature.issueId, projectConfig, isFlywheelRequireUatBeforeMerge()),
      mergesPerPr: async (feature: ReadyFeature) => (await mergePathOwner(feature.issueId, projectPath, projectConfig)) === 'per-pr',
      mergedIssueIds: () => mergedIssueIdsForProject(projectPath),
      departureEvidence: departureEvidenceFor(projectPath, projectConfig),
      ...(lane === 'window' ? { selectBatch: buildSelectBatch(projectPath, projectConfig), laneKey: lane } : {}),
      ...(lane === 'uat' ? { laneKey: lane } : {}),
      log: (msg: string) => console.log(msg),
    };
  };

  // Train off: one unfiltered pass maintains every lane's generations.
  if (!trainOn || !batchWindowAppliesToProject(projectPath, projectConfig, { forgeOf: forgeForProject })) {
    return reconcileUatGenerations(projectPath, laneDeps(), options);
  }
  const windowLane = await reconcileUatGenerations(projectPath, laneDeps('window'), options);
  const uatLane = await reconcileUatGenerations(projectPath, laneDeps('uat'), options);
  return combineLaneResults(windowLane, uatLane);
}

/**
 * Get ready set for a specific project path.
 */
async function getReadySetForProject(projectPath: string): Promise<ReadyFeature[] | null> {
  const { computeMergeQueueFromCandidates, resolveMergeQueuePrUrl } = await import('../../../lib/flywheel-merge-order.js');

  // PAN-5966: an unreadable GitHub listing is "unavailable", never "empty" — an
  // empty ready set would invalidate every live batch (the polyrepo rule below).
  const candidates = await listReadyIssuesForProject(projectPath, { listPullRequests: async (path) => {
    const rows = await readOpenRepoPullRequests(path);
    if (rows === null) throw new ReadySetUnavailableError(path, 'the GitHub PR listing could not be read');
    return rows;
  } });
  if (candidates.length === 0) return [];

  const queue = await Effect.runPromise(
    computeMergeQueueFromCandidates(candidates, projectPath, {
      getPrUrl: resolveMergeQueuePrUrl,
    }).pipe(
      Effect.timeout(MERGE_QUEUE_DEADLINE_MS), // PAN-5966: a hung git probe rejects; nothing is invalidated
      Effect.provide(nodeServicesLayer),
    ),
  );

  return queue.map((item) => ({
    issueId: item.issueId,
    title: item.title,
    branch: item.branchName,
    ...(item.pr !== undefined ? { pr: item.pr } : {}),
    ...(item.prUrl !== undefined ? { prUrl: item.prUrl } : {}),
    conflictsWith: item.conflictsWith,
  }));
}

/**
 * The project's configured member repos, resolved through the issue door using
 * any eligible candidate. Every issue in a project resolves the same repo set;
 * only the per-issue branch names differ, and callers here use the branches
 * from each feature's own contributions rather than these.
 */
async function resolveProjectRepos(projectPath: string, preferredIssueId?: string): Promise<ResolvedProjectRepo[]> {
  // A ready set that cannot be read falls through to the configured repo set.
  const issueId = preferredIssueId ?? (await listReadyIssuesForProject(projectPath).catch(() => []))[0]?.issueId;
  if (issueId) return resolveReposForIssue(issueId);

  // No candidate to resolve through — the exact state cleanup runs in after the
  // last batch is promoted. Resolve the configured repo set straight from
  // project config instead; the per-issue branch names it derives are unused
  // here, only the repo paths and targets matter.
  const resolved = findProjectByPath(projectPath);
  if (!resolved) return [];
  const entry = listProjectsSync().find(({ config }) => resolve(config.path) === resolve(projectPath));
  if (!entry) return [];
  return resolveConfiguredRepos(entry.key, projectPath, entry.config, `${entry.key}-cleanup`);
}

/** Polyrepo ready set: per-candidate contributions across member repos. */
async function getPolyrepoReadySetForProject(projectPath: string): Promise<ReadyFeature[] | null> {
  const candidates = await listReadyIssuesForProject(projectPath);
  if (candidates.length === 0) return [];

  let queue: Awaited<ReturnType<typeof orderPolyrepoQueue>>;
  try {
    queue = await orderPolyrepoQueue(projectPath, candidates, {
      onExcluded: (issueId, reason) => console.log(`[uat-train] ${issueId} excluded from the polyrepo ready set: ${reason}`),
    });
  } catch (err) {
    // An outage is "unavailable", never "empty". The reconciler treats an empty
    // ready set as authoritative and will invalidate the live generation and
    // tear down its stack; null means "do nothing this tick".
    if (!(err instanceof PolyrepoRefsUnavailableError)) throw err;
    console.log(`[uat-train] polyrepo ready set unavailable for ${projectPath}: ${err.message} — skipping this tick rather than invalidating the live batch`);
    return null;
  }

  // PAN-5786: only members at their reviewed heads, each pinned to them.
  return pinReadySetToReviewedHeads(queue.map((item) => ({
    issueId: item.issueId,
    title: item.title,
    branch: item.branchName,
    ...(item.pr !== undefined ? { pr: item.pr } : {}),
    ...(item.prUrl !== undefined ? { prUrl: item.prUrl } : {}),
    conflictsWith: item.conflictsWith,
    repoContributions: item.repoContributions,
  })), reportDroppedMember);
}

/**
 * Composite base anchor over exactly the repos the ready set contributes to.
 *
 * NOT every configured repo: assembly anchors on the contributing set, and
 * staleness is string equality, so including an untouched repo would make the
 * two anchors differ forever and rebuild the same generation every tick.
 */
async function getPolyrepoBaseAnchor(
  projectPath: string,
  readySet: readonly ReadyFeature[] | null,
): Promise<string> {
  const contributingKeys = new Set(
    (readySet ?? []).flatMap((f) => (f.repoContributions ?? []).map((c) => c.repoKey)),
  );
  const repos = (await resolveProjectRepos(projectPath)).filter((r) => contributingKeys.has(r.repoKey));
  if (repos.length === 0) return '';
  const gitByRepo = buildPolyrepoGitDeps(repos);

  const entries = await Promise.all(
    repos.map(async (repo) => ({
      repoKey: repo.repoKey,
      sha: await gitByRepo.get(repo.repoKey)!.fetchMain().catch(() => 'unknown'),
      mergeOrder: repo.mergeOrder,
    })),
  );
  return compositeAnchor(entries);
}

/** Composite anchor over the repos one feature currently contributes to. */
async function getPolyrepoFeatureAnchor(feature: ReadyFeature): Promise<string> {
  const contributions = feature.repoContributions ?? [];
  if (contributions.length === 0) return 'unknown';

  const entries = await Promise.all(
    contributions.map(async (c) => {
      const git = buildUatGenerationGitDeps(c.repoPath, {
        targetBranch: c.targetBranch,
        // The SAME configured namespace assembly uses. Defaulting to `feature/`
        // here would reject a valid `feat/…` branch, yield an `unknown` anchor,
        // and invalidate the generation assembly had just built.
        featureBranchPrefix: featureNamespaceOf(c.branch),
      });
      return { repoKey: c.repoKey, headSha: await git.branchHeadSha(c.branch).catch(() => 'unknown') };
    }),
  );
  return compositeMemberAnchor(entries);
}

/** Assemble a polyrepo UAT generation for a project's ready set. */
async function assemblePolyrepoFromReadySetForProject(
  projectPath: string,
  features: readonly ReadyFeature[],
): Promise<UatGeneration> {
  const repos = await resolveProjectRepos(projectPath, features[0]?.issueId);
  if (repos.length === 0) {
    throw new Error(`[uat-train] no member repos resolved for the polyrepo project at ${projectPath}`);
  }

  return assemblePolyrepoUatGeneration(
    {
      projectRoot: projectPath,
      label: codenameLabel(features),
      dateIso: new Date().toISOString(),
      features: keepPinnedFeatures(features, reportDroppedMember),
      repos,
      takenBranchNames: await listRemoteUatBranchesMulti(repos),
    },
    {
      repoGit: buildPolyrepoGitDeps(repos),
      store: buildUatGenerationStore(),
      resolveConflict: buildConflictAgentHook(),
      log: (msg) => console.log(msg),
    },
  );
}

/**
 * Assemble UAT generation for a specific project's ready set.
 */
async function assembleFromReadySetForProject(
  projectPath: string,
  features: readonly ReadyFeature[],
  // PAN-4753: a lane's own store (so its supersede step stays in the lane) and label suffix.
  opts: { store?: GenerationStorePort; labelSuffix?: string } = {},
): Promise<UatGeneration> {
  const store = opts.store ?? buildUatGenerationStore();
  return assembleUatGeneration(
    {
      projectRoot: projectPath,
      label: opts.labelSuffix ? `${codenameLabel(features)}-${opts.labelSuffix}` : codenameLabel(features),
      dateIso: new Date().toISOString(),
      features,
      takenBranchNames: await listRemoteUatBranches(projectPath),
    },
    {
      git: buildUatGenerationGitDeps(projectPath),
      store,
      resolveConflict: buildConflictAgentHook(),
      log: (msg) => console.log(msg),
    },
  );
}

/**
 * PAN-1696 reconciler-decouple: Single-project reconciliation (used by forced-rebuild endpoint).
 * When called from /api/merge-train/assemble with force:true and no project, reconciles every enabled project; with { project } or an explicit projectRoot, just that one.
 */
export async function runUatTrainReconcile(
  options: { force?: boolean; projectRoot?: string } = {},
): Promise<ReconcileResult> {
  const projectPath = options.projectRoot ? resolve(options.projectRoot) : projectRoot();
  return runUatTrainReconcileForProject(projectPath, { ...(options.force !== undefined ? { force: options.force } : {}) });
}

/**
 * PAN-1696 merge-train-routes: reconcile every tracked project, isolating
 * failures so one project's git error cannot abort the others. Returns one
 * result per attempted project so the caller can report which projects moved
 * and which errored. PAN-5966: a train-off project is included too — it only
 * gets invalidation and cleanup of its existing generations (`disabled`).
 */
export async function runUatTrainReconcileAllProjects(
  options: { force?: boolean } = {},
): Promise<Array<{ projectKey: string; result?: ReconcileResult; error?: string }>> {
  const { listProjectsSync } = await import('../../../lib/projects.js');

  return Promise.all(
    listProjectsSync().map(async ({ key, config }) => {
      const projectPath = resolve(config.path);
      try {
        const result = await runUatTrainReconcileForProject(projectPath, options);
        return { projectKey: key, result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[uat-train] project ${projectPath} failed to reconcile:`, msg);
        return { projectKey: key, error: msg };
      }
    }),
  );
}

let reconcilerTimer: ReturnType<typeof setInterval> | null = null;

export interface UatTrainReconcilerOptions {
  /**
   * #3983: extra work for the same tick, run at start and every interval. The
   * dashboard passes the auto-merge scheduler here (nothing else writes a
   * pending auto-merge since the flywheel loop was cut). It runs independently
   * of the batch reconcile, so one failing never skips the other.
   */
  onTick?: () => Promise<unknown>;
}

export function startUatTrainReconciler(options: UatTrainReconcilerOptions = {}): boolean {
  if (!canStartUatTrainReconciler()) return false;
  if (reconcilerTimer) return true;
  const runOnTick = (label: string) => {
    if (!options.onTick) return;
    void options.onTick().catch((err) => {
      console.warn(`[uat-train] ${label} tick hook failed:`, err instanceof Error ? err.message : err);
    });
  };
  reconcilerTimer = setInterval(() => {
    void runUatTrainReconcileAllProjects().catch((err) => {
      console.warn('[uat-train] reconcile tick failed:', err instanceof Error ? err.message : err);
    });
    runOnTick('interval');
  }, RECONCILE_INTERVAL_MS);
  reconcilerTimer.unref?.();
  void ensureLegacyReviewImport(); // PAN-5786: once, at the primary dashboard's boot.
  void runUatTrainReconcileAllProjects().catch((err) => {
    console.warn('[uat-train] initial reconcile failed:', err instanceof Error ? err.message : err);
  });
  runOnTick('initial');
  return true;
}

export function stopUatTrainReconciler(): void {
  if (reconcilerTimer) {
    clearInterval(reconcilerTimer);
    reconcilerTimer = null;
  }
}

// ─── Route payloads ───────────────────────────────────────────────────────────

export interface UatGenerationMemberPayload {
  issueId: string;
  title: string;
  branch: string;
  pr?: number;
  prUrl?: string;
  mergeOrder: number;
  /** What-to-UAT checklist from the issue's xBRIEF spec (shared extractor). */
  acceptanceCriteria: Array<{ title: string; status: string }>;
  /**
   * False when the issue's spec could not be resolved or read at all (PAN-3165).
   * An empty `acceptanceCriteria` then means "we don't know", not "the plan
   * specified nothing" — the UI must say so rather than assert the latter.
   */
  planResolved: boolean;
}

/** Per-repo detail safe to return over HTTP — no host filesystem paths. */
export interface UatGenerationRepoPayload {
  repoKey: string;
  branch: string;
  baseSha: string;
  targetBranch: string;
  mergeOrder: number;
  promotedAt?: string | null;
  mergeSha?: string | null;
}

export interface UatGenerationPayload {
  name: string;
  status: UatGeneration['status'];
  baseSha: string;
  createdAt: string;
  updatedAt: string;
  members: UatGenerationMemberPayload[];
  heldOut: UatGeneration['heldOut'];
  resolutions: UatGeneration['resolutions'];
  versionSyncConfigured: boolean;
  /** Public aggregate omits operational error/reason detail. */
  /**
   * PAN-3917 D6: ship records are gone. A batch's ship state is its git tag
   * and GitHub release, which `pan release` owns — the payload reports only
   * whether version sync is configured for the project.
   */
  shipStatus: null;
  /** PAN-4753 WI-3: why the batch became superseded or invalidated, or PAN-5995 `partially promoted: resume promote`; null otherwise. */
  statusReason: string | null;
  /** PAN-5364: the batch whose merge voided this one (invalidated only); null otherwise. */
  voidedBy: string | null;
  /**
   * Per-repo generation detail, additive (PAN-3093). Always present and
   * non-empty: a monorepo generation projects the single synthesized entry, so
   * consumers read one shape. Rendering it is deliberately a follow-up; the
   * data ships now so that follow-up has something to render.
   *
   * A deliberate public DTO, not the internal model: `repoPath` and
   * `worktreePath` are absolute server paths, and a response has no reason to
   * disclose host filesystem topology.
   */
  repos: UatGenerationRepoPayload[];
  /**
   * Live stack state (PAN-3166). `degraded` means containers are up but a
   * service the compose file declares is not serving — `downServices` names
   * them and `serviceErrors` carries each one's last error line, so the panel
   * can say why instead of offering a link into a gateway timeout. `unknown`
   * means the probe itself failed, which is not proof the stack is gone.
   */
  stack: {
    status: 'running' | 'degraded' | 'unknown' | 'absent';
    frontendUrl: string;
    downServices?: string[];
    serviceErrors?: Record<string, string>;
    probeError?: string;
  };
}

async function mapBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await worker(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Resolves one candidate root to a stat'd spec path, recovering once from a
 * stale index entry (D7): a path the index remembers can be deleted without
 * the 5s TTL noticing, so an ENOENT on `stat` invalidates that root's index
 * and retries once before giving up on it.
 */
async function resolveInRoot(root: string, issueId: string): Promise<{ path: string; mtimeMs: number } | null> {
  const found = await Effect.runPromise(findXBriefByIssue(root, issueId));
  if (!found) return null;
  try {
    const { mtimeMs } = await stat(found.path);
    return { path: found.path, mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  invalidateXBriefIndex(root);
  const retried = await Effect.runPromise(findXBriefByIssue(root, issueId));
  if (!retried) return null;
  try {
    const { mtimeMs } = await stat(retried.path);
    return { path: retried.path, mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * PAN-4799: a batch member's xBRIEF spec is committed on its feature branch
 * and reaches main only when its PR merges, so a batch's own worktree (every
 * member merged in) and each member's feature workspace both hold specs the
 * project root never will. `rootsByIssue` carries each issue's ordered
 * candidate roots (`memberSpecRoots`: batch worktree, then feature workspace,
 * then project root) and the first root with a resolvable spec wins.
 * Issue ids are prefix-distinct across projects, so the module-level mtime
 * cache stays safe to key by issue id alone.
 *
 * D4: only a hit from `roots[0]` is cached. A hit from a later root is a
 * fallback for this poll only — caching it would keep masking a spec that
 * later appears in a higher-priority root (e.g. the batch worktree), so every
 * later poll re-searches the full root list until roots[0] resolves.
 */
async function loadAcceptanceCriteriaCache(
  rootsByIssue: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, AcceptanceCriteriaLookup>> {
  const cache = new Map<string, AcceptanceCriteriaLookup>();
  if (rootsByIssue.size === 0) return cache;

  await mapBounded([...rootsByIssue.entries()], ACCEPTANCE_CRITERIA_READ_CONCURRENCY, async ([issueId, roots]) => {
    const upperIssueId = issueId.toUpperCase();
    const rootsKey = roots.join('\0');
    const existing = acceptanceCriteriaByIssue.get(upperIssueId);
    if (existing && existing.rootsKey === rootsKey) {
      try {
        const { mtimeMs } = await stat(existing.path);
        if (existing.mtimeMs === mtimeMs) {
          cache.set(upperIssueId, { planResolved: true, criteria: existing.criteria });
          return;
        }
      } catch {
        acceptanceCriteriaByIssue.delete(upperIssueId);
      }
    }

    try {
      for (const root of roots) {
        const resolved = await resolveInRoot(root, upperIssueId);
        if (!resolved) continue;
        const document = await Effect.runPromise(readXBriefDocument(resolved.path));
        const criteria = extractACFromDocument(document).map((ac) => ({ title: ac.title, status: ac.status }));
        if (root === roots[0]) {
          acceptanceCriteriaByIssue.set(upperIssueId, { path: resolved.path, mtimeMs: resolved.mtimeMs, criteria, rootsKey });
        } else {
          acceptanceCriteriaByIssue.delete(upperIssueId);
        }
        cache.set(upperIssueId, { planResolved: true, criteria });
        return;
      }
      acceptanceCriteriaByIssue.delete(upperIssueId);
      console.warn(`[uat-train] no xBRIEF spec resolved for ${upperIssueId} under ${roots.join(', ')} — UAT checklist unavailable`);
      cache.set(upperIssueId, { planResolved: false, criteria: [] });
    } catch (err) {
      console.warn(
        `[uat-train] failed to read xBRIEF spec for ${upperIssueId}:`,
        err instanceof Error ? err.message : err,
      );
      cache.set(upperIssueId, { planResolved: false, criteria: [] });
    }
  });
  return cache;
}

/** The generation chain, newest first, enriched for the UAT batches card. */
export async function getUatGenerationsPayload(
  projectRootOverride?: string,
  options: { board?: { now: number } } = {},
): Promise<UatGenerationPayload[]> {
  // PAN-1696: no flywheel-run requirement — list generations directly from store.
  // projectRootOverride lets the aggregate /api/merge-train/generations route read
  // each tracked project's chain instead of only the dashboard's own repo.
  const root = projectRootOverride ? resolve(projectRootOverride) : projectRoot();
  const project = findProjectByPath(root);
  const versionSyncConfigured = Boolean(project?.version_sync);
  // PAN-5364: the board scans further back and ages out old voided/merged batches.
  const chain = options.board
    ? selectBoardChain(listUatGenerations({ projectRoot: root, limit: BOARD_SCAN_LIMIT }), options.board.now)
    : listUatGenerations({ projectRoot: root, limit: CHAIN_PAYLOAD_LIMIT });
  if (chain.length === 0) return [];
  const memberIssueIds = new Set(chain.flatMap((gen) => gen.members.map((member) => member.issueId.toUpperCase())));
  // Resolve each member's xBRIEF in ITS OWN project, not the dashboard's repo,
  // and in the batch worktree / feature workspace before the project root —
  // PAN-4799: an unmerged member's spec is never on the project root.
  const featureWorkspacePath = (issueId: string): string | null => {
    const info = getWorkspaceInfoForIssue(issueId);
    return info.exists && !info.isRemote && info.localPath ? info.localPath : null;
  };
  const rootsByIssue = new Map([...memberIssueIds].map((id) => [
    id, memberSpecRoots(id, chain, root, { exists: existsSync, featureWorkspacePath }),
  ]));
  const acCache = await loadAcceptanceCriteriaCache(rootsByIssue);
  const payload: UatGenerationPayload[] = [];
  for (const gen of chain) {
    const probe = await probeUatStack(gen);
    const members: UatGenerationMemberPayload[] = [];
    for (const member of gen.members) {
      const lookup = acCache.get(member.issueId.toUpperCase());
      members.push({
        issueId: member.issueId,
        title: member.title,
        branch: member.branch,
        ...(member.pr !== undefined ? { pr: member.pr } : {}),
        ...(member.prUrl !== undefined ? { prUrl: member.prUrl } : {}),
        mergeOrder: member.mergeOrder,
        acceptanceCriteria: lookup?.criteria ?? [],
        planResolved: lookup?.planResolved ?? false,
      });
    }
    payload.push({
      name: gen.name,
      status: gen.status,
      baseSha: gen.baseSha,
      createdAt: gen.createdAt,
      updatedAt: gen.updatedAt,
      members,
      heldOut: gen.heldOut,
      resolutions: gen.resolutions,
      versionSyncConfigured,
      shipStatus: null,
      // A reason only explains a voided or replaced batch; a later promote keeps the column.
      // PAN-5995: a half-landed batch says so, so the operator retries the promote.
      statusReason: isUatGenerationPartiallyPromoted(gen) ? PARTIALLY_PROMOTED_REASON
        : gen.status === 'superseded' || gen.status === 'invalidated' ? gen.statusReason ?? null : null,
      voidedBy: gen.status === 'invalidated' ? gen.voidedBy ?? null : null,
      repos: (gen.repos ?? []).map((r) => ({
        repoKey: r.repoKey,
        branch: r.branch,
        baseSha: r.baseSha,
        targetBranch: r.targetBranch,
        mergeOrder: r.mergeOrder,
        promotedAt: r.promotedAt ?? null,
        mergeSha: r.mergeSha ?? null,
      })),
      stack: {
        status: probe.status,
        frontendUrl: probe.frontendUrl,
        ...(probe.downServices ? { downServices: probe.downServices } : {}),
        ...(probe.serviceErrors ? { serviceErrors: probe.serviceErrors } : {}),
        ...(probe.probeError ? { probeError: probe.probeError } : {}),
      },
    });
  }
  return payload;
}

export interface UatCandidatePayload {
  branchName: string;
  bundled: string[];
  status: 'ready';
}

/** The authoritative active UAT candidate, if one is ready to test/ship. */
export async function getUatCandidatePayload(): Promise<UatCandidatePayload | null> {
  const [candidate] = listUatGenerations({
    projectRoot: projectRoot(),
    statuses: ['ready'],
    limit: 1,
  });
  if (!candidate) return null;
  return {
    branchName: candidate.name,
    bundled: candidate.members.map((member) => member.issueId),
    status: 'ready',
  };
}

export async function postUatGenerationStackPayload(name: string): Promise<
  { ok: true; frontendUrl: string; evicted: string[] } | { ok: false; error: string; status: number }
> {
  const gen = getUatGeneration(name);
  if (!gen) return { ok: false, error: `No UAT generation named ${name}`, status: 404 };
  if (gen.status !== 'ready' && gen.status !== 'superseded') {
    return { ok: false, error: `${name} is ${gen.status} — only live batches can serve a stack`, status: 409 };
  }
  const result = await ensureUatStack(gen);
  if (!result.success) return { ok: false, error: result.error ?? 'stack start failed', status: 500 };
  return { ok: true, frontendUrl: result.frontendUrl!, evicted: result.evicted };
}

/**
 * PAN-5680: how long a batch merge waits for its members' merge-gate reads
 * before it refuses. The gate makes several forge reads per member (listing,
 * MR view, approvals, a 3 s mergeability re-read), each with its own 30 s
 * limit; one deadline bounds the click as a whole.
 */
export const PROMOTE_MEMBER_READ_DEADLINE_MS = 60_000;

/** The work's answer, or a rejection once `ms` passes without one. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the forge reads did not answer within ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function postUatGenerationPromotePayload(
  name: string,
  // Typed as the full promote contract, not `(issueId) => boolean`: the narrow
  // signature is what let the per-repo evidence be dropped by the forwarding
  // layer without a type error.
  firePostMerge: UatPromoteDeps['firePostMerge'],
  shipVersion?: string,
  /** PAN-4753 WI-9: merge despite an unhealthy UAT stack, with the operator's reason. */
  overrideStackHealth?: StackHealthOverride,
): Promise<PromoteResult> {
  // PAN-4970: a stale/invalidated card's Merge batch click used to pay for a
  // round of per-member forge reads (the memberStates loop below) before
  // reporting the same 409 postUatGenerationPromotePayload already knew it
  // would return. Read the generation once and refuse before any of that.
  const stored = getUatGeneration(name);
  const refusal = promoteStatusRefusal(name, stored);
  if (refusal) return refusal;
  // promoteStatusRefusal returning null guarantees stored exists and is promotable.
  const current = stored as UatGeneration;

  // PAN-1696: promote into the generation's OWN project repo. Generation rows carry
  // project_root, so a MIN generation must not be merged against the Overdeck repo.
  // For a generation belonging to this repo this resolves to the same path as before.
  const root = resolve(current.projectRoot ?? projectRoot());
  const projectConfig = findProjectByPath(root);
  // #3176: a batch that needs UAT promotes only from a running stack, before any forge read.
  const stackRefusal = await promoteStackHealthRefusal(current, projectConfig, overrideStackHealth);
  if (stackRefusal) return stackRefusal;
  // PAN-3917: promotion used to stamp a verification verdict onto every
  // member's record. The merge itself is the evidence — the generation's own
  // rows carry the merge sha, and readiness is re-derived from each PR.

  // PAN-3917 FR-9: a member may land only if its own PR is still ready —
  // approved, green, mergeable. `uat-promote`'s gate is synchronous, so the
  // answers are read up front and the closure reads them.
  //
  // PAN-5680: the answer is the merge gate's own verdict. It used to be the
  // derived state, which reads only the forge listing: a GitLab listing row
  // carries no pipeline and no approval, and a polyrepo root is not a repo,
  // so no MYN member could ever derive `ready`. The gate reads each MR's view,
  // approvals and member CI. All the reads share one deadline, so a slow or
  // rate-limited forge refuses with a reason instead of holding the click.
  //
  // The gate judges one MR per issue. A polyrepo issue has one per member
  // repo, so a polyrepo member must also still be in the ready set, which
  // requires every one of its member PRs and MRs to be ready (PAN-5641).
  const polyrepo = projectConfig?.workspace?.type === 'polyrepo';
  const readyIds = polyrepo
    ? withDeadline(listReadyIssuesForProject(root), PROMOTE_MEMBER_READ_DEADLINE_MS)
      .then((ready) => new Set(ready.map((issue) => issue.issueId.toUpperCase())))
    : null;
  // Read once for every member below; a rejection is handled there.
  readyIds?.catch(() => {});
  const memberStates = new Map<string, { eligible: boolean; reason?: string }>();
  await Promise.all(current.members.map(async (member) => {
    const issueId = member.issueId.toUpperCase();
    try {
      const gate = await withDeadline(evaluateIssueMergeGate(issueId), PROMOTE_MEMBER_READ_DEADLINE_MS);
      if (!gate.ready) {
        memberStates.set(issueId, { eligible: false, reason: `is not ready to merge: ${gate.reason ?? 'the merge gate gave no reason'}` });
        return;
      }
      // PAN-5786: and only at the heads its review approved.
      const moved = polyrepo ? await memberReviewedHeadsRefusal(member) : null;
      memberStates.set(issueId, readyIds && !(await readyIds).has(issueId)
        ? { eligible: false, reason: 'is not ready to merge: one of its member-repo PRs or MRs is not ready' }
        : moved ? { eligible: false, reason: moved } : { eligible: true });
    } catch (error) {
      memberStates.set(issueId, {
        eligible: false,
        reason: `state could not be read (${error instanceof Error ? error.message : String(error)})`,
      });
    }
  }));
  // A polyrepo generation merges into each member repo's own target branch, so
  // it needs per-repo promote git. Supplying it is what selects the two-phase
  // (trial-merge everything, then publish) path.
  const storedRepos = polyrepo ? (current.repos ?? []) : [];

  // Re-check writability against CURRENT config, not the config that was live
  // at assembly: a repo can be flipped to readonly between assembly and merge,
  // and promote pushes to it. Fail closed rather than silently skipping a repo,
  // which would publish a partial batch.
  const writableKeys = polyrepo
    // Resolve through a member so this reads config only, never the ready set
    // again: the member check above already bounded the forge reads.
    ? new Set((await resolveProjectRepos(root, current.members[0]?.issueId)).filter((r) => r.required).map((r) => r.repoKey))
    : new Set<string>();
  const nowReadOnly = polyrepo ? storedRepos.filter((r) => !writableKeys.has(r.repoKey)) : [];
  if (nowReadOnly.length > 0) {
    const detail = nowReadOnly.map((r) => r.repoKey).join(', ');
    const result: PromoteResult = {
      success: false,
      reason: 'merge-failed',
      message:
        `${name} includes repo(s) that are no longer writable in project config: ${detail}. ` +
        `Nothing was published. Restore write access or let the reconciler rebuild the batch without them.`,
    };
      return result;
  }
  const generationRepos = storedRepos;

  const result = await promoteUatGeneration(name, root, {
    git: buildUatPromoteGitDeps(root),
    ...(polyrepo && generationRepos.length > 0
      ? {
          // generationRepos carry their own persisted targetBranch, so a repo
          // configured for `develop` is fetched, trial-merged, and published
          // there rather than silently defaulting to main.
          polyrepoGit: buildPolyrepoUatPromoteGitDeps(generationRepos),
          markRepoPromoted: (genName, repoKey, at, mergeSha) =>
            markUatGenerationRepoPromoted(genName, repoKey, at, mergeSha),
        }
      : {}),
    store: { ...buildUatGenerationStore(), get: (n) => getUatGeneration(n) },
    teardownStack: (gen) => teardownUatStack(gen),
    firePostMerge,
    memberEligibility: (issueId: string) =>
      memberStates.get(issueId.toUpperCase()) ?? { eligible: false, reason: 'state could not be read' },
    // PAN-3917 D6: version ship no longer writes ship records. Tags and GitHub
    // releases are the record, and `pan release` owns writing them — promote
    // publishes the batch and stops there.
    log: (msg) => console.log(msg),
  }, { shipVersion });
  return result;
}
