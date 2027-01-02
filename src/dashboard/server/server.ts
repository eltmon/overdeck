import type { Server as NodeServer } from 'node:http';
import { resolve } from 'node:path';
import { jsonResponse } from "./http-helpers.js";
/**
 * Dashboard HTTP server — Effect-based with dual-runtime support (PAN-428 B5)
 *
 * Dual-runtime:
 *   - Bun (dev):  BunHttpServer + BunServices
 *   - Node (prod): NodeHttpServer + NodeServices
 *
 * Routes:
 *   GET  /api/health  → { status: "ok", repoRoot, mode, bootGates, … }
 *   GET  /ws/rpc      → WebSocket RPC (PanRpcGroup)
 *   GET  /ws/terminal  → Raw WebSocket terminal (bypasses Effect RPC)
 *   GET  *            → static files from OVERDECK_FRONTEND_DIR
 */

import { Effect, FileSystem, Layer, Option, Path } from 'effect';
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ServerConfig } from './config.js';
import { markDashboardListening } from './dashboard-listening.js';
import { deploymentCoherenceLayer } from './deployment-coherence-layer.js';
import { startDashboardCopyService } from './services/dashboard-copy-service.js';
import { EventStoreServiceLive } from './services/domain-services.js';
import { ReadModelServiceLive } from './read-model.js';
import { AgentsResolverLive } from '../../lib/overdeck/agents.js';
import { CostResolverLive } from '../../lib/overdeck/cost.js';
import { DbLive, TmuxLive } from '../../lib/overdeck/infra.js';
import { AgentStateServiceLive } from './services/agent-state-service.js';
import { TerminalServiceLive } from './services/terminal-service.js';
import { LinearClientOptionalLive } from './services/linear-client.js';
import { GitHubClientOptionalLive } from './services/github-client.js';
import { RallyClientOptionalLive } from './services/rally-client.js';
import { IssueLifecycleLive } from './services/issue-lifecycle.js';
import { AgentSpawnerLive } from './services/agent-spawner.js';
import { WorkspaceServiceLive } from './services/workspace-service.js';
import { OpenRouterServiceLive } from './services/openrouter-service.js';
import { PanOpenLive } from './services/open.js';
import { conversationFilesRouteLayer } from './routes/conversation-files.js';
import { conversationResultRouteLayer } from './routes/conversation-result.js';
import { madeThingsRouteLayer } from './routes/made-things.js';
import { layer as ServerBrowserLive } from '../../lib/browser/server-browser.js';
import { layer as BrowserProfilesBaseLive } from '../../lib/browser/profiles.js';
import { layer as BrowserCookieImportBaseLive } from '../../lib/browser/cookie-import/service.js';
import { layer as BrowserExtensionsBaseLive } from '../../lib/browser/extensions/service.js';
import { layer as BrowserPasswordsLive } from '../../lib/browser/passwords/service.js';
import { guardConnections } from '../../lib/connection-guard.js';
import { setupTerminalWebSocket } from './ws-terminal.js';
import { setupLinkedWebSocket } from './ws-linked.js';
import { setupForwardWebSocket } from './ws-forward.js';
import { setupBrowserTunnelWebSocket } from './ws-browser-tunnel.js';
import { setupBrowserDeviceTunnelWebSocket } from './ws-browser-device-tunnel.js';
import { setupBrowserDesktopTunnelWebSocket } from './ws-browser-desktop-tunnel.js';
import { setupBrowserBridgeWebSocket } from './ws-browser-bridge.js';
import { knowledgeViewerRouteLayer, setupKnowledgeViewerProxy } from './routes/knowledge-viewer.js';
import { setupVoiceWebSocket } from './ws-voice.js';
import { setupAutoPresoWebSocket } from './ws-autopreso.js';
import { channelCompressionLayer } from './channel-compression-layer.js';
import { installChannelListener } from './channel-listener.js';
import { installAgentApiSocket } from './agent-api-socket.js';
import { operatorLaneLayer } from './operator-lane-layer.js';
import { plainHttpNavigationGuard } from './plain-http-guard.js';
import { formerProjectKeyRedirectResponse } from './former-project-key-redirect.js';
import { recordPairingExchangeFailure, takePairingById } from './pairing-credentials.js';
import { currentApprovalService } from './services/directory-approval.js';
import { getOverdeckVersion } from './routes/misc/shared.js';
import { hostsMachineLinks } from '../../lib/boot-gates.js';
import { ensureMachineKey } from '../../lib/anywhere/machine-key.js';
import { findActiveChannelTokenByKey } from '../../lib/access-tokens.js';
import { websocketRpcRouteLayer } from './ws-rpc.js'
import { issuesRouteLayer } from './routes/issues.js'
import { testRemovalWaiverRouteLayer } from './routes/test-removal-waiver.js'
import { issueReadRouteLayer } from './routes/issue-read.js'
import { deftRouteLayer } from './routes/deft.js'
import { pipelineMembershipRouteLayer } from './routes/pipeline-membership.js'
import { parkedRouteLayer } from './routes/parked.js'
import { velocityRouteLayer } from './routes/velocity.js'
import { agentsRouteLayer } from './routes/agents.js'
import { agentDirectoryRouteLayer } from './routes/agent-directory.js'
import { playbooksRouteLayer } from './routes/playbooks.js'
import { agentServingRouteLayer } from './routes/agent-serving.js'
import { workersRegisterRouteLayer } from './routes/workers-register.js'
import { workersRouteLayer } from './routes/workers.js'
import { selfJobsRouteLayer } from './routes/self-jobs.js'
import { selfCliRouteLayer } from './routes/self-cli.js'
import { selfLanesRouteLayer } from './routes/self-lanes.js'
import { selfWorkersRouteLayer } from './routes/self-workers.js'
import { selfWorkflowRouteLayer } from './routes/self-workflow.js'
import { selfRequestsRouteLayer } from './routes/self-requests.js'
import { botTasksRouteLayer } from './routes/bot-tasks.js'
import { managedBotsRouteLayer } from './routes/managed-bots.js'
import { selfPullRequestsRouteLayer } from './routes/self-pull-requests.js'
import { selfChatFilesRouteLayer } from './routes/self-chat-files.js'
import { selfChatMessagesRouteLayer } from './routes/self-chat-messages.js'
import { selfMcpToolsRouteLayer } from './routes/self-mcp-tools.js'
import { githubStateRouteLayer } from './routes/github-state.js'
import { selfMemoryRouteLayer } from './routes/self-memory.js'
import { agentRequestsRouteLayer } from './routes/agent-requests.js'
import { agentQuestionsRouteLayer } from './routes/agent-questions.js'
import { toApproveRouteLayer } from './routes/to-approve.js'
import { lanesRouteLayer } from './routes/lanes.js'
import { workspacesRouteLayer } from './routes/workspaces.js'
import { workspaceRegistryRouteLayer } from './routes/workspace-registry.js'
import { specialistsRouteLayer } from './routes/specialists.js'
import { costsRouteLayer } from './routes/costs.js'
import { usageRouteLayer } from './routes/usage.js'
import { cloisterRouteLayer } from './routes/cloister.js'
import { resourcesRouteLayer } from './routes/resources.js'
import { commandDeckRouteLayer } from './routes/command-deck.js'
import { remoteRouteLayer } from './routes/remote.js'
import { environmentRouteLayer } from './routes/environment.js'
import { pairingRouteLayer } from './routes/pairing.js'
import { anywhereRouteLayer } from './routes/anywhere.js'
import { machinesRouteLayer } from './routes/machines.js'
import { machinesSshRouteLayer } from './routes/machines-ssh.js'
import { machinesFlyRouteLayer, machinesFlyEnableRemoteRouteLayer } from './routes/machines-fly.js'
import { machinesSpritesRouteLayer } from './routes/machines-sprites.js'
import { remoteWorkAgentsRouteLayer } from './routes/remote-work-agents.js'
import { versionsSelfRouteLayer } from './routes/versions-self.js'
import { machinesFleetRouteLayer } from './routes/machines-fleet.js'
import { machinesPeerRouteLayer } from './routes/machines-peer.js'
import { phonesRouteLayer } from './routes/phones.js'
import { connectorsRouteLayer } from './routes/connectors.js'
import { peerOwnersRouteLayer } from './routes/peer-owners.js'
import { connectorAccessRequestsRouteLayer } from './routes/connector-access-requests.js'
import { canAdmitConnectorRequest } from './connector-access-requests.js'
import { machinesWorkRouteLayer } from './routes/machines-work.js'
import { machinesWorkLanesRouteLayer } from './routes/machines-work-lanes.js'
import { fleetWorkRouteLayer } from './routes/fleet-work.js'
import { fleetProjectsRouteLayer } from './routes/fleet-projects.js'
import { machinesProjectsRouteLayer } from './routes/machines-projects.js'
import { fleetAwarenessRouteLayer } from './routes/fleet-awareness.js'
import { keepFirstPageFiles, keptFileResponse, staticFileResponse } from './static-file.js'
import { staticRootOf } from './static-root.js'
import { needsYouRouteLayer } from './routes/needs-you.js'
import { pageStatusRouteLayer } from './routes/page-status.js'
import { factoryResultsRouteLayer } from './routes/factory-results.js'
import { deliveryMetricsRouteLayer } from './routes/delivery-metrics.js'
import { projectIssuesRouteLayer } from './routes/project-issues.js'
import { timelapseRouteLayer } from './routes/timelapse.js'
import { archMapsRouteLayer } from './routes/arch-maps.js'
import { factorySignalsRouteLayer } from './routes/factory-signals.js'
import { costsDigestRouteLayer } from './routes/costs-digest.js'
import { issueWorkspaceRouteLayer } from './routes/issue-workspace.js'
import { issueHomesRouteLayer } from './routes/issue-homes.js'
import { issueMembersRouteLayer } from './routes/issue-members.js'
import { ticketWorkRouteLayer } from './routes/tickets.js'
import { epicsRouteLayer } from './routes/epics.js'
import { displayCurrencyRouteLayer } from './routes/display-currency.js'
import { fleetUsageRouteLayer } from './routes/fleet-usage.js'
import { settingsResolvedRouteLayer } from './routes/settings-resolved.js'
import { fleetSettingsRouteLayer } from './routes/fleet-settings.js'
import { directoryRouteLayer } from './routes/directory.js'
import { anywhereIntegrationsRouteLayer } from './routes/anywhere-integrations.js'
import { jiraTokenRouteLayer } from './routes/jira-token.js'
import { chatPlacesRouteLayer } from './routes/chat-places.js'
import { chatTiesRouteLayer } from './routes/chat-ties.js'
import { accountRouteLayer } from './routes/account.js'
import { projectTeamRouteLayer } from './routes/project-team.js'
import { teamMemberRouteLayer } from './routes/team-member.js'
import { teamQueueRouteLayer } from './routes/team-queue.js'
import { teamDoorLayer } from './routes/team-door-layer.js'
import { peerDoorLayer } from './routes/peer-door-layer.js'
import { teamSocialRouteLayer } from './routes/team-social.js'
import { directoryApprovalRouteLayer } from './routes/directory-approval.js'
import { pushRouteLayer } from './routes/push.js'
import { tailscaleRouteLayer } from './routes/tailscale.js'
import { accessTokensRouteLayer } from './routes/access-tokens.js'
import { mcpRouteLayer } from './routes/mcp.js'
import { botTaskFileRouteLayer } from './routes/bot-task-file.js'
import { mcpOAuthRouteLayer } from './routes/mcp-oauth.js'
import { mcpOAuthAdminRouteLayer } from './routes/mcp-oauth-admin.js'
import { mcpPublicRouteLayer } from './routes/mcp-public.js';
import { mcpRelayRouteLayer } from './routes/mcp-relay.js';
import { remoteRequestGateLayer } from './remote-request-gate.js'
import { trialGuardLayer } from './routes/trial-guard.js';
import { linkedConversationProxyLayer } from './linked-conversation-proxy.js';
import { publicMcpFunnelLayer } from './public-mcp-funnel.js';
import { settingsRouteLayer } from './routes/settings.js'
import { modelPresetsRouteLayer } from './routes/model-presets.js'
import { jevRouteLayer } from './routes/jev.js'
import { semgrepRouteLayer } from './routes/semgrep.js'
import { computerUseRouteLayer } from './routes/computer-use.js'
import { agentIsolationRouteLayer } from './routes/agent-isolation.js'
import { browserRouteLayer } from './routes/browser.js'
import { browserAgentRouteLayer } from './routes/browser-agent.js'
import { browserDevServersRouteLayer } from './routes/browser-dev-servers.js'
import { machinesDevServersRouteLayer } from './routes/machines-dev-servers.js'
import { browserAgentObserveRouteLayer } from './routes/browser-agent-observe.js'
import { browserAgentExtensionsRouteLayer } from './routes/browser-agent-extensions.js'
import { browserAgentSignInRouteLayer } from './routes/browser-agent-sign-in.js'
import { browserProfilesRouteLayer } from './routes/browser-profiles.js'
import { browserCookieImportRouteLayer } from './routes/browser-cookie-import.js'
import { browserExtensionsRouteLayer } from './routes/browser-extensions.js'
import { browserPasswordsRouteLayer } from './routes/browser-passwords.js'
import { browserPasswordImportRouteLayer } from './routes/browser-password-import.js'
import { browserSitesRouteLayer } from './routes/browser-sites.js'
import { browserHistoryRouteLayer } from './routes/browser-history.js'
import { browserOpenTabsRouteLayer } from './routes/browser-open-tabs.js'
import { browserDownloadsRouteLayer } from './routes/browser-downloads.js'
import { browserDropRouteLayer } from './routes/browser-drop.js'
import { browserCapturesRouteLayer } from './routes/browser-captures.js'
import { signInsStartLayer } from './routes/sign-ins-start.js'
import { browserDocumentsRouteLayer } from './routes/browser-documents.js'
import { browserStreamRouteLayer } from './routes/browser-stream.js'
import { browserDevToolsRouteLayer } from './routes/browser-devtools.js'
import { browserExtensionSurfaceRouteLayer } from './routes/browser-extension-surface.js'
import { browserDesignRouteLayer } from './routes/browser-design.js'
import { colorThemesRouteLayer } from './routes/color-themes.js'
import { vaultRouteLayer } from './routes/vault.js'
import { voiceRouteLayer } from './routes/voice.js';
import { autopresoRouteLayer } from './routes/autopreso.js';
import { metricsRouteLayer } from './routes/metrics.js'
import { miscRouteLayer } from './routes/misc.js';
import { paletteRouteLayer } from './routes/palette.js';
import { conversationsRouteLayer } from './routes/conversations.js';
import { conversationKickoffRouteLayer } from './routes/conversation-kickoff.js';
import { conversationArchivedChildrenRouteLayer } from './routes/conversation-archived-children.js';
import { conversationReadStateRouteLayer } from './routes/conversation-read-state.js';
import { projectFreshnessRouteLayer } from './routes/project-freshness.js';
import { projectNewsRouteLayer } from './routes/project-news.js';
import { projectPersonalRouteLayer } from './routes/project-personal.js';
import { githubOrganizationsRouteLayer } from './routes/github-organizations.js';
import { conversationIssueLinkRouteLayer } from './routes/conversation-issue-link.js';
import { conversationPullRouteLayer } from './routes/conversation-pull.js';
import { conversationPreviewPortsRouteLayer } from './routes/conversation-preview-ports.js';
import { linkedOpenRouteLayer } from './routes/linked-open.js';
import { conversationBookmarksRouteLayer } from './routes/conversation-bookmarks.js';
import { conversationOutlineRouteLayer } from './routes/conversation-outline.js';
import { conversationQuestionsRouteLayer } from './routes/conversation-questions.js';
import { conversationTriageRouteLayer } from './routes/conversation-triage.js';
import { conversationScheduledMessagesRouteLayer } from './routes/conversation-scheduled-messages.js';
import { conversationDraftsRouteLayer } from './routes/conversation-drafts.js'; // PAN-6034
import { conversationCompactSendRouteLayer } from './routes/conversation-compact-send.js'; // PAN-6057
import { conversationRestartRouteLayer } from './routes/conversation-restart.js'; // PAN-8349
import { conversationMessageCancelRouteLayer } from './routes/conversation-message-cancel.js';
import { sendNowRouteLayer } from './routes/send-now.js';
import { conversationSchedulesRouteLayer } from './routes/conversation-schedules.js';
import { conversationsRetrospectiveRouteLayer } from './routes/conversations-retrospective.js';
import { conversationCompanionTerminalRouteLayer } from './routes/conversation-companion-terminal.js';
import { conversationPullRequestRoutes } from './routes/conversation-pull-requests.js';
import { conversationPermissionRoutes } from './routes/conversation-permission.js';
import { conversationAttachmentRoutes } from './routes/conversation-attachments.js';
import { conversationToolPictureRoutes } from './routes/conversation-tool-pictures.js';
import { conversationRewindRouteLayer } from './routes/conversation-rewind.js';
import { eventsRouteLayer } from './routes/events.js';
import { projectsRouteLayer } from './routes/projects.js';
import { projectsMergeTrainRouteLayer } from './routes/projects-merge-train.js';
import { projectsIssuesRepoRouteLayer } from './routes/projects-issues-repo.js';
import { projectsStatusOwnerRouteLayer } from './routes/projects-status-owner.js';
import { projectChangesRouteLayer } from './routes/project-changes.js';
import { mergeTrainRouteLayer } from './routes/merge-train.js';
import { mergeTrainLanesRouteLayer } from './routes/merge-train-lanes.js';
import { flywheelRouteLayer } from './routes/flywheel.js';
import { contextRouteLayer } from './routes/context.js';
import { commandsRouteLayer } from './routes/commands.js';
import { adminRouteLayer } from './routes/admin.js';
import { prereqsRouteLayer } from './routes/prereqs.js';
import { cliproxyRouteLayer } from './routes/cliproxy.js';
import { githubQuotaRouteLayer } from './routes/github-quota.js';
import { planUsageRouteLayer } from './routes/plan-usage.js';
import { planUsageAccountsRouteLayer } from './routes/plan-usage-accounts.js';
import { claudeAccountSessionsRouteLayer } from './routes/claude-account-sessions.js';
import { planUsageCreditsRouteLayer } from './routes/plan-usage-credits.js';
import { planUsageReadoutsRouteLayer } from './routes/plan-usage-readouts.js';
import { planUsageSetupRouteLayer } from './routes/plan-usage-setup.js';
import { githubAppRouteLayer } from './routes/github-app.js';
import { githubIdentitiesRouteLayer } from './routes/github-identities.js';
import { diskAlertRouteLayer } from './routes/disk-alert.js';
import { planHomesRouteLayer } from './routes/plan-homes.js';
import { networkRouteLayer } from './routes/network.js';
import { backendRestartRecoveryRouteLayer } from './routes/backend-restart-recovery.js';
import { connectionBreaksRouteLayer } from './routes/connection-breaks.js';
import { usageLimitHoldRouteLayer } from './routes/usage-limit-hold.js';
import { budgetsRouteLayer } from './routes/budgets.js';
import { notificationsRouteLayer } from './routes/notifications.js';
import { homeViewRouteLayer } from './routes/home-view.js';
import { startAccountRouteLayer } from './routes/start-account.js';
import { signInRouteLayer } from './routes/sign-in.js';
import { shutdownRouteLayer } from './routes/shutdown.js';
import { trialRouteLayer } from './routes/trial.js';
import { harnessAutoUpdateRouteLayer } from './routes/harness-auto-update.js';
import { telemetryClientConfigRouteLayer } from './routes/telemetry-client-config.js';
import { ttsRouteLayer } from './routes/tts.js';
import { webhooksRouteLayer } from './routes/webhooks.js';
import { triggerHooksRouteLayer } from './routes/trigger-hooks.js';
import { triggersRouteLayer } from './routes/triggers.js';
import { sharesRouteLayer } from './routes/shares.js';
import { joinsRouteLayer } from './routes/joins.js';
import { hooksRouteLayer } from './routes/hooks.js';
import { diffsRouteLayer } from './routes/diffs.js';
import { diffCompareRouteLayer } from './routes/diff-compare.js';
import { codexAuthRouteLayer } from './routes/codex-auth.js';
import { antigravityAuthRouteLayer } from './routes/antigravity-auth.js';
import { claudeCodeRouteLayer } from './routes/claude-code.js';
import { linearMcpAuthRouteLayer } from './routes/linear-mcp-auth.js';
import { terminalsRouteLayer } from './routes/terminals.js';
import { discoveredSessionsRouteLayer } from './routes/discovered-sessions.js';
import { ordersRouteLayer } from './routes/orders.js';
import { ordersFromEpicRouteLayer } from './routes/orders-from-epic.js';
import { artifactsRouteLayer } from './routes/artifacts.js';
import { backlogRouteLayer } from './routes/backlog.js';
import { featureRegistryRouteLayer } from './routes/feature-registry.js';
import { memoryFactsRouteLayer } from './routes/memory-facts.js';
import { fsRouteLayer } from './routes/fs.js';
import { explorerRouteLayer } from './routes/explorer.js';
import { explorerOutsideRouteLayer } from './routes/explorer-outside.js';
import { uiOpenRouteLayer } from './routes/ui-open.js';
import { explorerEditWorkspacesRouteLayer } from './routes/explorer-edit-workspaces.js';
import { internalEventsRouteLayer } from './routes/internal-events.js';
import { restartGateRouteLayer } from './routes/restart-gate.js';
import { dashboardSessionPreflightRouteLayer, dashboardSessionRouteLayer } from './routes/dashboard-session.js';
import { emitActivityEntry, emitActivityTts } from '../../lib/activity-logger.js';
import { holdRequestsUntilServed, retryDashboardBind } from './server-bind.js';
import { recordStartRequests, startRequestRouteLayer } from './start-request-log.js';
import { setupWorkspaceWakeHost, workspaceWakeRouteLayer } from './routes/workspace-wake.js';
import { setupRelayIngressGuard } from './relay-ingress-guard.js';
import { buildDashboardHealthResponse } from './health-response.js';

/**
 * The raw Node listeners that see requests and upgrades before the Effect
 * router (PAN-5687). Each one guards itself and is declared in
 * `route-auth-policy.ts` (`RAW_NODE_HANDLERS`); the route auth guard test
 * installs them on a bare server and fails when a listener appears that the
 * declarations do not account for.
 */
export function installRawNodeHandlers(nodeServer: NodeServer): void {
  // PAN-7249: before everything, so each connection keeps an error listener whatever takes it.
  guardConnections(nodeServer);
  // PAN-5492 D-6: the first upgrade route, so no other route and no Effect handler sees an MCP relay socket.
  setupRelayIngressGuard(nodeServer);
  // PAN-5649 D14: first among the rest, so a marked wake-host request reaches none of them.
  setupWorkspaceWakeHost(nodeServer);
  setupTerminalWebSocket(nodeServer);
  setupLinkedWebSocket(nodeServer);
  setupForwardWebSocket(nodeServer);
  setupBrowserTunnelWebSocket(nodeServer); // PAN-6047
  setupBrowserDeviceTunnelWebSocket(nodeServer); // PAN-6051
  setupBrowserDesktopTunnelWebSocket(nodeServer); // PAN-6050
  setupBrowserBridgeWebSocket(nodeServer); // PAN-6047
  setupKnowledgeViewerProxy(nodeServer);
  setupVoiceWebSocket(nodeServer);
  setupAutoPresoWebSocket(nodeServer);
  // PAN-4645: secure machine channels on the dashboard port (the primary, or a
  // peer-mode dashboard that opted in; see hostsMachineLinks). An IK initiator is
  // pinned when an active machine, phone or connector token is bound to its key
  // (PAN-4835, PAN-4927); a pairing initiator must name a live `pan pair` credential.
  installChannelListener(nodeServer, {
    primary: hostsMachineLinks(),
    localKey: ensureMachineKey,
    isPinnedPeer: (remoteKeyHex) => findActiveChannelTokenByKey(remoteKeyHex) !== null,
    takePairing: (pairingId) => {
      const taken = takePairingById(pairingId);
      return taken === 'unknown' || taken === 'expired' ? 'unknown' : taken;
    },
    onPairingFailure: recordPairingExchangeFailure,
    serverVersion: getOverdeckVersion,
    // PAN-2356: an approval channel only for this machine's own live join request.
    takeApproval: (requestId) => currentApprovalService()?.takeApproval(requestId) ?? false,
    onApprovalChannel: (channel) => currentApprovalService()?.onIncomingChannel(channel),
    // PAN-5686: a connector-request channel for a live access request, or while fewer than 5 are pending.
    takeConnectorRequest: canAdmitConnectorRequest,
  });
}

/** PAN-5754 D-6: serve the HTTP app on the agent socket for as long as the dashboard server lives. */
function bindAgentApiSocket(nodeServer: NodeServer): void {
  installAgentApiSocket().then(
    (close) => nodeServer.once('close', () => void close()),
    (error: unknown) => console.warn(`[agent-api] could not bind the agent socket: ${(error as Error).message}`),
  );
}

// ─── Dual-runtime layers ──────────────────────────────────────────────────────

const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    // Always use Node's http.createServer() so we can attach the raw
    // WebSocket routes (upgrade-dispatcher.ts) BEFORE Effect registers its own
    // upgrade listener. Bun fully implements Node's http module, so this works
    // in both runtimes. BunHttpServer.layer was used previously but it uses
    // Bun.serve() which doesn't expose a raw upgrade event — that broke /ws/terminal.
    const [NodeHttpServer, NodeHttp] = yield* Effect.all([
      Effect.promise(() => import('@effect/platform-node/NodeHttpServer')),
      Effect.promise(() => import('node:http')),
    ]);
    yield* Effect.promise(() => keepFirstPageFiles(resolveStaticRoot())); // PAN-7369
    const bind = retryDashboardBind(NodeHttpServer.make(() => {
      const nodeServer = NodeHttp.createServer();
      recordStartRequests(nodeServer); // PAN-7369: before the hold, which takes the next `request` listener for the app
      holdRequestsUntilServed(nodeServer);
      installRawNodeHandlers(nodeServer);
      if (hostsMachineLinks()) bindAgentApiSocket(nodeServer); // PAN-5754 D-6
      return nodeServer;
    }, {
      host: config.host,
      port: config.port,
    }), (attempt, delayMs) => {
      console.warn(`[overdeck] HTTP bind failed with EADDRINUSE; retry ${attempt}/3 in ${delayMs}ms`);
    });
    return Layer.mergeAll(
      Layer.effect(HttpServer.HttpServer)(bind),
      NodeHttpServer.layerHttpServices,
    );
  }),
);

const PlatformServicesLive = Layer.unwrap(
  Effect.gen(function* () {
    // Always use Node services — consistent with NodeHttpServer above.
    const { layer } = yield* Effect.promise(() => import('@effect/platform-node/NodeServices'));
    return layer;
  }),
);

// ─── Health route ─────────────────────────────────────────────────────────────

const healthRouteLayer = HttpRouter.add(
  'GET',
  '/api/health',
  Effect.promise(() => buildDashboardHealthResponse()).pipe(
    Effect.map((health) => jsonResponse(health.body, { status: health.httpStatus })),
  ),
);

// ─── Static file route ────────────────────────────────────────────────────────

/** The static files: OVERDECK_FRONTEND_DIR (read on each call), else dist/dashboard/public. */
function resolveStaticRoot(): string {
  return resolve(process.env['OVERDECK_FRONTEND_DIR'] ?? staticRootOf(import.meta.url));
}

const staticRouteLayer = HttpRouter.add(
  'GET',
  '*',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text('Bad Request', { status: 400 });
    }

    // An unregistered API path is a 404, never the SPA shell: a client that
    // calls .json() on index.html gets a parse error instead of a clean
    // "gone" (PAN-4429 deleted the TLDR routes).
    if (url.value.pathname === '/api' || url.value.pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'Not Found' }, { status: 404 });
    }

    // PAN-4645 D-4645-13: a remote browser on plain HTTP gets "Use HTTPS"
    // instead of the SPA shell (both `/` and the SPA fallback); assets are untouched.
    const useHttps = plainHttpNavigationGuard(request, url.value.pathname);
    if (useHttps) return useHttps;

    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const staticRoot = resolveStaticRoot();
    const urlPath = url.value.pathname === '/' ? '/index.html' : url.value.pathname;
    const rawRelative = urlPath.replace(/^[/\\]+/, '');
    const normalized = pathService.normalize(rawRelative).replace(/^[/\\]+/, '');

    if (normalized.length === 0 || normalized.startsWith('..') || normalized.includes('\0')) {
      return HttpServerResponse.text('Invalid path', { status: 400 });
    }

    const sep = pathService.sep;
    const isWithinRoot = (p: string) =>
      p === staticRoot ||
      p.startsWith(staticRoot.endsWith(sep) ? staticRoot : `${staticRoot}${sep}`);

    let filePath = pathService.resolve(staticRoot, normalized);
    if (!isWithinRoot(filePath)) {
      return HttpServerResponse.text('Invalid path', { status: 400 });
    }

    const kept = keptFileResponse(normalized, request.headers['accept-encoding']);
    if (kept) return kept;

    // If no extension, try appending /index.html (SPA routing)
    if (!pathService.extname(filePath)) {
      const candidate = pathService.resolve(filePath, 'index.html');
      if (isWithinRoot(candidate)) filePath = candidate;
    }

    const fileInfo = yield* fileSystem
      .stat(filePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));

    if (!fileInfo || fileInfo.type !== 'File') {
      // A request that names a concrete file (it carries an extension) is an
      // asset request, not a client-side route. Serving the SPA shell for it
      // hands the browser `index.html` under a `.js` URL, so a dynamic import
      // of a build-hashed chunk fails with "Failed to fetch dynamically
      // imported module" instead of a clean 404 — a tab left open across a
      // rebuild then never renders the route it lazy-loads. Only extensionless
      // navigation paths get the SPA fallback.
      if (pathService.extname(urlPath)) {
        return HttpServerResponse.text('Not Found', { status: 404 });
      }

      // PAN-6230: a page load under a former project key redirects to the current key.
      const formerKey = yield* formerProjectKeyRedirectResponse(url.value.pathname, url.value.search);
      if (formerKey) return formerKey;

      // SPA fallback: serve index.html for client-side routes
      const indexPath = pathService.resolve(staticRoot, 'index.html');
      const indexInfo = yield* fileSystem
        .stat(indexPath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (!indexInfo || indexInfo.type !== 'File') {
        return HttpServerResponse.text('Not Found', { status: 404 });
      }
      return yield* staticFileResponse(indexPath, 'index.html', request.headers['accept-encoding']).pipe(
        Effect.catch(() => Effect.succeed(HttpServerResponse.text('Internal Server Error', { status: 500 }))),
      );
    }

    return yield* staticFileResponse(filePath, pathService.relative(staticRoot, filePath), request.headers['accept-encoding']).pipe(
      Effect.catch(() => Effect.succeed(HttpServerResponse.text('Internal Server Error', { status: 500 }))),
    );
  }),
);

// ─── Route composition ────────────────────────────────────────────────────────

export const makeRoutesLayer = Layer.mergeAll(
  // PAN-7119 WI-8: first, so it wraps every other layer; names the cause of a 500 after the files changed.
  deploymentCoherenceLayer,
  // PAN-7186: gzip for what crosses a secure channel. Above the linked conversation proxy, whose answers it must pack too.
  channelCompressionLayer,
  // PAN-3762: global middleware; requires a credential for non-local /api and /events requests.
  remoteRequestGateLayer,
  // PAN-8467: a trial of the first day refuses what acts on the whole computer.
  trialGuardLayer,
  // PAN-4947 D-5: rate limit and audit public MCP requests through Tailscale Funnel.
  publicMcpFunnelLayer,
  // PAN-7396: what a person asks for with a non-GET request goes ahead of background network work.
  operatorLaneLayer,
  // PAN-4650 D-4650-4: /api/conversations/@<machine>/… forwards to the owner (admitted requests only).
  linkedConversationProxyLayer,
  healthRouteLayer,
  dashboardSessionPreflightRouteLayer,
  dashboardSessionRouteLayer,
  websocketRpcRouteLayer,
  issuesRouteLayer,
  testRemovalWaiverRouteLayer,
  issueReadRouteLayer,
  deftRouteLayer,
  pipelineMembershipRouteLayer,
  parkedRouteLayer,
  velocityRouteLayer,
  agentsRouteLayer,
  agentDirectoryRouteLayer,
  playbooksRouteLayer,
  agentServingRouteLayer, // PAN-8206
  workersRegisterRouteLayer,
  workersRouteLayer,
  selfJobsRouteLayer,
  selfCliRouteLayer,
  selfWorkersRouteLayer,
  selfLanesRouteLayer,
  selfWorkflowRouteLayer,
  selfRequestsRouteLayer,
  botTasksRouteLayer,
  managedBotsRouteLayer, // PAN-8186
  selfPullRequestsRouteLayer,
  selfChatFilesRouteLayer,
  selfChatMessagesRouteLayer,
  selfMcpToolsRouteLayer,
  githubStateRouteLayer, // PAN-6698
  selfMemoryRouteLayer,
  agentRequestsRouteLayer,
  agentQuestionsRouteLayer,
  toApproveRouteLayer,
  lanesRouteLayer,
  workspacesRouteLayer,
  workspaceRegistryRouteLayer,
  specialistsRouteLayer,
  costsRouteLayer,
  usageRouteLayer,
  cloisterRouteLayer,
  resourcesRouteLayer,
  commandDeckRouteLayer,
  remoteRouteLayer,
  settingsRouteLayer,
  modelPresetsRouteLayer,
  jevRouteLayer,
  semgrepRouteLayer,
  computerUseRouteLayer,
  agentIsolationRouteLayer,
  browserRouteLayer,
  browserAgentRouteLayer,
  browserDevServersRouteLayer, // PAN-6047
  machinesDevServersRouteLayer, // PAN-6047
  browserAgentObserveRouteLayer, // PAN-6043
  browserAgentExtensionsRouteLayer, // PAN-6048
  browserAgentSignInRouteLayer, // PAN-7797
  browserProfilesRouteLayer, // PAN-6044
  browserCookieImportRouteLayer, // PAN-6045
  browserExtensionsRouteLayer, // PAN-6048
  browserPasswordsRouteLayer, // PAN-6046
  browserPasswordImportRouteLayer, // PAN-6046
  browserSitesRouteLayer, // PAN-6044
  browserHistoryRouteLayer, // PAN-6039
  browserOpenTabsRouteLayer, // PAN-7711
  browserDownloadsRouteLayer, // PAN-6039
  browserDropRouteLayer, // PAN-6039
  browserCapturesRouteLayer, // PAN-6052
  signInsStartLayer, // PAN-7797
  browserDocumentsRouteLayer, // PAN-6052
  browserStreamRouteLayer,
  browserDevToolsRouteLayer, // PAN-6049
  browserExtensionSurfaceRouteLayer, // PAN-6048
  browserDesignRouteLayer,
  colorThemesRouteLayer,
  vaultRouteLayer,
  voiceRouteLayer,
  autopresoRouteLayer,
  metricsRouteLayer,
  miscRouteLayer,
  paletteRouteLayer,
  conversationsRouteLayer,
  conversationKickoffRouteLayer,
  conversationArchivedChildrenRouteLayer,
  conversationReadStateRouteLayer,
  projectFreshnessRouteLayer,
  projectPersonalRouteLayer,
  githubOrganizationsRouteLayer,
  projectNewsRouteLayer,
  conversationIssueLinkRouteLayer,
  conversationPullRouteLayer,
  conversationPreviewPortsRouteLayer,
  linkedOpenRouteLayer,
  conversationBookmarksRouteLayer,
  conversationOutlineRouteLayer,
  conversationQuestionsRouteLayer,
  conversationTriageRouteLayer,
  conversationScheduledMessagesRouteLayer,
  conversationDraftsRouteLayer,
  conversationCompactSendRouteLayer,
  conversationRestartRouteLayer,
  conversationMessageCancelRouteLayer,
  sendNowRouteLayer,
  conversationSchedulesRouteLayer,
  conversationsRetrospectiveRouteLayer,
  conversationCompanionTerminalRouteLayer,
  conversationPullRequestRoutes,
  conversationPermissionRoutes,
  conversationAttachmentRoutes,
  conversationToolPictureRoutes,
  conversationRewindRouteLayer, // PAN-5852 Edit from here
  eventsRouteLayer,
  projectsRouteLayer,
  projectsMergeTrainRouteLayer,
  projectsStatusOwnerRouteLayer,
  projectsIssuesRepoRouteLayer,
  projectChangesRouteLayer,
  mergeTrainRouteLayer,
  mergeTrainLanesRouteLayer,
  flywheelRouteLayer,
  contextRouteLayer,
  commandsRouteLayer,
  adminRouteLayer,
  prereqsRouteLayer,
  cliproxyRouteLayer,
  githubQuotaRouteLayer,
  planUsageRouteLayer,
  planUsageAccountsRouteLayer,
  claudeAccountSessionsRouteLayer,
  planUsageCreditsRouteLayer,
  planUsageReadoutsRouteLayer,
  planUsageSetupRouteLayer,
  githubIdentitiesRouteLayer,
  githubAppRouteLayer,
  diskAlertRouteLayer,
  planHomesRouteLayer,
  backendRestartRecoveryRouteLayer,
  networkRouteLayer,
  usageLimitHoldRouteLayer,
  connectionBreaksRouteLayer,
  budgetsRouteLayer, // PAN-6517: budget holds, root credential only
  notificationsRouteLayer,
  homeViewRouteLayer,
  startAccountRouteLayer,
  signInRouteLayer,
  conversationFilesRouteLayer, // PAN-8318
  conversationResultRouteLayer, // PAN-8319
  madeThingsRouteLayer, // PAN-8320
  shutdownRouteLayer,
  trialRouteLayer, // PAN-8467
  harnessAutoUpdateRouteLayer,
  telemetryClientConfigRouteLayer,
  ttsRouteLayer,
  webhooksRouteLayer,
  triggerHooksRouteLayer,
  triggersRouteLayer,
  sharesRouteLayer,
  joinsRouteLayer,
  hooksRouteLayer,
  diffsRouteLayer,
  diffCompareRouteLayer,
  codexAuthRouteLayer,
  antigravityAuthRouteLayer,
  claudeCodeRouteLayer,
  linearMcpAuthRouteLayer,
  terminalsRouteLayer,
  discoveredSessionsRouteLayer,
  ordersRouteLayer,
  ordersFromEpicRouteLayer,
  artifactsRouteLayer,
  featureRegistryRouteLayer,
  memoryFactsRouteLayer,
  fsRouteLayer,
  explorerRouteLayer,
  explorerOutsideRouteLayer,
  uiOpenRouteLayer,
  explorerEditWorkspacesRouteLayer,
  backlogRouteLayer,
  internalEventsRouteLayer,
  restartGateRouteLayer,
  knowledgeViewerRouteLayer,
  workspaceWakeRouteLayer,
  environmentRouteLayer,
  pairingRouteLayer,
  anywhereRouteLayer,
  machinesRouteLayer,
  machinesSshRouteLayer,
  machinesFlyRouteLayer,
  machinesFlyEnableRemoteRouteLayer,
  machinesSpritesRouteLayer,
  remoteWorkAgentsRouteLayer,
  versionsSelfRouteLayer,
  machinesFleetRouteLayer,
  machinesPeerRouteLayer,
  phonesRouteLayer,
  connectorsRouteLayer,
  connectorAccessRequestsRouteLayer,
  peerOwnersRouteLayer,
  machinesWorkRouteLayer,
  machinesWorkLanesRouteLayer,
  fleetWorkRouteLayer,
  fleetProjectsRouteLayer,
  machinesProjectsRouteLayer,
  fleetAwarenessRouteLayer,
  needsYouRouteLayer,
  pageStatusRouteLayer,
  factoryResultsRouteLayer,
  deliveryMetricsRouteLayer,
  projectIssuesRouteLayer,
  timelapseRouteLayer,
  archMapsRouteLayer,
  factorySignalsRouteLayer,
  costsDigestRouteLayer,
  issueWorkspaceRouteLayer,
  issueMembersRouteLayer,
  issueHomesRouteLayer,
  ticketWorkRouteLayer,
  epicsRouteLayer,
  displayCurrencyRouteLayer,
  fleetUsageRouteLayer,
  settingsResolvedRouteLayer,
  fleetSettingsRouteLayer,
  directoryRouteLayer,
  anywhereIntegrationsRouteLayer,
  jiraTokenRouteLayer,
  chatPlacesRouteLayer,
  chatTiesRouteLayer,
  accountRouteLayer,
  projectTeamRouteLayer,
  teamMemberRouteLayer,
  teamQueueRouteLayer,
  teamDoorLayer, // PAN-7885
  peerDoorLayer, // PAN-7886
  teamSocialRouteLayer,
  directoryApprovalRouteLayer,
  pushRouteLayer,
  tailscaleRouteLayer,
  accessTokensRouteLayer,
  mcpRouteLayer,
  botTaskFileRouteLayer,
  mcpOAuthRouteLayer,
  mcpOAuthAdminRouteLayer,
  mcpPublicRouteLayer,
  mcpRelayRouteLayer,
  staticRouteLayer,
).pipe(
  // PAN-7369: names the route of each request of the start for the [start-requests] log.
  Layer.provide(startRequestRouteLayer),
);

// ─── Domain service layers (PAN-433: ReadModel replaces SnapshotService) ─────
// ReadModelServiceLive bootstraps during construction (reads lib modules, JSON-cleans).
// EventStoreServiceLive depends on ReadModelService (wires event subscription → read model).

// ── Overdeck resolver layers ────────────────────────────────────────────────
//
// Pattern (PAN-1938): each resolver/writer layer is wired here and added to
// DomainServicesLive. Route handlers use `yield* XxxResolver` to read from
// overdeck.db instead of calling legacy DB functions directly.
//
// Wiring order: route group converted → add its Live layer here → add to DomainServicesLive.
// CostWriter deferred until CostArchiveLive is implemented.
const OverdeckAgentsResolverLive = AgentsResolverLive.pipe(
  Layer.provide(Layer.mergeAll(DbLive, TmuxLive)),
);

const OverdeckCostResolverLive = CostResolverLive.pipe(
  Layer.provide(DbLive),
);

const ReadModelWithOverdeckLive = ReadModelServiceLive.pipe(
  Layer.provide(OverdeckAgentsResolverLive),
);

// ─── Tracker + lifecycle services (PAN-449) ───────────────────────────────────
// Optional layers: server starts even if tracker keys are not configured.
// Route handlers that need a tracker service get TrackerNotConfigured if it's absent.

const TrackerClientsLive = Layer.mergeAll(
  LinearClientOptionalLive,
  GitHubClientOptionalLive,
  RallyClientOptionalLive,
);

const IssueLifecycleServiceLive = IssueLifecycleLive.pipe(
  Layer.provide(TrackerClientsLive),
);

// PAN-6044: BrowserProfiles reads the same ServerBrowser instance (layers are memoized).
const BrowserProfilesLive = BrowserProfilesBaseLive.pipe(Layer.provide(ServerBrowserLive));
// PAN-6045: cookie import over the same host and profiles.
const BrowserCookieImportLive = BrowserCookieImportBaseLive.pipe(
  Layer.provide(Layer.mergeAll(ServerBrowserLive, BrowserProfilesLive)),
);
// PAN-6048: browser extensions over the same host and profiles.
const BrowserExtensionsLive = BrowserExtensionsBaseLive.pipe(Layer.provide(Layer.mergeAll(ServerBrowserLive, BrowserProfilesLive)));

const DomainServicesLive = Layer.mergeAll(
  ReadModelWithOverdeckLive,
  AgentStateServiceLive,
  EventStoreServiceLive.pipe(Layer.provide(ReadModelWithOverdeckLive)),
  TerminalServiceLive,
  TrackerClientsLive,
  IssueLifecycleServiceLive,
  AgentSpawnerLive,
  WorkspaceServiceLive,
  OpenRouterServiceLive,
  PanOpenLive,
  OverdeckCostResolverLive,
  ServerBrowserLive, // PAN-6037: browser host; construction never launches Chromium
  BrowserProfilesLive, // PAN-6044: browser profiles over the host
  BrowserCookieImportLive, // PAN-6045: cookie import from installed browsers and JSON files
  BrowserExtensionsLive, // PAN-6048: Manifest V3 extensions in browser profiles
  BrowserPasswordsLive, // PAN-6046: saved passwords; construction touches no key store
);

// ─── Full server layer ────────────────────────────────────────────────────────

export const makeServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;

    const httpListeningLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        yield* Effect.sync(() => {
          markDashboardListening();
          startDashboardCopyService(config.port);
          console.log(`[boot-timing] HTTP server listening at +${Math.round(performance.now())}ms (since process start)`);
          console.log(`[overdeck] Dashboard listening on http://${config.host}:${config.port}`);
          const mode = process.env['OVERDECK_MODE'] === 'production' ? 'production mode' : 'development mode';
          emitActivityEntry({
            source: 'dashboard',
            level: 'success',
            audience: 'diagnostic',
            message: `Dashboard started in ${mode}`,
          });
          emitActivityTts({
            utterance: `Dashboard started in ${mode}`,
            priority: 2,
            source: 'dashboard',
            eventType: 'dashboard.started',
          });
        });
      }),
    );

    const serverApplicationLayer = Layer.mergeAll(
      HttpRouter.serve(makeRoutesLayer, { disableLogger: true }),
      httpListeningLayer,
    );

    return serverApplicationLayer.pipe(
      Layer.provideMerge(DomainServicesLive),
      Layer.provideMerge(HttpServerLive),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(PlatformServicesLive),
    );
  }),
);

/**
 * Run the dashboard server. Requires ServerConfig to be provided by the caller.
 */
export const runServer = Layer.launch(makeServerLayer) as Effect.Effect<
  never,
  unknown,
  ServerConfig
>;
