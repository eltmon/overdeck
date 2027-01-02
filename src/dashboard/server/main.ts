/**
 * Dashboard server entry point — dual-runtime (Bun dev, Node prod) (PAN-428 B5)
 *
 * Usage (dev):   bun run src/dashboard/server/main.ts
 * Usage (prod):  node dist/dashboard/server.js
 */

// PAN-2593: MUST stay the first import — fixes child PATH before anything spawns.
import './path-env.js';
import './spawn-helper-boot.js';
import { Effect } from 'effect';
import { announceLastCrash } from './crash-record.js';
import { initDashboardLogFile } from './server-log-file.js';
import { ServerConfigLayer } from './config.js';
import { runServer } from './server.js';
import { startSharedIssueService, getSharedIssueService } from './services/issue-service-singleton.js';
import { startAgentEnrichmentService, stopAgentEnrichmentService } from './services/agent-enrichment-service.js';
import { startAgentStateFullLook } from './services/agent-state-full-look.js';
import { primeRemoteAgentFolders } from '../../lib/remote/remote-agent-folders.js';
import { startTrialSelf } from './services/trial-self.js';
import { trialService } from './services/trial-service.js';
import { startKeptAnswers } from './services/kept-answers-start.js';
import { flushKeptAnswers } from '../../lib/kept-answers.js';
import { startDiskAlertService, stopDiskAlertService } from './services/disk-alert-service.js';
import { startGateStarvationService, stopGateStarvationService } from './services/gate-starvation-service.js';
import { startHarnessAutoUpdateService, stopHarnessAutoUpdateService } from './services/harness-auto-update-service.js';
import { startApprovalGate } from './services/approval-gate-boot.js';
import { startNeedsYouPushService, stopNeedsYouPushService } from './services/needs-you-push-service.js';
import { startLiveActivityService, stopLiveActivityService } from './services/live-activity-service.js';
import { startTerminalBackendBoot } from './services/terminal-backend-boot.js';
import { readConversationsPendingInputShared } from './services/needs-you-feed.js';
import { startProjectDetails } from './services/project-details.js';
import { whenDashboardListening } from './dashboard-listening.js';
import { startAgentOutputService, stopAgentOutputService } from './services/agent-output-service.js';
import { startConversationLifecycleService, stopConversationLifecycleService } from './services/conversation-lifecycle.js';
import { startCodexPluginImporter, stopCodexPluginImporter } from './services/codex-plugin-importer.js';
import { startRestartAnnouncer, stopRestartAnnouncer } from './services/restart-announcer.js';
import { startUatTrainReconciler, stopUatTrainReconciler } from './services/uat-train.js';
import { runAutoMergeSchedulerTick } from './services/auto-merge-scheduler.js';
import { runBatchAutoPromoteTick } from './services/batch-auto-promote.js';
import { startNetworkBoot } from './services/network-boot.js';
import { runApprovalAtHeadRefreshTick } from './services/approval-at-head-refresh.js';
import { startTtsSummarizer, stopTtsSummarizer } from './services/tts-summarizer.js';
import { startTtsPlayback, stopTtsPlayback } from './services/tts-playback.js';
import { refreshTtsRuntimeConfig } from './services/tts-runtime-config.js';
import { initTrackerConfigCache } from './services/tracker-config.js';
import { processPendingLifecycle } from './pending-lifecycle.js';
import { processPendingFeedbackDeliveries } from './pending-feedback.js';
import { initRestartGate } from './services/restart-gate.js';
import { initDeployProgress } from './services/deploy-progress.js';
import { wirePipelineEvents } from './services/pipeline-events.js';
import { ensureInternalToken } from '../../lib/internal-token.js';
import { refreshAccessTokens, startAccessTokenRefresh } from '../../lib/access-tokens.js';
import { registerRevocationClosers } from './ws-rpc-auth.js';
import { recoverStuckForks, waitForInFlightForkPipelines } from '../../lib/overdeck/conversation-forks.js';
import { getEventStore, initEventStore, startEventStoreCompaction } from './event-store.js';
import { emitActivityEntry, emitActivityTts } from '../../lib/activity-logger.js';
import { shouldAutoStart } from '../../lib/cloister/config.js';
import { adoptSurvivingVerificationWorkers } from '../../lib/cloister/verification-boot-adoption.js';
import { setAgentStoppedNotifier, setAgentStatusChangedNotifier } from '../../lib/cloister/deacon-lite.js';
import { getAgentState } from '../../lib/agents.js';
import { saveAgentStateAndEmitEvent } from './services/agent-projection.js';
import { buildAgentStatusChangedPayload, buildConfirmedDeadAgentEvents } from '../../lib/cloister/agent-status-events.js';
import { getMergeRun, mergeRunInFlight, startMergeQueueTick, stopMergeQueueTick } from './services/merge-queue-service.js';
import { mkdir } from 'node:fs/promises';
import { getOverdeckHome } from '../../lib/paths.js';
import { startCliproxyWatchdogForDashboard } from './routes/cliproxy.js';
import { startResourcesSnapshotService } from './routes/resources/snapshot.js';
import { startRunawayPatrol, stopRunawayPatrol } from '../../lib/cloister/runaway-process-patrol.js';
import { cleanupOrphanedConversationAttachments } from './services/conversation-attachments.js';
import { closeMemoryFtsDatabases } from '../../lib/memory/fts-db.js';
import { startTranscriptPoller, stopTranscriptPoller, syncTranscriptPollerRegistry } from '../../lib/memory/poller.js';
import { reconcileAgentMemory, reconcileStaleTranscriptCheckpoints } from '../../lib/memory/reconciliation.js';
import { clearQueryExpansionCache } from '../../lib/memory/query-expansion.js';
import { cleanupClosedIssueAgentDirectories } from '../../lib/agent-directory-cleanup.js';
import { startAutoMergeExecutor, stopAutoMergeExecutor } from './services/auto-merge-executor.js';
import { startConflictRepairPatrol, stopConflictRepairPatrol } from './services/conflict-repair-patrol.js';
import { startPipelinePatrols, stopPipelinePatrols } from './services/pipeline-patrols.js';
import { startOutOfBandMergePatrol, stopOutOfBandMergePatrol } from './services/out-of-band-merge-patrol.js';
import { wakePageStatus } from './services/page-status-wake.js';
import { startScheduledMessagePatrol, stopScheduledMessagePatrol } from './services/scheduled-message-patrol.js';
import { capabilityRegistryRefresh } from './routes/agent-directory.js';
import { playbookRuns } from './services/playbooks-service.js';
import { delegationQueue } from './services/queue-drain-service.js';
import { ownerWrites } from './services/managed-bots/write-route.js';
import { setCurrentManagedBotAppEvents, setCurrentManagedBotEvents } from './services/managed-bots/automation-event-port.js';
import { setCurrentManagedBotRoutes } from './services/managed-bots/routes-port.js';
import { setCurrentTrackerManagedBotRoutes } from './services/managed-bots/routes-tracker.js';
import { addScheduleBeat } from './services/conversation-schedule-service.js';
import { chatReactions } from './services/chat-reactions.js';
import { managedBotApps, managedBotChatResume, managedBotDelivery, managedBotEvents, managedBotHandoffs, managedBotItemResume, managedBotMessengers, managedBotReply, managedBotRooms, managedBotRoutes, managedBotRuns, managedBotSuggestions, managedBotTidying, managedBotTracker, managedBotWorkSupervision } from './routes/managed-bots.js';
import { startKeptStartService, stopKeptStartService } from './services/kept-start-service.js';
import { sharedSignIns } from './services/setup-sign-in.js';
import { warnIfAutonomousMergeBackendUnavailable } from './services/merge-backend-health.js';
import { startConversationSearchWatcher, stopConversationSearchWatcher } from './services/conversation-search-watcher.js';
import { republishConversationSearchActivity } from './services/conversation-search-activity.js';
import { startConversationRescanScheduler, stopConversationRescanScheduler } from './services/conversation-rescan-scheduler.js';
import { startConversationSweeps, stopConversationSweeps } from './services/conversation-sweeps.js';
import { startVaultService, stopVaultService } from './services/vault-service.js';
import { startVaultBrowseService } from './services/vault-browse-service.js';
import { startGitHubQuotaServices } from './services/github-quota-services.js';
import { setBlockerLandingSource } from '../../lib/orders/blocker-landing-source.js';
import { readDashboardBlockerLandings } from './services/blocker-landings.js';
import { startProjectSleep } from './services/project-sleep.js';
import { finishServerStart, startServerGitHubBudget } from '../../lib/github-quota/budget-link.js';
import { flushLedgerWrites } from '../../lib/github-quota/ledger.js';
import { beginShutdown, shutdownTeardown } from './shutdown-exit.js';
import { stopServerBrowser } from '../../lib/browser/server-browser.js';
import { ensureOperatorHash } from '../../lib/telemetry/operator-hash.js';
import { closeConversationSearchService } from './services/conversation-search-service.js';
import { startCostReconcileService, stopCostReconcileService } from './services/cost-reconcile-service.js';
import { startTeamMembershipService, stopTeamMembershipService } from './services/team-membership.js';
import { primeWorkOwnership } from '../../lib/teams/work-ownership.js';
import { startSyncAutoService, stopSyncAutoService } from './services/sync-auto-service.js';
import { startOperatorMemorySyncService, stopOperatorMemorySyncService } from './services/operator-memory-sync-service.js';
import { startEventLoopMonitor, stopEventLoopMonitor } from './services/event-loop-monitor.js';
import { formatBootGateState, hostsMachineLinks, isPeerDashboardProcess, resolveBootGates, servesOwnHome } from '../../lib/boot-gates.js';
import { prependManagedToolsPath } from '../../lib/managed-tools/path.js';
import { startDeaconChild, stopDeaconChild } from './services/deacon-supervisor.js';
import { stopAllKnowledgeViewers } from './services/knowledge-viewer.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Layer } from 'effect';
import { createOverdeckDatabase } from '../../../scripts/create-overdeck-db.js';
import { getOverdeckDatabasePath } from '../../lib/overdeck/paths.js';
import { startProjectCiRefillAfterProjectionReady } from './services/project-ci-refill-startup.js';
import { ProjectsLive } from '../../lib/overdeck/config.js';
import { RecordsLive, TmuxLive, dropPipelineStateMirrorTables, dropDeadIssuesForeignKeys } from '../../lib/overdeck/infra.js';
import { bootConversationEnvironmentOrWarn } from '../../lib/overdeck/conversation-environment.js';
import { startAnywhere } from './services/anywhere-boot.js';
import { getShareManager } from './services/share-host.js';
import { fleetUpdateService } from './services/fleet-update-service.js';
import { installDashboardExceptionHandlers, startServerBootTelemetry } from './telemetry.js';
import { stampDashboardRunCleanExit } from './services/restart-recovery/run-marker.js';
import { isSmeeConfigured, startSmeeProcess } from '../../lib/smee.js';
import { reconcileWorkspacesAtBoot, seedProjectsFromYaml } from '../../lib/workspaces/rebuild.js';
import { broadcastServerRestarting } from './ws-terminal.js';

declare const Bun: unknown;

// Persist this process's console output to <OVERDECK_HOME>/logs/dashboard.log
// in every launch mode (PAN-1552) — must run before any startup logging so the
// record (including conversation-message 500 causes) survives `serve`/npx and
// the desktop app, not just detached `pan up`.
initDashboardLogFile();
installDashboardExceptionHandlers(); // PAN-7249: after the log file, so what it catches is recorded
prependManagedToolsPath(process.env); // PAN-8103: the tools Overdeck installed, for everything this process starts
// Boot-timing anchor: performance.now() here is ms since process start, so this
// first line's value is the cost of loading/evaluating the bundled module graph
// (everything before the first statement runs). Combined with the per-line
// timestamps in dashboard.log and the "Listening" line, it makes the whole
// spawn→listen window attributable. See server.ts for the matching listen mark.
console.log(`[boot-timing] module graph loaded at +${Math.round(performance.now())}ms (since process start)`);
console.log(`[overdeck] Boot gates: ${formatBootGateState(resolveBootGates())}`);
const networkBoot = startNetworkBoot({ isPeerDashboard: isPeerDashboardProcess() }); // PAN-7396: whether this link is to be spared
startServerGitHubBudget({ isPeerDashboard: isPeerDashboardProcess() }); // PAN-7438: before anything can ask GitHub
void networkBoot.ready.then(() => startTerminalBackendBoot()); // PAN-3956: names the terminal backend once; PAN-6557, PAN-8103: installs what is missing; PAN-7052: starts one a reboot left dead

// Ensure OVERDECK_HOME exists before any service that needs it (e.g. CacheService opening cache.db)
await mkdir(getOverdeckHome(), { recursive: true, mode: 0o700 }).then(() => import('../../lib/home-permissions.js')).then((m) => m.tightenOverdeckHomeDirectory(getOverdeckHome())); // PAN-5743: owner-only
const remoteAgentFolders = primeRemoteAgentFolders(); // PAN-7188: runs beside the start work; awaited before the server

await import('../../lib/claude-permission-mode-pin.js').then(async (m) => { const r = await m.pinClaudePermissionModeOnce(); if (r.notice) console.log(`[overdeck] ${r.notice}`); }).catch(() => undefined); // PAN-5151
await import('../../lib/overdeck/merge-train-default.js').then((m) => m.applyNewInstallMergeTrain()).catch(() => undefined); // PAN-8474: after the pin, because it creates the database
if (process.env.OVERDECK_MODE === 'desktop') void networkBoot.ready.then(() => import('../../lib/browser/engine-installer.js')).then((m) => m.installBrowserEngineAtDesktopBoot()).catch((error: unknown) => console.warn('[browser] Could not start the browser engine install at boot', error)); // PAN-6336

// Ensure the internal token exists before any in-process CLI sender resolves it (PAN-891).
// Generates and persists a random token at <OVERDECK_HOME>/internal-token (mode 0600)
// on first start; reused on subsequent starts. Used by /api/internal/pipeline/notify.
ensureInternalToken();

// Load the device/access-token registry before serving (PAN-3762), then keep the
// snapshot fresh so a revocation written by the CLI is honored within 5 s. A
// corrupt registry is already logged loudly and accepts no token.
await refreshAccessTokens().catch(() => undefined);
startAccessTokenRefresh();
registerRevocationClosers(); // PAN-4645 D-4645-16: revokes (any process) close live sockets and channels.
// PAN-630 D-3: the team membership snapshot the member gates read; refreshes now, then every 30 s, only for orgs a member credential names.
if (!isPeerDashboardProcess()) void networkBoot.ready.then(() => startTeamMembershipService());
if (!isPeerDashboardProcess()) void primeWorkOwnership().catch((error) => console.warn('[team-queue] ownership cache not loaded:', error instanceof Error ? error.message : error)); // PAN-6520 D-3: the push service reads it synchronously

// PAN-785 prepared the managed tmux context here, before any code path could spawn
// tmux. Since PAN-1379 made that boot hook an Effect, the `await` here returned
// the unrun Effect and prepared nothing: the context has been prepared lazily by
// the first `tmuxExecAsync` call instead. PAN-3958 CH-3 removed the dead call and
// CH-8 the unused hook. Preparing the context at boot would start a persistent
// (`exit-empty off`) managed tmux server on Herdr hosts; that is an operator decision.
// Cache .overdeck.env content at startup to avoid blocking FS reads during request handling (PAN-70)
await initTrackerConfigCache().catch(err => {
  console.log('[tracker-config] Warning: failed to cache .overdeck.env:', err.message);
});

// A normal boot creates an EMPTY overdeck.db (fresh-install semantics). There is
// NO legacy seed / db↔db migration — overdeck state is JSON/git-backed (PAN-1983).
try {
  const overdeckDbPath = getOverdeckDatabasePath();
  if (!existsSync(overdeckDbPath)) {
    const startedAt = performance.now();
    createOverdeckDatabase({ dbPath: overdeckDbPath });
    console.log(`[boot-timing] overdeck.db created in ${Math.round(performance.now() - startedAt)}ms at ${overdeckDbPath}`);
  }
} catch (err) {
  // Non-fatal: dashboard continues with whatever data is in overdeck.db.
  console.warn('[overdeck] Overdeck db init failed (non-fatal):', err);
}

// PAN-3917 fix10: the pipeline-state mirror drop is a DESTRUCTIVE migration, so
// it runs here — once, and only in a primary dashboard. A peer shares another
// dashboard's overdeck.db; running it there dropped `agents` out from under the
// live 0.51.0 server, which then crash-looped. See infra.ts for both gates.
try {
  const drop = dropPipelineStateMirrorTables();
  if (drop.dropped) {
    console.log('[overdeck] Dropped the pipeline-state mirror tables (once; marker written)');
  } else if (drop.skipped === 'peer') {
    console.log('[overdeck] Pipeline-state mirror drop SKIPPED — peer dashboard runs no destructive migration');
  }
} catch (err) {
  console.warn('[overdeck] Pipeline-state mirror drop failed (non-fatal):', err);
}

// PAN-3963: rebuild the live tables whose `issue_id → issues(id)` FK rejects
// every post-cut issue id (nothing writes `issues` since the Cut). Same gates
// as the mirror drop above: once, and only in a primary dashboard.
try {
  const fkDrop = dropDeadIssuesForeignKeys();
  if (fkDrop.dropped) {
    console.log(`[overdeck] Dropped the dead issues FKs (once; marker written) — rebuilt: ${fkDrop.tables.join(', ') || 'none (already clean)'}`);
  } else if (fkDrop.skipped === 'peer') {
    console.log('[overdeck] Dead-issues-FK rebuild SKIPPED — peer dashboard runs no destructive migration');
  }
} catch (err) {
  console.warn('[overdeck] Dead-issues-FK rebuild failed (non-fatal):', err);
}

await (await import('../../lib/overdeck/long-absence.js')).readActivityAtStart((await import('../../lib/overdeck/conversation-reads.js')).resolveSessionFile); // PAN-8326: before anything below resumes and looks like use; 5 s at most

// PAN-4645 D-4645-19: this machine's environment id on local conversation rows (non-fatal).
await bootConversationEnvironmentOrWarn();

if (!isPeerDashboardProcess() || process.env.OVERDECK_RESTART_RECOVERY_IN_PEER === '1') (await import('./services/backend-restart-recovery.js')).startBackendRestartRecovery(); // PAN-5091: before the read model starts the inventory; PAN-5803: an isolated test server opts in
if (servesOwnHome()) (await import('./services/usage-limit-hold.js')).startUsageLimitHold(); // PAN-5856
if (servesOwnHome()) (await import('./services/connection-break.js')).startConnectionBreaks(); // PAN-7651
(await import('../../lib/overdeck/conversation-sign-in-resume.js')).startSignInResumeWatch({ onSignIn: () => wakePageStatus('codexAuth') }); // PAN-7429: does nothing in a peer dashboard
if (!isPeerDashboardProcess()) await (await import('./services/plan-usage-alerts.js')).startPlanUsageAlerts(); // PAN-6057
if (!isPeerDashboardProcess()) (await import('./services/idle-compaction.js')).startIdleCompaction(); // PAN-6057
(await import('../../lib/overdeck/conversation-approval-waits.js')).setApprovalWaitSource((await import('./services/needs-you-feed.js')).conversationApprovalWaits); // PAN-7057
(await import('../../lib/overdeck/conversation-issue-need.js')).setIssueNeedSource((await import('./services/issue-needs-somebody.js')).issueNeed); // PAN-7712
if (!isPeerDashboardProcess()) await (await import('./services/shutdown/boot.js')).startShutdownServices(); // PAN-5342
// Bind the HTTP socket before starting any background service or the Deacon.
// A bind failure is retried by server.ts and then terminates this process through
// Effect's Node runtime; no headless orchestrator is allowed to survive it.
await remoteAgentFolders; // PAN-7188: no request or service lists remote agents before this first look
const main = runServer.pipe(Effect.provide(ServerConfigLayer)) as Effect.Effect<never, unknown>;
if (typeof Bun !== 'undefined') {
  const { runMain } = await import('@effect/platform-bun/BunRuntime');
  runMain(main as never, { teardown: shutdownTeardown }); // PAN-8411: the shutdown handler ends the process
} else {
  const { runMain } = await import('@effect/platform-node/NodeRuntime');
  runMain(main as never, { teardown: shutdownTeardown });
}
await whenDashboardListening();
await networkBoot.ready; // PAN-7396: every poller and the Deacon start with the data mode known
if (!isPeerDashboardProcess()) void import('../../lib/fleet/client-send.js').then((m) => m.resumeClientRuns()).catch((err) => console.warn('[a2a] open runs not resumed:', err instanceof Error ? err.message : err)); // PAN-8205
if (!isPeerDashboardProcess()) void import('../../lib/npm-versions.js').then(async (m) => m.startNpmVersionWatch(await (await import('./routes/misc/shared.js')).getOverdeckVersion())).catch((err) => console.warn('[npm-versions] not watching:', err instanceof Error ? err.message : err)); // PAN-8413
void startAnywhere({ primary: hostsMachineLinks(), startGate: startApprovalGate }).catch((err) => console.warn('[anywhere] boot failed (non-fatal):', err)); // PAN-4645 D-4645-21
if (hostsMachineLinks()) void getShareManager().resume().catch((err) => console.warn('[share] re-park failed (non-fatal):', err)); // PAN-4479 D-3
if (hostsMachineLinks()) void fleetUpdateService().boot().catch((err) => console.warn('[fleet-update] boot failed (non-fatal):', err)); // PAN-4654 D-4
startServerBootTelemetry();

startEventLoopMonitor();
console.log('[overdeck] Event loop delay monitor started');
void warnIfAutonomousMergeBackendUnavailable();

// Start the shared IssueDataService — fire and forget.
// It loads SQLite-cached data instantly and pushes an initial snapshot,
// then fetches fresh data from APIs in the background.
//
// PAN-1817: peer dashboards inside workspace containers (OVERDECK_DISABLE_DEACON=1)
// load the SQLite cache and serve READ-ONLY without polling the trackers. The host
// `pan up` dashboard is the single tracker poller. Without this gate, every workspace
// container ran its own Linear/GitHub poller against the shared API key — ~17 of them
// at once exhausted Linear's 2500/hr quota. This mirrors the single-deacon invariant:
// a peer dashboard is a read/UI peer, never a second orchestrator.
const isPeerDashboard = isPeerDashboardProcess();
// PAN-4264: sample GitHub /rate_limit into the quota ledger (boot +2 min, then every 5 min)
// and publish the quota snapshot to the read model every 30 s when it changes.
// PAN-4264: hourly bucketed github_quota_sample, and a throttled github_rate_limited per refusal.
// PAN-7396: before the issue service, whose first poll asks gitHubLocalState() what changed.
startKeptAnswers({ isPeerDashboard }); // PAN-7419
const stopGitHubQuotaServices = startGitHubQuotaServices({ isPeerDashboard });
setBlockerLandingSource(readDashboardBlockerLandings); // PAN-8314
startProjectSleep(); // PAN-7684: also in a peer, whose loops ask the same rule
if (isPeerDashboard) {
  void startSharedIssueService({ skipPolling: true });
  console.log('[overdeck] IssueDataService started in CACHE-ONLY mode — peer dashboard (OVERDECK_DISABLE_DEACON=1) does not poll trackers (PAN-1817)');
} else {
  void startSharedIssueService().then(() => {
    console.log('[overdeck] IssueDataService background fetch complete');
    // PAN-3917: there are no review-status rows to prune. A manually-closed
    // issue derives to `closed` on the next read, so nothing stale survives it.
    void cleanupClosedIssueAgentDirectories({
      issues: getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true }),
      force: true,
    }).then((result) => {
      if (result.removed.length > 0) {
        console.log(`[overdeck] Pruned ${result.removed.length} old closed-issue agent dir${result.removed.length === 1 ? '' : 's'} (state and transcripts kept): ${result.removed.join(', ')}`);
      }
      if (result.protected.length > 0) {
        console.warn(`[overdeck] Protected ${result.protected.length} old closed-issue agent dir${result.protected.length === 1 ? '' : 's'} because it has a live tmux session or JSONL file, or the tracker does not confirm that its issue is closed: ${result.protected.join(', ')}`);
      }
    }).catch((err) => {
      console.warn('[overdeck] cleanupClosedIssueAgentDirectories failed:', err?.message ?? err);
    });
  });
  console.log('[overdeck] IssueDataService started (non-blocking)');
}

// Start background enrichment poller — emits agent.enrichment_changed events
// for agentPhase, hasPendingQuestion, pendingQuestionCount, resolution, resolutionCount.
// PAN-3931: in a peer dashboard those events stay in memory (emitOnly).
startAgentStateFullLook({ ownsNotes: !isPeerDashboard }); // PAN-7379
startAgentEnrichmentService();
console.log(`[overdeck] AgentEnrichmentService started${isPeerDashboard ? ' (peer: in-memory events only)' : ''}`);
// PAN-2354: needs-you push to phones (Web Push, optional ntfy). Primary only —
// a peer dashboard would send every notification twice.
if (!isPeerDashboard) {
  startNeedsYouPushService({ readConversationFeed: () => readConversationsPendingInputShared() });
  startDiskAlertService(); // PAN-5093
  startGateStarvationService(); // PAN-5621
  startHarnessAutoUpdateService(); // PAN-5108
  startLiveActivityService();
}
if (!isPeerDashboard) (await import('./services/stack-reclaim-service.js')).startStackReclaimService(); // PAN-5623
if (!isPeerDashboard) (await import('./services/github-app-check-service.js')).startGitHubAppCheckService(); // PAN-6896
if (!isPeerDashboard) (await import('./services/plan-home-drift-service.js')).startPlanHomeDriftService(); // PAN-7324
if (!isPeerDashboard) (await import('./services/claude-account-sessions.js')).startClaudeAccountUseTriggers(); // PAN-6360

// Enable demand-driven agent output capture. The poller starts only while an
// RPC or public SSE subscriber has expressed output interest.
startAgentOutputService();
console.log('[overdeck] AgentOutputService started');

// PAN-3917: the merge-blocker, review-status, and stale-check reconcilers are
// gone. Mergeability, review state, and check state are read from the forge at
// request time through services/derived-issue-state.ts — there is no stored
// copy left for a poller to reconcile.

wirePipelineEvents();
console.log('[overdeck] Pipeline notifier → domain events wired');

// Wire up deacon → domain events for orphaned agent recovery.
// When deacon resets agent state directly, publish the saved state to live clients.
// Unreachable today — deacon-lite runs only in the deacon child (PAN-3922) —
// kept so the two registrations stay identical.
setAgentStoppedNotifier((agentId) => {
  try {
    const es = getEventStore();
    const state = getAgentState(agentId);
    for (const event of buildConfirmedDeadAgentEvents(agentId, state)) {
      if (event.type === 'agent.status_changed' && state) {
        // PAN-1908: write-through projection — agents-row upsert + lifecycle
        // event append in one SQLite transaction.
        saveAgentStateAndEmitEvent(state, event as any);
      } else {
        es.append(event as any);
      }
    }
  } catch (err) {
    console.error('[pipeline] Failed to append agent stopped/status event:', err);
  }
});
setAgentStatusChangedNotifier((state, previousStatus, hasLiveTmuxSession) => {
  try {
    // PAN-1908: write-through projection — agents-row upsert + lifecycle event
    // append in one SQLite transaction.
    saveAgentStateAndEmitEvent(state, {
      type: 'agent.status_changed',
      timestamp: new Date().toISOString(),
      payload: buildAgentStatusChangedPayload(state, previousStatus, hasLiveTmuxSession),
    });
  } catch (err) {
    console.error('[pipeline] Failed to append agent.status_changed event:', err);
  }
});
console.log('[overdeck] Agent stopped/status notifiers → domain events wired');

// PAN-3917: the deacon's 1h merge-ready staleness reminder is gone — deacon-lite
// runs four routines (FR-11) and this is not one of them. The list in Work,
// Merge is derived on read, so it has nothing to be reminded about.

// Start background conversation lifecycle polling (10s interval)
// PAN-3931: a peer dashboard writes no conversation rows — the primary owns them.
if (startConversationLifecycleService()) {
  console.log('[overdeck] ConversationLifecycleService started');
} else {
  console.log('[overdeck] ConversationLifecycleService SKIPPED — peer dashboard writes no conversation rows');
}

// PAN-3920 W20: register Codex-plugin jobs as external agents the first time
// they are seen (the plugin deletes its job records when the parent session
// ends). Read-only over the plugin's files; a peer dashboard registers nothing.
if (!isPeerDashboard && startCodexPluginImporter()) {
  console.log('[overdeck] Codex-plugin job importer started');
}

// PAN-1737 UAT batch trains: keep one assembled, testable batch ready at all
// times. Gated per-tick on the merge-train setting; there is no flywheel run
// to wait for (PAN-3917 D12). #3983: the same tick schedules auto-merges for
// ready, opted-in PRs; the auto-merge executor then merges them. PAN-4597: it
// also re-asks the merge gate for approved, green PRs, so `ready` (Awaiting
// Merge, the issue view's Merge to main) does not decay after five minutes.
if (startUatTrainReconciler({
  onTick: () => Promise.all([
    runAutoMergeSchedulerTick().catch((err) => console.warn('[auto-merge] scheduler tick failed:', err instanceof Error ? err.message : err)),
    runApprovalAtHeadRefreshTick().catch((err) => console.warn('[approval-refresh] tick failed:', err instanceof Error ? err.message : err)),
    // PAN-7272: say which merges made main red, and check it again once.
    import('./services/red-main.js').then(({ runRedMainTick }) => runRedMainTick()).catch((err) => console.warn('[red-main] tick failed:', err instanceof Error ? err.message : err)),
    // PAN-8021: the same two things for issues of projects that stay on this computer.
    import('./services/local-auto-merge.js').then(({ runLocalAutoMergeTick }) => runLocalAutoMergeTick()).catch((err) => console.warn('[local-auto-merge] tick failed:', err instanceof Error ? err.message : err)),
    import('./services/strike-review.js').then(({ runStrikeReviewTick }) => runStrikeReviewTick()).catch((err) => console.warn('[strike-review] tick failed:', err instanceof Error ? err.message : err)),
    // PAN-4753 D4: merge a batch whose combined CI is green; drop a failing member.
    import('./routes/specialists.js')
      .then(({ firePostMergeLifecycle }) => runBatchAutoPromoteTick(firePostMergeLifecycle))
      .catch((err) => console.warn('[batch-auto-promote] tick failed:', err instanceof Error ? err.message : err)),
  ]),
})) {
  console.log('[overdeck] UAT batch-train reconciler started');
} else {
  console.log('[overdeck] UAT batch-train reconciler skipped — non-primary dashboard process');
}

// Start cleanup for orphaned conversation attachments (1 min interval)
const attachmentCleanupTimer = setInterval(() => {
  void cleanupOrphanedConversationAttachments();
}, 60_000);
void cleanupOrphanedConversationAttachments();
console.log('[overdeck] Attachment cleanup started');

// Start TTS summarizer (off by default — only starts if tts.summarizer.enabled=true)
await refreshTtsRuntimeConfig();
void startTtsSummarizer().catch(err => console.warn('[tts-summarizer] start failed:', err));
void startTtsPlayback().catch(err => console.warn('[tts-playback] start failed:', err));

// PAN-1990: seed the projects/workspaces runtime tables from projects.yaml +
// existing feature-* worktrees. Idempotent; never removes or modifies rows.
seedProjectsFromYaml();
console.log('[overdeck] Workspaces boot seeding started');

void reconcileWorkspacesAtBoot();

void syncTranscriptPollerRegistry().catch(err => console.warn('[memory-poller] initial registry sync failed:', err?.message ?? err));
void reconcileStaleTranscriptCheckpoints({ log: (message) => console.log(message) })
  .catch(err => console.warn('[memory-reconciliation] startup sweep failed:', err?.message ?? err));
startTranscriptPoller();
console.log('[overdeck] Memory transcript poller started');

startCostReconcileService();
console.log('[overdeck] Cost reconciler started');

startSyncAutoService({ autoRun: servesOwnHome() });
console.log(`[overdeck] Sync auto service started${servesOwnHome() ? '' : ' (peer: observe only)'}`);
if (!isPeerDashboard) {
  startOperatorMemorySyncService();
  console.log('[overdeck] Operator memory sync service started (every 15 min, at the earliest 60 s after boot, when synced)');
}

const conversationSearchWatcher = startConversationSearchWatcher({ startUpgrade: true });
console.log(conversationSearchWatcher
  ? '[overdeck] Conversation search watcher started'
  : '[overdeck] Conversation search watcher skipped (conversationSearch.enabled=false)');

startConversationRescanScheduler();
console.log('[overdeck] Conversation rescan scheduler started (boot pass + 6h interval)');

// PAN-3822 PR sync, PAN-4640 schedules, PAN-4655 idle-settle: they write
// overdeck.db, so a peer dashboard never runs them; the service checks it.
startConversationSweeps();
// PAN-4436 D-12: OVERDECK_VAULT_IN_PEER=1 is for isolated UAT fixtures that own a throwaway home.
if (!isPeerDashboard || process.env.OVERDECK_VAULT_IN_PEER === '1') {
  startVaultBrowseService();
  startVaultService();
  console.log('[vault] started (every vault syncIntervalSec, at the earliest boot +5s; browse copies on each sync)');
}

// PAN-4264: derive the opt-in operatorHash once, when operator grouping is on.
void ensureOperatorHash();

let stopResourceRefreshServices = () => undefined;

// PAN-4429: TLDR is removed; stop the index daemons older installs left
// running. Idempotent and cheap, so it runs on every boot with no marker.
void whenDashboardListening()
  .then(async () => {
    const { stopLegacyTldrDaemons } = await import('../../lib/legacy-tldr-cleanup.js');
    const pids = await stopLegacyTldrDaemons();
    if (pids.length) console.log(`[overdeck] Stopped ${pids.length} legacy TLDR daemon(s) (PAN-4429)`);
  })
  .catch((err) => console.warn('[overdeck] Legacy TLDR daemon stop failed (non-fatal):', err));

// A project registered without any tracker config gets `github_repo` from its
// GitHub origin remote, so the Issues panel works without a hand-edited
// projects.yaml. Off the boot path; peer dashboards never write the config.
if (!isPeerDashboard) {
  void whenDashboardListening()
    .then(async () => {
      const { inferMissingProjectTrackers } = await import('../../lib/projects/infer-tracker.js');
      const configured = await inferMissingProjectTrackers();
      if (configured.length === 0) return;
      const { getProjectPipelineMembership } = await import('./services/pipeline-membership.js');
      for (const project of configured) {
        console.log(`[overdeck] Configured ${project.name}: github_repo ${project.githubRepo} (from its origin remote)`);
        getProjectPipelineMembership.invalidate(project.path);
      }
      // Poll the newly tracked repos now rather than at the next scheduled poll.
      await getSharedIssueService().invalidateTracker('github');
    })
    .catch((err) => console.warn('[overdeck] Tracker auto-detection failed (non-fatal):', err));
  // PAN-8064: workspaces from before it hold copies of the user's keys and tokens.
  void whenDashboardListening()
    .then(async () => (await import('../../lib/workspace-manager/settings-copies.js')).sweepSettingsCopiesAtBoot())
    .catch((err) => console.warn('[overdeck] Cleanup of the settings copies failed (non-fatal):', err));
}

void (async () => {
  const store = startEventStoreCompaction(await initEventStore());
  void announceLastCrash().catch((err) => console.warn('[overdeck] could not announce the last crash:', err)); // PAN-7249
  // PAN-5609: the startup sweep can begin (and emit) before this resolves;
  // republish whatever the tracker currently holds so a client that connects
  // in that window still sees it instead of a stuck idle indicator.
  republishConversationSearchActivity();
  // Request serving comes first. Resource convergence starts only after the
  // Node 22 server has bound its socket, then all boot/event/periodic work flows
  // through the same non-overlapping project queue.
  void whenDashboardListening().then(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    void (await import('./services/activity-feed-projection.js')).startActivityFeedProjection().catch((err) => console.warn('[activity-feed] start failed:', err)); // PAN-6732
    void import('./services/delivery-timeline-builder.js').then((m) => m.startDeliveryTimelines()).catch((err) => console.warn('[delivery-timelines] start failed:', err)); // PAN-7338
    void import('./services/issue-times.js').then((m) => m.startIssueTimes((identifier) => getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier }]))).catch((err) => console.warn('[issue-times] start failed:', err)); // PAN-7616
    void import('./services/issue-start.js').then((m) => m.startIssueStarts((identifier) => getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier }]))).catch((err) => console.warn('[issue-start] start failed:', err)); // PAN-7978
    const details = startProjectDetails({ isPeerDashboard });
    const stopResourcesSnapshot = startResourcesSnapshotService({ measureDisk: !isPeerDashboard }); // PAN-5846 D14
    // PAN-4311 D1: the runaway patrol lives here, beside the snapshot it feeds.
    startRunawayPatrol({ feedRows: async () => (await import('./services/activity-feed-projection.js')).activityFeedRows() });
    stopResourceRefreshServices = () => {
      details.stop();
      stopResourcesSnapshot();
      stopRunawayPatrol();
    };
    console.log('[overdeck] Project resource refresh queue and resources snapshot service started');
    await details.warmUp;
  }).catch((err) => {
    console.warn('[overdeck] Resource refresh startup failed:', err instanceof Error ? err.message : String(err));
  });
  store.subscribe((event) => {
    if (event.type === 'agent.stopped' || event.type === 'agent.heartbeat_dead') {
      const agentId = typeof (event.payload as { agentId?: unknown }).agentId === 'string'
        ? (event.payload as { agentId: string }).agentId
        : null;
      if (agentId) {
        void reconcileAgentMemory(agentId).catch(err => console.warn('[memory-reconciliation] agent sweep failed:', err?.message ?? err));
      }
      const sessionId = typeof (event.payload as { sessionId?: unknown }).sessionId === 'string'
        ? (event.payload as { sessionId: string }).sessionId
        : null;
      if (sessionId) clearQueryExpansionCache(sessionId);
    }
    if (event.type === 'agent.started' || event.type === 'agent.stopped' || event.type === 'agent.heartbeat_dead') {
      void syncTranscriptPollerRegistry().catch(err => console.warn('[memory-poller] lifecycle registry sync failed:', err?.message ?? err));
    }
  });
})().catch(err => console.warn('[memory-poller] lifecycle subscription failed:', err?.message ?? err));

// Start CLIProxy watchdog — auto-restarts the sidecar if it crashes
if (startCliproxyWatchdogForDashboard(isPeerDashboard)) {
  console.log('[overdeck] CLIProxy watchdog started (30s interval)');
} else {
  console.log('[overdeck] CLIProxy watchdog skipped — peer dashboard (OVERDECK_DISABLE_DEACON=1)');
}

if (isPeerDashboard) {
  console.log('[overdeck] smee-client webhook relay skipped — peer dashboard (OVERDECK_DISABLE_DEACON=1)');
} else if (isSmeeConfigured()) {
  try {
    startSmeeProcess();
    console.log('[overdeck] smee-client webhook relay ensured');
  } catch (err) {
    console.warn('[overdeck] Failed to ensure smee-client webhook relay:', err instanceof Error ? err.message : String(err));
    emitActivityEntry({ source: 'dashboard', level: 'warn', audience: 'feed', message: `Failed to ensure smee-client webhook relay: ${err instanceof Error ? err.message : String(err)}` });
  }
} else {
  console.log('[overdeck] smee-client webhook relay not configured');
}

// Clean up pollers on graceful shutdown
const emitShutdownActivity = () => {
  try {
    emitActivityEntry({
      source: 'dashboard',
      level: 'info',
      audience: 'diagnostic',
      message: 'Dashboard stopping',
    });
    emitActivityTts({
      utterance: 'Dashboard stopping',
      priority: 2,
      source: 'dashboard',
      eventType: 'dashboard.stopping',
    });
  } catch { /* non-fatal */ }
};
const waitingLine = delegationQueue((work) => managedBotWorkSupervision.confirmWaiting(work)); // PAN-8212: started below
let shuttingDown = false;
const handleShutdownSignal = async (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  beginShutdown(); // PAN-8411: this handler ends the process, at the latest after its limit
  const startedAt = Date.now();
  stampDashboardRunCleanExit(); // PAN-5803: synchronous, so the stamp holds also when the limit ends the process
  console.log(`[overdeck] received ${signal} (pid=${process.pid} ppid=${process.ppid}) — shutting down`);
  try {
    const notifiedClients = broadcastServerRestarting();
    console.log(`[overdeck] notified ${notifiedClients} terminal client(s) of restart`);
  } catch (err) {
    console.warn('[overdeck] failed to notify terminal clients of restart:', err);
  }
  emitShutdownActivity();
  const signInsEnded = sharedSignIns().stopAll().catch(() => console.warn('[sign-in] a sign-in could not be ended')); // PAN-8317: takes up to 3 s, so it starts first
  await Promise.all([flushKeptAnswers(), flushLedgerWrites()]); // PAN-8411: saved before a slower step can reach the limit
  const forkGrace = await waitForInFlightForkPipelines(2_000);
  if (forkGrace.count > 0) {
    if (forkGrace.completed) {
      console.log(`[overdeck] Waited for ${forkGrace.count} in-flight fork pipeline(s) before shutdown`);
    } else {
      console.warn(`[overdeck] ${forkGrace.count} in-flight fork pipeline(s) still running after shutdown grace window`);
    }
  }
  clearInterval(attachmentCleanupTimer);
  stopResourceRefreshServices();
  stopAgentEnrichmentService();
  stopNeedsYouPushService();
  stopDiskAlertService(); // PAN-5093
  stopGateStarvationService(); // PAN-5621
  stopHarnessAutoUpdateService(); // PAN-5108
  stopLiveActivityService();
  stopAgentOutputService();
  stopConversationLifecycleService();
  stopCodexPluginImporter();
  stopUatTrainReconciler();
  stopTtsSummarizer();
  stopTtsPlayback();
  stopAutoMergeExecutor();
  stopMergeQueueTick();
  stopConflictRepairPatrol();
  stopPipelinePatrols();
  stopOutOfBandMergePatrol();
  stopScheduledMessagePatrol();
  stopKeptStartService();
  managedBotChatResume.stop();
  chatReactions.stop();
  managedBotItemResume.stop();
  managedBotWorkSupervision.stop();
  waitingLine.stop();
  playbookRuns.close();
  setCurrentManagedBotEvents(null);
  await Promise.all(managedBotMessengers.map((messenger) => messenger.stop()));
  setCurrentManagedBotRoutes(null);
  setCurrentTrackerManagedBotRoutes(null);
  managedBotRuns.stop();
  managedBotSuggestions.stop();
  managedBotTidying.stop();
  managedBotDelivery.stop();
  managedBotReply.stop();
  managedBotHandoffs.stop();
  managedBotRooms.stop();
  capabilityRegistryRefresh.stop();
  ownerWrites.close();
  stopEventLoopMonitor();
  stopTranscriptPoller();
  stopCostReconcileService();
  await flushKeptAnswers(); // PAN-7419
  stopTeamMembershipService();
  stopSyncAutoService();
  stopOperatorMemorySyncService();
  stopRestartAnnouncer();
  await stopAllKnowledgeViewers().catch((err) => console.warn('[knowledge-viewer] shutdown failed:', err?.message ?? err));
  await stopServerBrowser().catch((err) => console.warn('[browser] shutdown failed:', err?.message ?? err));
  await signInsEnded;
  await stopDeaconChild().catch((err) => console.warn('[deacon-supervisor] child shutdown failed:', err?.message ?? err));
  await finishServerStart(); // PAN-7438: a start that was not 5 minutes old gets its line now
  try {
    // Reap only quality-gate trees owned by this dashboard process. Normal
    // verification runs in a detached supervised worker, whose process-local
    // registry is intentionally outside this shutdown boundary.
    const { killAllGateProcessGroups } = await import('../../lib/cloister/validation.js');
    const reaped = killAllGateProcessGroups();
    if (reaped > 0) console.log(`[overdeck] reaped ${reaped} in-flight gate process group(s)`);
  } catch (err) {
    console.warn('[overdeck] gate process reap failed:', err);
  }
  await stopConversationSearchWatcher().catch((err) => console.warn('[conversation-search] watcher shutdown failed:', err));
  await stopConversationRescanScheduler();
  await stopVaultService().catch((err) => console.warn('[vault] shutdown failed:', err));
  stopConversationSweeps();
  stopGitHubQuotaServices();
  networkBoot.stop();
  closeConversationSearchService();
  closeMemoryFtsDatabases();
  await flushLedgerWrites(); // PAN-7705: nobody waits for it while the server runs, so the last requests would be lost
  console.log(`[overdeck] shutdown finished in ${Date.now() - startedAt} ms`);
  process.exit(0);
};
process.once('SIGTERM', () => void handleShutdownSignal('SIGTERM'));
process.once('SIGINT', () => void handleShutdownSignal('SIGINT'));
process.once('SIGHUP', () => void handleShutdownSignal('SIGHUP'));
// PAN-8467: a trial ends with the Overdeck that started it, and a start cleans up after one that outlived its own.
startTrialSelf(() => void handleShutdownSignal('SIGTERM'));
void trialService().recover().catch((err) => console.warn('[trial] clean-up after the last run failed:', err));

// Announce dashboard restarts (supervisor watchdog / pan reload / pan restart)
// in the Awareness activity feed. Polls restart-status.json because the writer
// processes can't reach this server's event store — see restart-announcer.ts.
// PAN-3931: a peer dashboard would mark the primary's restarts as announced.
if (startRestartAnnouncer()) {
  console.log('[overdeck] Restart announcer started');
} else {
  console.log('[overdeck] Restart announcer SKIPPED — peer dashboard writes no restart state');
}

// PAN-3917: the four boot repairs that lived here — clearing a stuck merge
// status (PAN-490), restoring merge readiness, restoring a review status
// mis-marked from a COMMENTED review (PAN-869), and re-deriving GitHub-native
// blockers after missed webhooks (PAN-1771) — all repaired a stored copy of a
// fact the forge owns. There is no copy left to repair.
// Resume recoverable in-progress forks after boot services settle (PAN-1744).
setTimeout(() => {
  void recoverStuckForks()
    .then((n) => {
      if (n > 0) {
        console.log(`[overdeck] Recovered ${n} stuck fork(s)`);
        emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'diagnostic', message: `Recovered ${n} stuck fork(s) on startup` });
      }
    })
    .catch((err) => {
      console.warn('[overdeck] Failed to recover stuck forks:', err);
      emitActivityEntry({ source: 'dashboard', level: 'warn', audience: 'feed', message: 'Failed to recover stuck forks on startup' });
    });
}, 1000);
// PAN-3537: seed the per-project CI chip before the first webhook arrives, and
// repair it every 15 minutes so a dropped webhook delivery cannot leave a
// long-running dashboard showing an indefinitely stale CI state. The Effect
// layer marks readiness only after event-store events can reach the read model;
// starting earlier can persist the fill while silently missing its projection.
// PAN-3931: a peer dashboard appends no CI events; the primary runs the refill.
if (await startProjectCiRefillAfterProjectionReady(15 * 60 * 1000) === null) {
  console.log('[overdeck] Project CI refill SKIPPED — peer dashboard appends no CI events');
}

// Reset stuck merge queue entries (PAN-632): any 'processing' entries were
// in-flight when the server died — reset to 'queued' so they resume.
//
// fix10: every step below writes to state the primary owns or sets work going
// that spawns agents (startMergeQueueTick → merge → post-merge lifecycle →
// `pan knowledge --retro`; processPendingLifecycle does the same directly;
// processPendingFeedbackDeliveries writes into the primary's live agent panes).
// A peer dashboard is a read/UI peer and starts none of it.
if (isPeerDashboard) {
  console.log('[overdeck] Merge-queue repair, post-merge lifecycle and feedback replay SKIPPED — peer dashboard spawns nothing');
} else {
  try {
    const { resetProcessingToQueued, requeueOrphanedMergingAutoMerges } = await import('../../lib/overdeck/merge-sync.js');
    const resetCount = resetProcessingToQueued();
    if (resetCount > 0) {
      console.log(`[overdeck] Reset ${resetCount} stuck merge queue entries to queued`);
      emitActivityEntry({ source: 'dashboard', level: 'warn', audience: 'diagnostic', message: `Reset ${resetCount} stuck merge queue entries to queued on startup` });
    }
    // PAN-3328: an auto-merge row left in 'merging' by a crash is invisible to the
    // problems endpoint and to the deacon reconciler — requeue it so it is retried.
    const requeuedAutoMerges = requeueOrphanedMergingAutoMerges();
    if (requeuedAutoMerges > 0) {
      console.log(`[overdeck] Requeued ${requeuedAutoMerges} orphaned auto-merge row(s) from merging to pending`);
      emitActivityEntry({ source: 'dashboard', level: 'warn', audience: 'diagnostic', message: `Requeued ${requeuedAutoMerges} orphaned auto-merge row(s) stuck in merging on startup` });
    }
    // PAN-6944: free the merge slots a spanning merge held when the server stopped; no merge run outlives a restart.
    (await import('../../lib/overdeck/merge-slots.js')).recoverMergeSlotReservations((issueId) => mergeRunInFlight(getMergeRun(issueId)));
    await startMergeQueueTick();
  } catch (err: any) {
    console.warn(`[overdeck] Failed to reset merge queue: ${err.message}`);
  }

  // Pending post-merge lifecycle hook (PAN-444) — see pending-lifecycle.ts for details
  await processPendingLifecycle();
  // PAN-5396: finish post-merge lifecycles the last restart cut short (delayed, not awaited).
  (await import('../../lib/cloister/merged-agent-recovery.js')).scheduleMergedAgentRecovery();
  await processPendingFeedbackDeliveries();
}

// Restart gate (PAN-3729): if the previous server died to perform an approved
// restart, this boot IS that restart completing — mark the epoch's requesters
// satisfied so they stop waiting. Also starts the sweep that expires stale
// requests so the approval banner clears itself.
await initRestartGate().catch((err: unknown) => {
  console.warn(`[overdeck] Restart gate init failed: ${err instanceof Error ? err.message : String(err)}`);
});

// Deploy progress (PAN-3751): derive the in-flight `pan reload` from the restart
// lock, gate and status journal, and publish it on the owning project's row.
await initDeployProgress().catch((err: unknown) => {
  console.warn(`[overdeck] Deploy progress init failed: ${err instanceof Error ? err.message : String(err)}`);
});

// Cloister/Deacon auto-start. Deacon is the Layer 3 safety net that catches
// work agents that forgot to call `pan done`, nudges dead-end agents,
// and detects stuck thinking loops. Without it, stalled agents are invisible.
//
// Emergency escape hatch: OVERDECK_DISABLE_DEACON=1 skips auto-start even
// when config.startup.auto_start is true. Use this when deacon's first-cycle
// scan over many workspaces is starving the event loop and preventing the
// HTTP server from accepting connections (the "Bad Gateway after pan up"
// failure mode). The dashboard comes up clean; start cloister manually from
// the UI once the workspace backlog is cleaned up.
if (startAutoMergeExecutor()) {
  console.log('[overdeck] Auto-merge executor started');
} else if (isPeerDashboard) {
  console.log('[overdeck] Auto-merge executor SKIPPED — peer dashboard spawns nothing');
} else {
  console.log('[overdeck] Auto-merge executor SKIPPED (OVERDECK_DISABLE_AUTO_MERGE=1)');
}

// PAN-4384: routes an approved PR that turned CONFLICTING back to its
// work agent for a sync-main repair.
if (startConflictRepairPatrol()) {
  console.log('[overdeck] Conflict-repair patrol started');
} else if (isPeerDashboard) {
  console.log('[overdeck] Conflict-repair patrol SKIPPED — peer dashboard spawns nothing');
} else {
  console.log('[overdeck] Conflict-repair patrol SKIPPED (OVERDECK_DISABLE_CONFLICT_REPAIR=1)');
}

// PAN-4451 blocker wake and PAN-7128 operator push (services/pipeline-patrols.ts).
startPipelinePatrols(isPeerDashboard);

// PAN-5967: runs the post-merge lifecycle for non-GitHub-tracked issues merged outside Overdeck.
if (startOutOfBandMergePatrol()) {
  console.log('[overdeck] Out-of-band merge patrol started');
} else {
  console.log('[overdeck] Out-of-band merge patrol SKIPPED — peer dashboard spawns nothing');
}

// PAN-8169: starts conversations whose messages wait until they can start; a peer starts only its own.
startKeptStartService();
if (servesOwnHome()) void sharedSignIns().sweep().catch(() => console.warn('[sign-in] hidden terminals of an earlier process not closed')); // PAN-8317

// PAN-8188: takes the messages of the bot chats to their agents. A peer shares the primary's database and leaves them alone.
if (!isPeerDashboard) managedBotChatResume.start();
if (!isPeerDashboard) chatReactions.start(); // PAN-8485
// PAN-8190: wakes the bots for the items that wait.
if (!isPeerDashboard) managedBotItemResume.start();
if (!isPeerDashboard) managedBotWorkSupervision.start();
if (!isPeerDashboard) waitingLine.start(); // PAN-8212
if (!isPeerDashboard) playbookRuns.startLooking(); // PAN-8214
if (!isPeerDashboard) managedBotRuns.start(); // PAN-8192
// PAN-8193: only the server that sweeps the schedules runs them.
addScheduleBeat(managedBotSuggestions.pass);
addScheduleBeat(managedBotTidying.pass);
addScheduleBeat(managedBotRoutes.recover); // PAN-8194
addScheduleBeat(managedBotApps.beat); // PAN-8197: new mail and coming meetings
if (!isPeerDashboard) managedBotDelivery.start();
if (!isPeerDashboard) managedBotReply.start(); // PAN-8194
if (!isPeerDashboard) managedBotHandoffs.start(); // PAN-8198
if (!isPeerDashboard) managedBotRooms.start(); // PAN-8198
if (!isPeerDashboard) setCurrentManagedBotEvents(managedBotEvents);
if (!isPeerDashboard) setCurrentManagedBotAppEvents(managedBotApps.receiveEvent); // PAN-8197
if (!isPeerDashboard) {
  setCurrentManagedBotRoutes(managedBotRoutes); // PAN-8194
  setCurrentTrackerManagedBotRoutes(managedBotTracker);
  for (const messenger of managedBotMessengers) messenger.start(); // PAN-8195
}
if (!isPeerDashboard) capabilityRegistryRefresh.start(); // PAN-8207
if (!isPeerDashboard) ownerWrites.start(); // PAN-8213

// PAN-4641: delivers operator messages queued until a usage limit resets.
if (startScheduledMessagePatrol()) {
  console.log('[overdeck] Scheduled-message patrol started');
} else if (isPeerDashboard) {
  console.log('[overdeck] Scheduled-message patrol SKIPPED — peer dashboard spawns nothing');
} else {
  console.log('[overdeck] Scheduled-message patrol SKIPPED (OVERDECK_DISABLE_SCHEDULED_MESSAGES=1)');
}

// PAN-3917: boot used to reset verification runs left `running` by a worker
// that died. A verification result IS its artifact — an interrupted run simply
// left none, so the next gate run re-verifies. There is no stored status to
// reconcile.
// PAN-4532: a verification worker that outlived the previous process still
// owes its review dispatch. Re-attach the request-review continuation to every
// worker still running or holding an unconsumed result; the supervisor joins
// or adopts it rather than re-running the gates.
if (!isPeerDashboard) {
  void adoptSurvivingVerificationWorkers()
    .then((issues) => {
      if (issues.length > 0) {
        console.log(`[overdeck] Re-attached review dispatch to ${issues.length} surviving verification worker(s): ${issues.join(', ')}`);
        emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'diagnostic', message: `Re-attached review dispatch to surviving verification workers: ${issues.join(', ')}` });
      }
    })
    .catch((err: unknown) => {
      console.warn('[overdeck] Failed to adopt surviving verification workers:', err);
    });
}

if (!isPeerDashboard) await (await import('./services/home-report.js')).reportThisHome(); // PAN-7850: before the Deacon acts on a project

if (isPeerDashboard) {
  console.log('[overdeck] Cloister auto-start SKIPPED (OVERDECK_DISABLE_DEACON=1)');
  emitActivityEntry({ source: 'dashboard', level: 'warn', audience: 'diagnostic', message: 'Cloister auto-start skipped via OVERDECK_DISABLE_DEACON — deacon is not running' });
} else if (shouldAutoStart()) {
  // PAN-3917: there is no state plane left to migrate, so nothing gates the
  // Deacon's boot any more — deacon-lite reads the forge and the terminal
  // backend and writes no status.
  startDeaconChild().catch((err) => {
    console.error('[overdeck] Cloister auto-start failed:', err);
    emitActivityEntry({ source: 'dashboard', level: 'error', audience: 'feed', message: `Cloister auto-start failed: ${err instanceof Error ? err.message : String(err)}` });
  });
  console.log('[overdeck] Cloister auto-starting (startup.auto_start=true)');
  emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'diagnostic', message: 'Cloister auto-starting on dashboard boot' });
}
