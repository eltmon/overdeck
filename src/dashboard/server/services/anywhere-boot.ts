/**
 * Anywhere boot (PAN-4645 WI-18, D-4645-21, NFR-7).
 *
 * On every dashboard: make sure the machine key exists and keep the link-store
 * snapshot fresh (a peer dashboard sharing this home then computes the same
 * `require_token_mint` as the primary). On the primary only: wire the link
 * supervisor into the routes (status, presence) and into the link client before
 * it starts, so a link that comes online during boot finds them (PAN-5046
 * FR-9), then the unlink notification, then the SSH forward supervisor
 * (PAN-4404), which keeps one port forward per SSH machine that needs it
 * (PAN-7440), and the MCP relay
 * tunnel when the relay is switched on (PAN-5492). `main.ts` calls
 * `startAnywhere` once after the dashboard listens; `stopAnywhere` closes every
 * channel, forward and relay socket.
 */
import { readAccount } from '../../../lib/account/store.js';
import { readDirectoryUrl } from '../../../lib/anywhere/directory-config.js';
import { defaultDiscoverDeps, EndpointAdvertiser, setAdvertisedEndpointsSource } from '../../../lib/anywhere/endpoints.js';
import { setLinkRouteSource, linkFetch, closeLinkAgent } from '../../../lib/anywhere/link-client.js';
import { linksSnapshot, type MachineLink, MACHINE_LINKS_REFRESH_MS, startLinkStoreRefresh, stopLinkStoreRefresh } from '../../../lib/anywhere/link-store.js';
import { currentMachineProfile, startMachineCapabilities, stopMachineCapabilities } from '../../../lib/anywhere/machine-capabilities.js';
import { ensureMachineKey } from '../../../lib/anywhere/machine-key.js';
import { machineProjectsHashForHeartbeat } from '../../../lib/anywhere/project-origin.js';
import { sharedConversationsHashForHeartbeat } from '../../../lib/anywhere/shared-conversations.js';
import { resolveDashboardBindHost } from '../../../lib/dashboard-bind-host.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { clearJiraBindingsSnapshot, primeJiraBindings } from '../../../lib/tracker/jira-bindings.js';
import { setJiraOAuthTransport } from '../../../lib/tracker/jira-request.js';
import { createDefaultRelayCertificates } from '../../../lib/mcp/relay/cert-manager.js';
import { createDefaultRelayCtWatch } from '../../../lib/mcp/relay/ct-watch.js';
import { setDirectoryStatusSource, setRelayStatusSource } from '../../../lib/remote-access/anywhere-status.js';
import { setLinkStatusSource, setPeerUnlinkNotifier } from '../routes/machines.js';
import { getOverdeckVersion } from '../routes/misc/shared.js';
import { defaultApprovalDeps, DirectoryApprovalService, setApprovalService } from './directory-approval.js';
import { DirectoryClient, defaultOpenSocket, setDirectoryClient } from './directory-client.js';
import { directoryRoutesFor } from './directory-routes.js';
import { proveOwnMachinesFrom } from './peer-owners.js';
import { startDirectoryRtc, stopDirectoryRtc } from './directory-rtc.js';
import { InboxDedupe } from '../../../lib/triggers/inbox.js';
import { defaultRelayDeps } from '../../../lib/push/phone-prefs-relay.js';
import { triggerDeliveryDependencies } from '../routes/trigger-hooks.js';
import { InboxClient } from './inbox-client.js';
import { PhonePrefsRelayClient } from './phone-prefs-relay-client.js';
import { approvalGate } from './approval-gate.js';
import { IntegrationIntake } from './factory-intake.js';
import { createLinearHandler } from './factory-linearStart.js';
import { integrationHandlers } from './integration-handlers.js';
import { IntegrationInstalls, setIntegrationInstalls } from './integration-installs.js';
import { IntegrationLedgerStore, setIntegrationLedger } from './integration-ledger.js';
import { IntegrationTokens, setIntegrationTokens } from './integration-tokens.js';
import { JiraOAuthClient, setJiraOAuthClient } from './jira-oauth.js';
import { type LinearConversationRelay, startLinearConversationRelay } from './linear-conversation-relay.js';
import { endLostChecks, githubDoor, gitHubReactionPort, setGitHubMirror } from './factory-github.js';
import { setLinearRouteRoom } from './managed-bots/routes-rooms.js';
import { gitHubDoorWithBots } from './managed-bots/routes-tracker.js';
import { chatReactions } from './chat-reactions.js';
import { setChatTies, startChatTies, type ChatTieRunner } from './chat-tie-runner.js';
import { startGoogleChatDelegation } from './factory-google-chat.js';
import { startJiraDelegation, stopJiraDelegation } from './factory-jira.js';
import { startSlackDelegation } from './factory-slack.js';
import { GitHubDelegationStore, setGitHubDelegations } from './github-delegations.js';
import { type GitHubMirror, startGitHubMirror } from './github-mirror-service.js';
import { LinearMirrorLedger } from './linear-mirror-ledger.js';
import { type LinearMirror, startLinearMirror } from './linear-mirror-service.js';
import { LinearSessionStore, setLinearSessions } from './linear-sessions.js';
import { startMcpRelayTunnel, stopMcpRelayTunnel } from './mcp-relay-service.js';
import { type RallyDelegationService, startRallyDelegation } from './rally-delegation-service.js';
import { RelayClient, setRelayClient } from './relay-client.js';
import { setHeartbeatConversationsHashSource, setHeartbeatEndpointsHashSource, setHeartbeatMachineFactsSource } from './link-heartbeat.js';
import { startTransferSweep } from './conversation-release-service.js';
import { defaultLinkSupervisorDeps, LinkSupervisor } from './link-supervisor.js';
import { forgetStart, keepStart, keptStart } from './kept-starts.js';
import { startLinkSupervisorWired } from './link-supervisor-wiring.js';
import { setLinkPresenceSource } from './conversation-list-merged.js';
import { createLinkedConversationsSync, setLinkedConversationsSync } from './linked-conversations-sync.js';
import { createLinkedProjectsSync, setLinkedProjectsSync } from './linked-projects-sync.js';
import { createLinkedNeedsYouSync, setLinkedNeedsYouSync } from './linked-needs-you-sync.js';
import { needsYouHashForHeartbeat } from './needs-you-feed.js';
import { currentMachineLoad, startMachineLoadSampler, stopMachineLoadSampler } from './machine-load.js';
import { defaultRemoteLaneFollowerDeps, RemoteLaneFollower, setRemoteLaneFollower } from './remote-lane-follower.js';
import { defaultRemoteWorkerFollowerDeps, RemoteWorkerFollower, setRemoteWorkerFollower } from './remote-worker-follower.js';
import { LinkedBrowserSync } from './linked-browser-sync.js';
import { stopForwardsWithoutLink } from './port-forwards.js';
import { defaultSshForwardSupervisorDeps, SshForwardSupervisor } from './ssh-forward-supervisor.js';
import { setSshForwardSupervisor } from './ssh-machine-service.js';

let supervisor: LinkSupervisor | null = null;
let sshForwards: SshForwardSupervisor | null = null;
let advertiser: EndpointAdvertiser | null = null;
let directory: DirectoryClient | null = null;
let approvals: DirectoryApprovalService | null = null;
let relay: RelayClient | null = null;
let inbox: InboxClient | null = null;
let phonePrefsRelay: PhonePrefsRelayClient | null = null;
let integrationInstalls: IntegrationInstalls | null = null;
let integrationTokens: IntegrationTokens | null = null;
let integrationIntake: IntegrationIntake | null = null;
let stopApprovalGate: (() => void) | null = null;
let linearSessions: LinearSessionStore | null = null;
let unregisterLinearHandler: (() => void) | null = null;
let githubMirror: GitHubMirror | null = null;
let stopGitHubDoor: (() => void) | null = null;
let linearMirror: LinearMirror | null = null;
let rallyDelegation: RallyDelegationService | null = null;
let linearRelay: LinearConversationRelay | null = null;
let chatTies: ChatTieRunner | null = null;
let stopSlackDelegation: (() => void) | null = null;
let stopGoogleChatDelegation: (() => void) | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
let stopTransferSweep: (() => void) | null = null;
let workerFollower: RemoteWorkerFollower | null = null;
let laneFollower: RemoteLaneFollower | null = null;

/** PAN-7440: the stored route each link was last reached over, kept over a restart. Read when it is needed: the store opens after this boot begins. */
const routeKey = (link: MachineLink): string => `route:${link.id}`;
function lastRoute(link: MachineLink): string | null {
  const kept = keptStart<unknown>(routeKey(link), link.machineKey)?.value;
  return typeof kept === 'string' ? kept : null;
}
function rememberRoute(link: MachineLink, url: string | null): void {
  if (url === null) forgetStart(routeKey(link));
  else keepStart(routeKey(link), link.machineKey, url);
}

/** The port this dashboard listens on, by the same rule as ServerConfig. */
function dashboardPort(): number {
  const port = Number.parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  return Number.isNaN(port) ? 3011 : port;
}

export function currentLinkSupervisor(): LinkSupervisor | null {
  return supervisor;
}

/** `startGate` is `startApprovalGate`, handed in because its imports lead back to this module. */
export async function startAnywhere(options: { primary: boolean; startGate: () => () => void }): Promise<void> {
  await ensureMachineKey();
  startLinkStoreRefresh();
  if (!options.primary || supervisor) return;
  // PAN-5492 D-14: the MCP relay tunnel, only while the operator has the relay switched on.
  void startMcpRelayTunnel({ certificates: createDefaultRelayCertificates, ctWatch: createDefaultRelayCtWatch }).catch((error: Error) => console.warn(`[mcp-relay] could not start: ${error.message}`));

  // WI-19: advertise this machine's endpoints (descriptor + heartbeat hash); refreshed every 10 min.
  const { environmentId } = await ensureEnvironmentIdentity();
  advertiser = new EndpointAdvertiser(
    defaultDiscoverDeps(dashboardPort(), environmentId, resolveDashboardBindHost(process.env)),
  );
  setAdvertisedEndpointsSource(() => advertiser?.current() ?? []);
  setHeartbeatEndpointsHashSource(() => advertiser?.hash() ?? '');
  setHeartbeatConversationsHashSource(sharedConversationsHashForHeartbeat);
  // PAN-4651 D-4651-8: load every 15 s, capability tags every 10 min; the heartbeat reads the last values.
  startMachineLoadSampler();
  startMachineCapabilities();
  setHeartbeatMachineFactsSource(() => {
    const load = currentMachineLoad();
    const profile = currentMachineProfile();
    const projectsHash = machineProjectsHashForHeartbeat();
    const needsYouHash = needsYouHashForHeartbeat();
    return {
      ...(load ? { load } : {}),
      ...(profile ? { tags: profile.tags, placement: profile.placement } : {}),
      ...(projectsHash ? { projectsHash } : {}),
      ...(needsYouHash ? { needsYouHash } : {}),
    };
  });
  await advertiser.start();

  // WI-9: the overdeck.ai directory socket; a signed-out machine opens none (FR-2356-2).
  const serverVersion = await getOverdeckVersion();
  directory = new DirectoryClient({
    readAccount,
    readDirectoryUrl,
    identity: ensureEnvironmentIdentity,
    machineKey: ensureMachineKey,
    endpoints: () => advertiser?.current() ?? [],
    endpointsHash: () => advertiser?.hash() ?? '',
    serverVersion,
    linkedEnvironmentIds: () => new Set(linksSnapshot().filter((l) => l.revokedAt === null).map((l) => l.environmentId)),
    openSocket: defaultOpenSocket,
    random: Math.random,
  });
  setDirectoryClient(directory);
  proveOwnMachinesFrom(directory); // PAN-7886
  // PAN-6146: integration intake, installs cache and token client subscribe before the socket opens (D-11).
  integrationInstalls = new IntegrationInstalls(directory);
  integrationInstalls.start();
  integrationInstalls.follow(approvalGate.connectedAccounts); // PAN-8525
  setIntegrationInstalls(integrationInstalls);
  integrationTokens = new IntegrationTokens({ directory, keyPair: ensureMachineKey, now: Date.now });
  integrationTokens.start();
  setIntegrationTokens(integrationTokens);
  // PAN-6924: this process makes the Jira calls of connected sites, for itself and for every other process.
  await primeJiraBindings().catch((error: Error) => console.warn(`[jira-oauth] ${error.message}`));
  const jiraOAuth = new JiraOAuthClient({
    tokens: integrationTokens,
    installs: integrationInstalls,
    readAccount,
    environmentId: async () => environmentId,
    fetch: globalThis.fetch,
  });
  setJiraOAuthClient(jiraOAuth);
  setJiraOAuthTransport(jiraOAuth.call);
  // PAN-6147: the Linear delegation handler and its session map, registered before the intake starts.
  linearSessions = new LinearSessionStore();
  setLinearSessions(linearSessions);
  // PAN-6149 D-14: one mirror ledger, shared, so a Linear reply sees the question keys the mirror wrote.
  const linearMirrorLedger = new LinearMirrorLedger();
  unregisterLinearHandler = integrationHandlers.register(createLinearHandler({ sessions: linearSessions, ledger: linearMirrorLedger }));
  setLinearRouteRoom(integrationTokens); // PAN-8194
  // PAN-6148: mirror progress, plan, questions, PR and result into each delegated issue's Linear session.
  linearMirror = startLinearMirror({ sessions: linearSessions, tokens: integrationTokens, ledger: linearMirrorLedger });
  // PAN-6149 D-13: post each mention conversation's answer to its Linear session when its turn ends.
  linearRelay = startLinearConversationRelay({ sessions: linearSessions, tokens: integrationTokens });
  // PAN-7880: the chat places that are tied to a conversation; both providers post through it.
  chatTies = startChatTies({ installs: integrationInstalls });
  setChatTies(chatTies);
  // PAN-6601: the Slack handler and its thread relay, registered before the intake starts.
  stopSlackDelegation = startSlackDelegation({ tokens: integrationTokens, handlers: integrationHandlers, installs: integrationInstalls, chatTies });
  // PAN-7718: the same for Google Chat; its posts go through the directory.
  stopGoogleChatDelegation = startGoogleChatDelegation({ directory, handlers: integrationHandlers, installs: integrationInstalls, chatTies });
  // PAN-6528 D-2: one ledger store, shared with the management routes through the accessor.
  const integrationLedger = new IntegrationLedgerStore();
  setIntegrationLedger(integrationLedger);
  // PAN-6509: read Rally discussion commands and post results; the same ledger as the intake, so one post acts once.
  rallyDelegation = startRallyDelegation({ ledger: integrationLedger });
  // GitHub App deliveries use the local signed webhook, even when signed out of overdeck.ai.
  const githubDelegations = new GitHubDelegationStore();
  // PAN-7796: before the first delivery can open a check of its own.
  await endLostChecks(githubDelegations).catch((error: unknown) => console.error('[github-agent] the open checks could not be read:', error));
  setGitHubDelegations(githubDelegations);
  githubMirror = startGitHubMirror({
    store: githubDelegations,
    dashboardUrl: process.env['DASHBOARD_URL'] ?? `http://localhost:${dashboardPort()}`,
  });
  setGitHubMirror(githubMirror);
  const closings = [approvalGate.register(gitHubDoorWithBots(githubDoor())), chatReactions.register('github', gitHubReactionPort())];
  stopGitHubDoor = () => { for (const close of closings) close(); };
  // PAN-6508: Jira automation deliveries reach Jira triggers; the store, mirror and port live here too.
  startJiraDelegation();
  integrationIntake = new IntegrationIntake(directory, {
    keyPair: ensureMachineKey,
    environmentId: async () => (await ensureEnvironmentIdentity()).environmentId,
    installs: integrationInstalls,
    ledger: integrationLedger,
    handlers: integrationHandlers,
    tokens: integrationTokens,
    gate: approvalGate,
    now: Date.now,
  });
  integrationIntake.start();
  // PAN-7881: after every door has registered at the gate.
  stopApprovalGate = options.startGate();
  await directory.start();
  // WI-11: `rtc://` and `rtc+turn://` routes dial through the directory; incoming data channels
  // run the same secure-channel handshake as TCP.
  // WI-17: relay dials are refused once the plan or the month's allowance says so, and metered.
  relay = new RelayClient(directory);
  relay.start();
  setRelayClient(relay);
  startDirectoryRtc(directory, relay);
  // WI-18: the status card's directory and relay lines.
  setDirectoryStatusSource(() => {
    const status = directory?.status();
    if (!status?.signedIn) return null;
    return { state: status.state, plan: status.plan, url: status.url, refusal: status.refusal };
  });
  setRelayStatusSource(() => {
    // Only a plan with the relay has relay lines, as the last welcome said.
    const status = directory?.status();
    if (!status?.signedIn || !status.relayAllowed) return null;
    const current = relay?.relayStatus();
    if (!current?.status) return null;
    return { using: current.using, bytesUsed: current.status.bytesUsed, capBytes: current.status.capBytes, stopped: current.status.stopped };
  });
  // WI-14: two-screen approvals; their views ride in GET /api/directory.
  approvals = new DirectoryApprovalService(defaultApprovalDeps(directory, () => advertiser?.current() ?? []));
  setApprovalService(approvals);
  // WI-19: deliver the webhook events the directory inbox held while this machine was away.
  inbox = new InboxClient(directory, { keyPair: ensureMachineKey, delivery: triggerDeliveryDependencies, dedupe: new InboxDedupe() });
  inbox.start();
  // PAN-5022: apply the notification preferences a phone left at the directory while unreachable.
  phonePrefsRelay = new PhonePrefsRelayClient(directory, defaultRelayDeps({ keyPair: ensureMachineKey, environmentId: async () => environmentId }));
  phonePrefsRelay.start();
  const approvalViews = approvals;
  directory.setApprovalViews(() => approvalViews.views());

  // PAN-4650 WI-3: linked machines' conversation lists, fetched on connect and on a changed hash.
  const linkedConversations = createLinkedConversationsSync();
  setLinkedConversationsSync(linkedConversations);
  // PAN-4651 WI-3: linked machines' project lists, same trigger rule (connect + changed hash).
  const linkedProjects = createLinkedProjectsSync();
  setLinkedProjectsSync(linkedProjects);
  // PAN-4651 WI-20: linked machines' Needs-You feeds, same trigger rule.
  const linkedNeedsYou = createLinkedNeedsYouSync();
  setLinkedNeedsYouSync(linkedNeedsYou);
  // PAN-6047 §5.8: linked browser tabs reload on reconnect and close on unlink.
  const linkedBrowser = new LinkedBrowserSync();
  // Before the link supervisor, which can ask for a forward at its first connect.
  const forwards = new SshForwardSupervisor(defaultSshForwardSupervisorDeps((linkId, routes) => supervisor?.updateRoutes(linkId, routes), lastRoute));
  sshForwards = forwards;
  supervisor = new LinkSupervisor({
    ...defaultLinkSupervisorDeps(serverVersion),
    lastRoute,
    rememberRoute,
    needForward: (link) => forwards.need(link.id),
    // WI-12: direct, relay and directory-reported routes, offered while the directory lists the peer.
    dynamicRoutes: (link) =>
      directoryRoutesFor(link, directory && {
        isOnline: () => directory?.isOnline() ?? false,
        machine: (environmentId) => directory?.machine(environmentId) ?? null,
        relayEntitled: () => relay?.relayEntitled() ?? false,
      }),
    relayEntitled: () => relay?.relayEntitled() ?? false,
    onDescriptor: (link) =>
      Promise.all([...[linkedConversations, linkedProjects, linkedNeedsYou].map((sync) => sync.onConnect(link)), linkedBrowser.onConnect(link)]).then(() => undefined),
    onHeartbeat: (link, payload) =>
      Promise.all([
        ...[linkedConversations, linkedProjects, linkedNeedsYou].map((sync) => sync.onHeartbeat(link, payload)),
        linkedBrowser.onHeartbeat(link),
      ]).then(() => undefined),
  });
  startLinkSupervisorWired(supervisor, [setLinkStatusSource, setLinkPresenceSource, setLinkRouteSource]);
  // PAN-4651 WI-12: follow workers delegated to linked machines; resumes running stand-ins from disk.
  const linkSupervisor = supervisor;
  const linkOnline = (environmentId: string): boolean => linkSupervisor.routeFor(environmentId)?.state === 'online';
  workerFollower = new RemoteWorkerFollower(defaultRemoteWorkerFollowerDeps(linkOnline));
  setRemoteWorkerFollower(workerFollower);
  await workerFollower.start().catch((error: Error) => console.warn(`[anywhere] could not resume remote workers: ${error.message}`));
  // PAN-4638 WI-7: follow gauntlet lanes running on linked machines; resumes stand-ins from disk.
  laneFollower = new RemoteLaneFollower(defaultRemoteLaneFollowerDeps(linkOnline));
  setRemoteLaneFollower(laneFollower);
  await laneFollower.start().catch((error: Error) => console.warn(`[anywhere] could not resume remote lanes: ${error.message}`));
  setPeerUnlinkNotifier(async (link) => {
    try {
      const response = await linkFetch(link.environmentId, '/api/machines/self', { method: 'DELETE', actor: 'operator' });
      return response.status === 200;
    } finally {
      closeLinkAgent(link.environmentId);
    }
  });
  // Links created or removed by the routes (or another process) are picked up
  // on the same cadence as the store snapshot.
  reconcileTimer = setInterval(() => {
    supervisor?.reconcile();
    const active = linksSnapshot().filter((link) => link.revokedAt === null).map((link) => link.environmentId);
    linkedConversations.prune(active);
    linkedProjects.prune(active);
    linkedNeedsYou.prune(active);
    void linkedBrowser.prune(active).catch((error: Error) => console.warn(`[anywhere] linked browser cleanup failed: ${error.message}`));
    // PAN-4650 WI-18: a forward closes when its link goes away.
    stopForwardsWithoutLink(active);
  }, MACHINE_LINKS_REFRESH_MS);
  reconcileTimer.unref?.();
  // PAN-4650 WI-9: Pull here transfer directories live at most 15 minutes.
  stopTransferSweep = startTransferSweep();

  setSshForwardSupervisor(forwards);
  await forwards.start().catch((error: Error) => console.warn(`[ssh-machines] could not start SSH forwards: ${error.message}`));
}

export function stopAnywhere(): void {
  stopMcpRelayTunnel();
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
  stopTransferSweep?.();
  stopTransferSweep = null;
  sshForwards?.stop();
  sshForwards = null;
  setSshForwardSupervisor(null);
  setLinkPresenceSource(null);
  workerFollower?.stop();
  workerFollower = null;
  setRemoteWorkerFollower(null);
  laneFollower?.stop();
  laneFollower = null;
  setRemoteLaneFollower(null);
  supervisor?.stop();
  supervisor = null;
  inbox?.stop();
  inbox = null;
  phonePrefsRelay?.stop();
  phonePrefsRelay = null;
  integrationIntake?.stop();
  integrationIntake = null;
  stopApprovalGate?.();
  stopApprovalGate = null;
  setIntegrationLedger(null);
  stopGitHubDoor?.();
  stopGitHubDoor = null;
  githubMirror?.stop();
  githubMirror = null;
  setGitHubMirror(null);
  setGitHubDelegations(null);
  stopJiraDelegation();
  linearMirror?.stop();
  linearMirror = null;
  rallyDelegation?.stop();
  rallyDelegation = null;
  linearRelay?.stop();
  linearRelay = null;
  stopSlackDelegation?.();
  stopSlackDelegation = null;
  stopGoogleChatDelegation?.();
  stopGoogleChatDelegation = null;
  chatTies?.stop();
  chatTies = null;
  setChatTies(null);
  unregisterLinearHandler?.();
  setLinearRouteRoom(null);
  unregisterLinearHandler = null;
  linearSessions = null;
  setLinearSessions(null);
  setJiraOAuthTransport(null);
  setJiraOAuthClient(null);
  clearJiraBindingsSnapshot();
  integrationTokens?.stop();
  integrationTokens = null;
  setIntegrationTokens(null);
  integrationInstalls?.stop();
  integrationInstalls = null;
  setIntegrationInstalls(null);
  approvals?.stop();
  approvals = null;
  setApprovalService(null);
  setDirectoryStatusSource(null);
  setRelayStatusSource(null);
  stopDirectoryRtc();
  relay?.stop();
  relay = null;
  setRelayClient(null);
  directory?.setApprovalViews(null);
  directory?.stop();
  directory = null;
  setDirectoryClient(null);
  advertiser?.stop();
  advertiser = null;
  setAdvertisedEndpointsSource(null);
  setHeartbeatEndpointsHashSource(null);
  setHeartbeatConversationsHashSource(null);
  setHeartbeatMachineFactsSource(null);
  setLinkedProjectsSync(null);
  setLinkedNeedsYouSync(null);
  setLinkedConversationsSync(null);
  stopMachineLoadSampler();
  stopMachineCapabilities();
  setLinkStatusSource(null);
  setLinkRouteSource(null);
  setPeerUnlinkNotifier(null);
  stopLinkStoreRefresh();
}
