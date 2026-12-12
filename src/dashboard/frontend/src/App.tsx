import { lazy, Suspense, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';
import { capture, capturePageview } from './lib/telemetry';
import { useVisualViewportVars } from './lib/visualViewport';
import { fetchWithTimeout } from './lib/apiFetch';
import { dashboardMutationJsonHeaders } from './lib/wsTransport';
import { EmergencyStopOverlay } from './components/EmergencyStopOverlay';
import { ShutdownDialog } from './components/ShutdownDialog';
import { EventRouter } from './components/EventRouter';
import { sharedRouteCode } from './components/chat/sharing/joinApi';
import { SearchModal } from './components/search/SearchModal';
import { CommandPalette, type ConversationPaletteOpenRequest } from './components/CommandPalette';
import { CookieImportWizardHost } from './components/browser-import/CookieImportWizardHost';
import { DesktopWebviewHost } from './components/Stage/panes/browser/native/DesktopWebviewHost'
import { useDesktopWebLinks } from './lib/desktopWebLinks';
import { NO_PROJECT_KEY } from './components/CommandDeck/projectsData';
import { clearLastProjectKey, initialProjectKey, isKnownProjectKey, readAllProjectsDeck, readLastProjectKey, rememberDeckSelection } from './lib/lastProject';
import { IssueDrawer } from './components/drawer/IssueDrawer';
import { IssueDrawerAvailableContext } from './components/drawer/issueDrawerAvailableContext';
import { ResumableSessionDialog } from './components/ResumableSessionDialog';
import type { CreatedProject } from './components/project/new/useProjectCreateIntent';
import { takeAddProjectReturnTo, useAddProjectDialog } from './components/project/new/addProjectDialogStore';
import { requestLauncherFocusAfterCreate } from './components/Stage/launcherFocusStore';
import { Tab } from './components/Header';
import { LeftColumn } from './components/frame/LeftColumn';
import { UpdateDialog } from './components/UpdateDialog';
import { TasksDialog } from './components/TasksDialog';
import { PrdViewer } from './components/PrdViewer';
import { XBriefFullscreen } from './components/xbrief';

import { useCodexAutoRetry } from './hooks/useCodexAutoRetry';
import { CostWarningStyles } from './components/shared/costWarning';
import { Issue } from './types';
import { useDashboardStore, selectDashboardLifecycle } from './lib/store';
import { useConnectionState } from './lib/connectionState';
import { usePanesStore } from './lib/panesStore';
import { fetchExperimentalFeaturesEnabled, isExperimentalTab } from './lib/experimentalFeatures';
import type { ViewMode as ConversationViewMode } from './components/chat/ConversationPanel';
import {
  conversationHitNeedsLocator,
  describeConversationHitOpenFailure,
  fetchBackendHealth,
  fetchCliproxyStatus,
  fetchConversationMessageLocator,
  fetchTrackerStatus,
  getCachedSupervisorUrl,
  restartCliproxy,
} from './App/api';
import {
  buildConversationUrl,
  getCockpitRouteFromPath,
  getCommandDeckProjectRouteFromPath,
  getConversationRouteState,
  getProjectCreatedNavigation,
  getIssueIdFromPath,
  issueRouteSurface,
  getLastTab,
  getSessionKeyFromSearch,
  getWorkspaceRouteFromPath,
  LAST_TAB_STORAGE_KEY,
  normalizeCurrentRoute,
  TAB_PATHS,
  type ConversationViewModeMap,
} from './App/routes';
import {
  SharedConversationRoute,
  StandaloneConversationPopoutRoute,
  StandaloneDiffPopoutRoute,
  StandaloneFlywheelPopoutRoute,
  StandalonePaneRoute,
  StandaloneTerminalRoute,
} from './App/LazyHosts';
import { AppRoutes, type PendingConversationTarget } from './App/AppRoutes';
import { useAppShortcuts } from './App/hooks/useAppShortcuts';
import { ShortcutsSheet } from './lib/shortcuts/ShortcutsSheet';
import { AppChrome } from './App/AppChrome';
import { DeckNavigationProvider, deckNavigationActions, type DeckNavigation, type DeckTarget } from './components/frame/deck/deckNavigation';
import { UiCommandsHost } from './components/open/UiCommandsHost';
import { OpenPathHost } from './components/open/OpenPathHost';
import { ConversationLinkOpenerProvider } from './components/chat/ConversationLinkOpener';
import { useUiMode } from './lib/simple/uiMode';
import { AppLiveStoreHost, countRunningAgents } from './App/AppLiveStoreHost';
import { PaneWindowInbox } from './components/Stage/paneWindows/PaneWindowInbox';

export {
  buildConversationUrl,
  getCockpitRouteFromPath,
  getCommandDeckProjectRouteFromPath,
  getConversationRouteState,
  getConversationViewModeFromSearch,
  getConvIdFromPath,
  getSessionKeyFromSearch,
  getWorkspaceRouteFromPath,
  normalizeLegacyAwaitingMergeRoute,
  parseConversationViewModes,
  serializeConversationViewModes,
} from './App/routes';
export type { ConversationViewModeMap } from './App/routes';

// PAN-2355 (D-4) — the phone shell loads in its own chunk; the desktop bundle
// carries only this lazy import.
const MobileApp = lazy(() => import('./components/mobile/MobileApp'));

function TasksViewerHost() {
  const issueId = useDashboardStore((state) => state.tasksViewerIssueId);
  const closeTasksViewer = useDashboardStore((state) => state.closeTasksViewer);
  if (!issueId) return null;
  return <TasksDialog issueId={issueId} isOpen onClose={closeTasksViewer} />;
}

function PrdViewerHost() {
  const issueId = useDashboardStore((state) => state.prdViewerIssueId);
  const closePrdViewer = useDashboardStore((state) => state.closePrdViewer);
  if (!issueId) return null;
  return <PrdViewer issueId={issueId} onClose={closePrdViewer} />;
}

export default function App() {
  useVisualViewportVars();
  useEffect(() => {
    normalizeCurrentRoute();
    // PAN-4475: the shared-conversation route is chosen on load; a same-tab hash change into it reloads.
    const onHash = () => { if (sharedRouteCode(window.location.hash)) window.location.reload(); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const sharedCode = sharedRouteCode(window.location.hash);
  if (sharedCode) return <Suspense fallback={null}><SharedConversationRoute code={sharedCode} /></Suspense>;
  const terminalPath = window.location.pathname;
  const terminalSession = new URLSearchParams(window.location.search).get('terminal');
  if (terminalPath.startsWith('/terminal/') || terminalSession) {
    const sessionName = terminalPath.startsWith('/terminal/')
      ? terminalPath.replace('/terminal/', '')
      : terminalSession!;
    const token = new URLSearchParams(window.location.search).get('token') ?? undefined;
    return <Suspense fallback={null}><StandaloneTerminalRoute sessionName={sessionName} token={token} /></Suspense>;
  }

  // /popout/conversation/<id> — bare conversation window, no dashboard chrome.
  // Match before the existing /popout/diff route so its path-prefix never swallows
  // a numeric segment.
  const conversationPopoutMatch = terminalPath.match(/^\/popout\/conversation\/([^/]+)$/);
  if (conversationPopoutMatch) {
    return <Suspense fallback={null}><StandaloneConversationPopoutRoute conversationId={conversationPopoutMatch[1]!} /></Suspense>;
  }

  if (terminalPath === '/popout/flywheel-conversation') return <Suspense fallback={null}><StandaloneFlywheelPopoutRoute /></Suspense>;

  if (terminalPath === '/popout/diff') {
    return <Suspense fallback={null}><StandaloneDiffPopoutRoute /></Suspense>;
  }
  if (terminalPath === '/popout/pane') return <Suspense fallback={null}><StandalonePaneRoute /></Suspense>;

  // PAN-6051: /m/browser is the phone browser (D-3).
  if (
    terminalPath === '/m' || terminalPath === '/m/' || terminalPath === '/m/pipeline' || terminalPath === '/m/pipeline/'
    || terminalPath === '/m/browser' || terminalPath === '/m/browser/'
  ) {
    return <Suspense fallback={null}><MobileApp /></Suspense>;
  }

  const [activeTab, setActiveTabState] = useState<Tab>(() => getConversationRouteState().tab);
  const [, setSelectedAgentState] = useState<string | null>(() => {
    const hash = window.location.hash;
    if (hash.startsWith('#agent=')) return decodeURIComponent(hash.slice(7));
    return null;
  });
  const setSelectedAgent = useCallback((id: string | null) => {
    setSelectedAgentState(id);
    if (id) {
      window.history.replaceState(null, '', `${window.location.pathname}#agent=${encodeURIComponent(id)}`);
    } else {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);
  useCodexAutoRetry();
  // Sync deep-link on hash change (browser back/forward or direct navigation)
  useEffect(() => {
    const onHashChange = () => {
      const hash = window.location.hash;
      if (hash.startsWith('#agent=')) {
        setSelectedAgentState(decodeURIComponent(hash.slice(7)));
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Conversation deep-link state (/conv/:id?view=terminal&views=161:terminal)
  const initialConversationRoute = getConversationRouteState();
  const initialCockpitRoute = getCockpitRouteFromPath();
  const initialProjectRoute = getCommandDeckProjectRouteFromPath();
  const initialSessionKey = getSessionKeyFromSearch();
  const [selectedConvId, setSelectedConvIdState] = useState<string | null>(() => initialConversationRoute.convId);
  // PAN-1561: the project whose deck is shown in the Command Deck, driven by the
  // sidebar's Projects rail.
  // PAN-5335 WI-5: a fresh load of a non-project route (e.g. /activity) restores
  // the last project selected, until the registered-projects query confirms it
  // still exists. Computed once (not per render, which would re-read
  // localStorage on every App render) in this lazy initializer.
  const [initialProjectSelection] = useState(() => initialProjectKey({
    routeProject: initialCockpitRoute?.project ?? initialProjectRoute,
    pathname: window.location.pathname,
    stored: readLastProjectKey(),
    allProjectsDeck: readAllProjectsDeck(),
  }));
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(
    () => initialProjectSelection.key,
  );
  // The storage-derived key still pending validation, or null once validated
  // (or there was nothing to validate). Captured so the effect below checks
  // that exact key, not whatever the operator may have since picked.
  const pendingStorageProjectKeyRef = useRef<string | null>(
    initialProjectSelection.fromStorage ? initialProjectSelection.key : null,
  );
  useEffect(() => {
    if (selectedProjectKey !== null) rememberDeckSelection(selectedProjectKey);
  }, [selectedProjectKey]);
  const [conversationViewMode, setConversationViewModeState] = useState<ConversationViewMode>(
    () => initialConversationRoute.viewMode,
  );
  const [conversationViewModes, setConversationViewModes] = useState<ConversationViewModeMap>(
    () => initialConversationRoute.viewModes,
  );
  // Cockpit deep-link (PAN-2005): the issue cockpit tab restored from
  // /command-deck/<project>/<issue>. Mirrors the conversation deep-link pattern.
  const [cockpitRoute, setCockpitRouteState] = useState<{ project: string; issue: string } | null>(
    () => initialCockpitRoute,
  );
  // Workspace deep-link (PAN-1990): restored from /workspace/<id>.
  const [workspaceRouteId, setWorkspaceRouteId] = useState<string | null>(() => getWorkspaceRouteFromPath());
  // Last-written command-deck path. The conversation-route sync rewrites the
  // URL whenever the active conversation clears — which every issue click does
  // via setSelectedConversation(null) — and collapsing that write to bare
  // /command-deck clobbered the cockpit deep-link the issue selection just
  // wrote. Deriving the cleared-conversation URL from this ref makes the two
  // writers order-insensitive.
  const commandDeckPathRef = useRef<string>(
    initialCockpitRoute
      ? `/command-deck/${encodeURIComponent(initialCockpitRoute.project)}/${encodeURIComponent(initialCockpitRoute.issue)}`
      : initialProjectRoute
        ? `/command-deck/${encodeURIComponent(initialProjectRoute)}`
        : '/command-deck',
  );
  const setConversationRoute = useCallback((id: string | null, viewMode: ConversationViewMode = 'conversation', syncUrl = true) => {
    setSelectedConvIdState(id);
    setConversationViewModeState(id ? viewMode : 'conversation');
    setConversationViewModes((current) => {
      const next = { ...current };
      if (id && viewMode === 'terminal') {
        next[id] = 'terminal';
      } else if (id) {
        delete next[id];
      }
      if (syncUrl) window.history.replaceState(null, '', id ? buildConversationUrl(id, viewMode, current) : commandDeckPathRef.current);
      return next;
    });
  }, []);
  const setSelectedConvId = useCallback((id: string | null) => {
    const nextViewMode = id ? (conversationViewModes[id] ?? 'conversation') : 'conversation';
    setConversationRoute(id, nextViewMode);
  }, [conversationViewModes, setConversationRoute]);
  const setConversationViewMode = useCallback((viewMode: ConversationViewMode) => {
    setConversationRoute(selectedConvId, viewMode);
  }, [selectedConvId, setConversationRoute]);


  const queryClient = useQueryClient();

  const handleNewProject = useCallback(() => useAddProjectDialog.getState().show(), []);

  const handleProjectCreated = useCallback((project: CreatedProject) => {
    void queryClient.invalidateQueries({ queryKey: ['command-deck-projects'] });
    void queryClient.invalidateQueries({ queryKey: ['registered-projects'] });
    setSelectedProjectKey(project.key);
    const target = getProjectCreatedNavigation(project.key, takeAddProjectReturnTo()); // honors returnTo=/workspaces/new from the chips
    setActiveTabState(target.tab);
    if (target.tab === 'command-deck') commandDeckPathRef.current = target.path;
    if (window.location.pathname !== target.path) window.history.pushState(target.state, '', target.path);
    // Same reason as handleSelectProject: the new project is newer intent than a
    // lingering conversation route, which would flip the deck away on remount.
    // syncUrl only for the deck target: the route clear replaces the URL with the
    // deck path, which would clobber the /workspaces/new?project= return path.
    setConversationRoute(null, 'conversation', target.tab === 'command-deck');
    usePanesStore.getState().ensureHome(project.key);
    requestLauncherFocusAfterCreate(target.tab, project.key);
  }, [queryClient, setConversationRoute]);
  const [_planDialogIssueId, setPlanDialogIssueId] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isUpdateDialogOpen, setIsUpdateDialogOpen] = useState(false);
  // Issue prefix of the deck's selected project, reported by CommandDeck — scopes
  // the app-bar search to that project (PAN-1593).
  const [searchProjectPrefix, setSearchProjectPrefix] = useState<string | null>(null);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [paletteInitialScope, setPaletteInitialScope] = useState<'all' | 'conversations'>('all');
  const [pendingConversationTarget, setPendingConversationTarget] = useState<PendingConversationTarget | null>(null);
  const [trackerBannerDismissed, setTrackerBannerDismissed] = useState(false);

  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId);
  const drawerOpen = drawerIssueId !== null;
  const openIssue = useDashboardStore((state) => state.openIssue);
  const openIssueFromRoute = useDashboardStore((state) => state.openIssueFromRoute);
  const syncDrawerFromUrl = useDashboardStore((state) => state.syncDrawerFromUrl);

  // Dashboard lifecycle state from event store (restart events)
  const dashboardLifecycle = useDashboardStore(selectDashboardLifecycle);

  // Backend health check — poll every 5s so we catch outages quickly
  const { isError: backendDown, failureCount: backendFailureCount, dataUpdatedAt, errorUpdatedAt } = useQuery({
    queryKey: ['backend-health'],
    queryFn: fetchBackendHealth,
    refetchInterval: 5000,
    refetchIntervalInBackground: true,
    retry: 1, // one retry before marking as error
    retryDelay: 1000,
    staleTime: 0,
  });
  // Feed the connection store (PAN-4279) on every poll: 2 failed polls ⇒
  // unreachable, one success ⇒ reachable, so a single hiccup never latches it.
  const backendUnreachable = backendDown && backendFailureCount >= 2;
  useEffect(() => {
    useConnectionState.getState().setServerReachable(!backendUnreachable);
  }, [backendUnreachable, dataUpdatedAt, errorUpdatedAt]);
  useEffect(() => {
    useConnectionState.getState().setRestarting(dashboardLifecycle.active);
  }, [dashboardLifecycle.active]);

  // Check tracker status for missing API keys
  const { data: trackerStatus } = useQuery({
    queryKey: ['tracker-status'],
    queryFn: fetchTrackerStatus,
    refetchInterval: 60000,
    retry: false,
  });

  const missingKeyTrackers = trackerStatus?.configured.filter(t => !t.hasKey) || [];

  // CLIProxy health check — poll every 10s
  const { data: cliproxyStatus } = useQuery({
    queryKey: ['cliproxy-status'],
    queryFn: fetchCliproxyStatus,
    refetchInterval: 10_000,
    refetchIntervalInBackground: true,
    retry: 1,
    retryDelay: 1000,
    staleTime: 0,
  });

  const showCliproxyBanner = cliproxyStatus && !cliproxyStatus.running;
  // `data` is undefined while the settings query is loading (or errored) and
  // a boolean once it settles — fetchExperimentalFeaturesEnabled always returns
  // true/false. We must NOT default to false: doing so makes the redirect
  // effect below bounce a deep-link to an experimental route (e.g. /agents) to
  // /home during the loading window, before the settings resolve — so a reload
  // with experimental features ON would always lose the route.
  const { data: experimentalFeaturesEnabled } = useQuery({
    queryKey: ['settings', 'experimental-features'],
    queryFn: fetchExperimentalFeaturesEnabled,
    staleTime: 30_000,
  });
  const experimentalFeaturesKnown = experimentalFeaturesEnabled === true || experimentalFeaturesEnabled === false;

  const restartCliproxyMutation = useMutation({
    mutationFn: restartCliproxy,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['cliproxy-status'] });
      toast.success('CLIProxy restarted successfully');
    },
    onError: (err: Error) => {
      toast.error('Failed to restart CLIProxy: ' + err.message);
    },
  });

  // Force Restart for the dashboard backend. Three-layer fallback chain:
  // 1. Electron bridge — most direct, available only in desktop app
  // 2. Dashboard's own endpoint — works when dashboard is wedged but responding
  // 3. Supervisor sidecar — works even when dashboard is fully dead; URL was
  //    cached from the last healthy /api/version poll.
  const restartBackendMutation = useMutation({
    mutationFn: async () => {
      const bridge = window.overdeckBridge;
      if (bridge?.restartDashboard) {
        await bridge.restartDashboard();
        return;
      }

      // Layer 2 — try dashboard endpoint (short timeout since it may hang if wedged)
      try {
        const res = await fetch('/api/system/restart-dashboard', {
          method: 'POST',
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) return;
      } catch {
        // Fall through to supervisor
      }

      // Layer 3 — supervisor sidecar, independent of dashboard process
      const supervisorUrl = getCachedSupervisorUrl();
      if (!supervisorUrl) {
        throw new Error('Dashboard is unreachable and supervisor URL is unknown — try restarting from the CLI.');
      }
      // PAN-5714: the supervisor restarts only for the internal token or this tab's CSRF token.
      // The session mint behind the headers may hang on a wedged dashboard, so it gets 2 s.
      let headerTimer: ReturnType<typeof setTimeout> | undefined;
      const headers = await Promise.race([
        dashboardMutationJsonHeaders(),
        new Promise<never>((_, reject) => { headerTimer = setTimeout(() => reject(new Error('CSRF headers timed out')), 2000); }),
      ]).catch(() => ({})).finally(() => clearTimeout(headerTimer));
      const res = await fetch(`${supervisorUrl}/restart-dashboard`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`Supervisor returned ${res.status}`);
    },
    onSuccess: () => {
      toast.success('Restart requested — reconnecting…');
    },
    onError: (err: Error) => {
      toast.error('Restart failed: ' + err.message);
    },
  });

  // URL-synced tab navigation. Only bounce experimental tabs once the settings
  // query has actually resolved to "off"; during loading we honor the requested
  // tab and let the effect below reconcile once the value is known.
  const setActiveTab = useCallback((tab: Tab) => {
    const denyExperimental = experimentalFeaturesKnown && !experimentalFeaturesEnabled;
    const nextTab = denyExperimental && isExperimentalTab(tab) ? 'home' : tab;
    setActiveTabState(nextTab);
    capture('dashboard_tab_viewed', { tab: nextTab });
    capturePageview(nextTab);
    const path = TAB_PATHS[nextTab];
    if (window.location.pathname !== path) {
      window.history.pushState({ tab: nextTab }, '', path);
    }
  }, [experimentalFeaturesEnabled, experimentalFeaturesKnown]);

  // PAN-6357: setActiveTab does not run on first load; count the initial tab once.
  const initialTabRef = useRef(activeTab);
  useEffect(() => {
    capturePageview(initialTabRef.current);
  }, []);

  useEffect(() => {
    if (!experimentalFeaturesKnown) return;
    if (!experimentalFeaturesEnabled && isExperimentalTab(activeTab)) {
      setActiveTab('home');
    }
  }, [activeTab, experimentalFeaturesEnabled, experimentalFeaturesKnown, setActiveTab]);

  // PAN-1234: remember the last active surface so /issues/:id can land there.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(LAST_TAB_STORAGE_KEY, activeTab);
    } catch {
      // ignore
    }
  }, [activeTab]);

  // PAN-1234: /issues/:id opens the drawer without rewriting the URL.
  // PAN-2908: in simple mode the same URL opens the simple issue page instead.
  // PAN-6014: except a link to one agent's session (`?agent=`, what a Needs-you
  // permission row opens): that is the agent's conversation view, the drawer's
  // Conversation | Terminal session, in either mode — the simple page has no
  // terminal and could not answer the prompt.
  const applyIssueRoute = useCallback(() => {
    const issueId = getIssueIdFromPath();
    if (!issueId) return;
    if (issueRouteSurface(useUiMode.getState().mode) === 'simple-page') {
      if (activeTab !== 'home') {
        setActiveTabState('home');
      }
      useUiMode.getState().openSimpleIssue(issueId);
      return;
    }
    // Ensure the parent surface is active (initial load may resolve it from
    // getTabFromPath, but popstate can arrive with any tab).
    // In simple mode the agent session opens over the simple home it came from.
    const targetTab = useUiMode.getState().mode === 'simple' ? 'home' : getLastTab() ?? 'pipeline';
    if (activeTab !== targetTab) {
      setActiveTabState(targetTab);
    }
    openIssueFromRoute(issueId, TAB_PATHS[targetTab], window.location.pathname);
  }, [activeTab, openIssueFromRoute]);

  // PAN-1234: handle direct navigation to /issues/:id on initial load and on
  // browser back/forward. Keep the URL unchanged (no ?issue= rewrite).
  useEffect(() => {
    applyIssueRoute();
  }, [applyIssueRoute]);

  // Sync the URL to the active issue cockpit (PAN-2005). replaceState (like the
  // conversation route) keeps history clean; reload/bookmark restores the tab.
  // issueId=null reverts to the project home when a project is active.
  const onCockpitChange = useCallback((projectKey: string | null, issueId: string | null) => {
    if (projectKey && issueId) {
      const path = `/command-deck/${encodeURIComponent(projectKey)}/${encodeURIComponent(issueId)}`;
      commandDeckPathRef.current = path;
      if (window.location.pathname !== path) window.history.replaceState({ tab: 'command-deck' }, '', path);
    } else if (projectKey) {
      const path = `/command-deck/${encodeURIComponent(projectKey)}`;
      commandDeckPathRef.current = path;
      if (window.location.pathname !== path) window.history.replaceState({ tab: 'command-deck', project: projectKey }, '', path);
    } else {
      commandDeckPathRef.current = '/command-deck';
      if (window.location.pathname.startsWith('/command-deck/')) {
        window.history.replaceState({ tab: 'command-deck' }, '', '/command-deck');
      }
    }
  }, []);

  // PAN-1990: open the Workspace view for a workspace-registry row, from the
  // Sidebar's Workspaces rail or the Cmd-K switcher.
  const onSelectWorkspace = useCallback((workspaceId: string) => {
    setActiveTabState('workspace');
    setWorkspaceRouteId(workspaceId);
    const path = `/workspace/${encodeURIComponent(workspaceId)}`;
    if (window.location.pathname !== path) window.history.pushState({ tab: 'workspace' }, '', path);
  }, []);
  const onNewWorkspace = useCallback((projectKey?: string) => { const path = projectKey ? `/workspaces/new?project=${encodeURIComponent(projectKey)}` : '/workspaces/new'; setActiveTabState('workspace-new'); window.history.pushState({ tab: 'workspace-new' }, '', path); }, []);
  const onWorkspaceViewBack = useCallback(() => {
    setWorkspaceRouteId(null);
    setActiveTab('home');
  }, [setActiveTab]);

  const onWorkspaceCreated = useCallback((workspaceId: string) => {
    void queryClient.invalidateQueries({ queryKey: ['workspace-registry'] });
    void (async () => {
      try {
        await fetchWithTimeout(`/api/workspace-registry/${encodeURIComponent(workspaceId)}/activate`, {
          method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(),
        });
      } catch { /* activation only touches recency; the created row remains valid */ }
    })();
    onSelectWorkspace(workspaceId);
  }, [onSelectWorkspace, queryClient]);
  const handleOpenConversationHit = useCallback(async (hit: ConversationPaletteOpenRequest) => {
    const conversationName = hit.conversationId || hit.sessionId;
    // hit.projectKey is the resolved dashboard project key (name ?? key); the raw
    // hit.projectId is the encoded ~/.claude/projects dir name and is NOT a deck
    // key, so routing on it lands on a phantom project. Fall back to the No-project
    // bucket when the conversation is under no registered project.
    const projectKey = hit.projectKey || NO_PROJECT_KEY;
    try {
      // A subagent hit opens its parent conversation, targeting the subagent
      // transcript; the conversation panel selects it once listed (PAN-3982).
      const subagentId = hit.subagentId ?? undefined;
      // A title-only hit (PAN-4358) has no byte offset to resolve — open the
      // conversation pane without a message target instead of 404ing.
      const locator = conversationHitNeedsLocator(hit)
        ? await fetchConversationMessageLocator(conversationName, hit.byteOffset, subagentId)
        : null;
      const nonce = Date.now();
      if (locator) {
        setPendingConversationTarget({
          conversationName,
          messageId: locator.messageId,
          messageIndex: locator.messageIndex,
          nonce,
          label: hit.label || 'Agent',
          subagentId,
        });
      }
      setActiveTab('command-deck');
      setSelectedProjectKey(projectKey);
      setConversationRoute(conversationName, 'conversation');
      const panes = usePanesStore.getState();
      panes.ensureHome(projectKey);
      const paneId = panes.addPane(projectKey, {
        paneType: 'agent',
        label: hit.label || 'Agent',
        conversationId: conversationName,
        viewMode: 'conversation',
      });
      usePanesStore.getState().updatePane(projectKey, paneId, locator
        ? {
          viewMode: 'conversation',
          targetMessageId: locator.messageId,
          targetMessageIndex: locator.messageIndex,
          targetMessageNonce: nonce,
          targetSubagentId: subagentId,
        }
        // Clear a reused pane's stale target explicitly (PAN-4358 review
        // hardening) rather than leaving a prior target unconsumed.
        : {
          viewMode: 'conversation',
          targetMessageId: undefined,
          targetMessageIndex: undefined,
          targetMessageNonce: undefined,
          targetSubagentId: undefined,
        });
    } catch (err) {
      toast.error(describeConversationHitOpenFailure(hit, err));
    }
  }, [setActiveTab, setConversationRoute]);

  // PAN-5239: a Flywheel needs-you jump opens the conversation's own Command Deck
  // pane at the message; CommandDeck's /conv deep-link effect consumes the target.
  const handleOpenConversationMessage = useCallback((conversationName: string, messageId: string) => {
    setPendingConversationTarget({ conversationName, messageId, nonce: Date.now(), label: 'Flywheel' });
    setActiveTab('command-deck');
    setConversationRoute(conversationName, 'conversation');
  }, [setActiveTab, setConversationRoute]);

  // PAN-1561: open a project's deck from the sidebar rail. Land on the project's
  // HOME pane (the S4 cockpit) rather than whatever tab the deck last had active
  // — the panes store remembers per-workspace, so it would otherwise restore a
  // stale conversation and the click would appear to "do nothing". A conversation
  // deep-link overrides this immediately afterward (openConversationTabIn runs
  // after onSelectProject), so deep-links still land on their conversation.
  const handleSelectProject = useCallback((projectName: string | null, opts?: { updateUrl?: boolean }) => {
    setSelectedProjectKey(projectName);
    setActiveTabState('command-deck');
    // When a conversation is being opened, the conversation route (/conv/<id>) owns
    // the URL — switching the deck's project must NOT clobber it with /command-deck/<project>.
    // Callers opening a conversation pass { updateUrl: false }; plain project-rail
    // selection leaves it default (true).
    if (opts?.updateUrl !== false) {
      const path = projectName ? `/command-deck/${encodeURIComponent(projectName)}` : '/command-deck';
      commandDeckPathRef.current = path;
      if (window.location.pathname !== path) {
        window.history.pushState({ tab: 'command-deck', project: projectName }, '', path);
      }
      // An explicit project pick is newer intent than any lingering conversation
      // route. Clear it, or CommandDeck's conv deep-link effect re-applies the
      // stale conversation on remount (its appliedConvId ref dies with the
      // component) and flips the deck back to that conversation's project while
      // the URL keeps the picked one.
      setConversationRoute(null);
    }
    if (projectName) {
      // ensureHome hydrates/creates the workspace and replaces the store object,
      // so re-read getState() afterward — the pre-ensureHome snapshot can be
      // empty on a project's first access (its panes aren't hydrated yet).
      usePanesStore.getState().ensureHome(projectName);
      const fresh = usePanesStore.getState();
      const home = (fresh.panesByWorkspace[projectName] ?? []).find((p) => p.paneType === 'home');
      if (home) fresh.setActivePane(projectName, home.paneId);
    }
  }, [setConversationRoute]);

  // PAN-5293 F-D2: the one door into the deck. Callers open the pane through
  // panesStore first; this switches the project, shows the deck and writes the URL.
  const openInDeck = useCallback((target: DeckTarget) => {
    for (const action of deckNavigationActions({ activeTab, selectedProjectKey }, target)) {
      if (action.kind === 'select-project') setSelectedProjectKey(action.projectKey);
      else if (action.kind === 'show-deck') setActiveTab('command-deck');
      else if (action.kind === 'conversation-route') setSelectedConvId(action.routeKey);
      else if (action.kind === 'cockpit-route') {
        setCockpitRouteState({ project: action.projectKey, issue: action.issueId });
        onCockpitChange(action.projectKey, action.issueId);
      } else onCockpitChange(action.projectKey, null);
    }
  }, [activeTab, selectedProjectKey, setActiveTab, setSelectedConvId, onCockpitChange]);
  const deckNavigation = useMemo<DeckNavigation>(
    () => ({ openInDeck, selectProject: handleSelectProject }),
    [openInDeck, handleSelectProject],
  );

  // Handle browser back/forward
  useEffect(() => {
    const onPopState = () => {
      normalizeCurrentRoute();
      const routeState = getConversationRouteState();
      setActiveTabState(routeState.tab);
      setSelectedConvIdState(routeState.convId);
      setConversationViewModeState(routeState.viewMode);
      setConversationViewModes(routeState.viewModes);
      const cockpitRoute = getCockpitRouteFromPath();
      setCockpitRouteState(cockpitRoute);
      setWorkspaceRouteId(getWorkspaceRouteFromPath());
      const routeProject = cockpitRoute?.project ?? getCommandDeckProjectRouteFromPath();
      commandDeckPathRef.current = cockpitRoute
        ? `/command-deck/${encodeURIComponent(cockpitRoute.project)}/${encodeURIComponent(cockpitRoute.issue)}`
        : routeProject
          ? `/command-deck/${encodeURIComponent(routeProject)}`
          : '/command-deck';
      if (routeProject) {
        setSelectedProjectKey(routeProject);
      } else if (window.location.pathname === '/command-deck') {
        setSelectedProjectKey(null);
      }
      syncDrawerFromUrl();
      // PAN-1234: /issues/:id must open the drawer even though the URL carries no
      // ?issue= query param. This runs after syncDrawerFromUrl so it wins.
      applyIssueRoute();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [syncDrawerFromUrl, applyIssueRoute]);

  // PAN-4560: App subscribes to no agent, issue or activity slice — those
  // consumers live in AppLiveStoreHost. The running count is a number, and it
  // feeds only UpdateDialog (PAN-5292 E-D2); the top bar counts in its leaves.
  const runningAgentCount = useDashboardStore((s) => countRunningAgents(s.agentsById));

  // App-level shortcuts go through the shortcut registry (PAN-5287).
  const [shortcutsSheetOpen, setShortcutsSheetOpen] = useState(false);
  const openShortcutsSheet = useCallback(() => setShortcutsSheetOpen(true), []);
  useAppShortcuts({ isPaletteOpen, activeTab, openShortcutsSheet, setActiveTab, setIsSearchOpen, setIsPaletteOpen, setPaletteInitialScope });

  // Listen for menu actions from desktop app (open-settings, etc.)
  useEffect(() => {
    const bridge = window.overdeckBridge;
    if (!bridge) return;
    const unsub = bridge.onMenuAction((action: string) => {
      if (action === 'open-settings') {
        setActiveTab('settings');
      } else if (action.startsWith('open-workspace:')) {
        const issueId = action.slice('open-workspace:'.length);
        setActiveTab('kanban');
        if (issueId) openIssue(issueId);
      } else if (action.startsWith('auto-start-nag:')) {
        // Format: auto-start-nag:<count>:<max>
        setIsPaletteOpen(false);
        // Let the nag toast be handled below
        const parts = action.split(':');
        const count = parseInt(parts[1] ?? '0', 10);
        const max = parseInt(parts[2] ?? '5', 10);
        showAutoStartNag(count, max);
      } else if (action === 'open-updater') {
        setIsUpdateDialogOpen(true);
      }
    });
    return unsub;
  }, [openIssue, setActiveTab]);

  // Auto-start nag toast for desktop app (launched 2-5 times without enabling)
  function showAutoStartNag(count: number, max: number): void {
    const messages = [
      "Auto-start means never missing an agent asking for help.",
      "Your agents could be waiting for you right now.",
      "Overdeck works best when it's always watching.",
      "One click enables auto-start. You can disable it anytime.",
    ];
    const msg = messages[(count - 2) % messages.length] ?? messages[0];
    toast(`Reminder ${count} of ${max} — ${msg}`, {
      duration: 8_000,
      action: {
        label: 'Enable',
        onClick: () => {
          void window.overdeckBridge?.updateDesktopSetting('autoStart.enabled', true);
        },
      },
    });
  }

  const handleSelectIssueFromSearch = useCallback((issueId: string) => {
    setActiveTab('kanban');
    openIssue(issueId);
  }, [openIssue, setActiveTab]);

  // Registered projects (deck keys) — shared cache with CommandDeck. Used to map an
  // issue's tracker repo (e.g. "eltmon/overdeck") to the dashboard deck key
  // (e.g. "od-registry") so the cockpit opens in the deck whose conversations/tree
  // actually match (PAN-2005).
  const { data: registeredProjects = [], isSuccess: registeredProjectsLoaded, isError: registeredProjectsErrored } = useQuery<Array<{ key: string; name: string; path: string }>>({
    queryKey: ['registered-projects'],
    queryFn: async () => {
      const r = await fetch('/api/registered-projects');
      if (!r.ok) throw new Error('Failed to fetch registered projects');
      return r.json();
    },
    staleTime: 60_000,
  });
  // PAN-5335 WI-5: validate a storage-restored project selection exactly once,
  // as soon as the registered-projects list is in. Checks the captured
  // storage-derived key, not whatever is currently selected, and only acts on
  // it while it is still the live selection (an operator pick in the meantime
  // wins). A query error gives up on validating rather than leaving the ref
  // pending forever.
  useEffect(() => {
    const pendingKey = pendingStorageProjectKeyRef.current;
    if (pendingKey === null) return;
    if (!registeredProjectsLoaded && !registeredProjectsErrored) return;
    pendingStorageProjectKeyRef.current = null;
    if (registeredProjectsErrored) return;
    if (selectedProjectKey === pendingKey && !isKnownProjectKey(pendingKey, registeredProjects)) {
      clearLastProjectKey();
      setSelectedProjectKey(null);
    }
  }, [registeredProjectsLoaded, registeredProjectsErrored, registeredProjects, selectedProjectKey]);
  const resolveDeckKey = useCallback((issueId: string): string | null => {
    const issue = (useDashboardStore.getState().issuesRaw as Issue[]).find((i) => i.identifier === issueId);
    const repo = issue?.sourceRepo || issue?.project?.name || '';
    const repoName = repo.includes('/') ? repo.split('/').pop()! : repo;
    const rp = registeredProjects.find(
      (p) => p.key === repoName || p.name === repoName || p.key === repo || p.name === repo,
    );
    return rp ? (rp.name ?? rp.key) : (selectedProjectKey ?? null);
  }, [registeredProjects, selectedProjectKey]);

  // PAN-2005: three ways to open an issue from the backlog detail drawer.
  //   browser → the tracker (GitHub) issue page in a new tab
  //   modal   → the right-side issue overlay (IssueDrawer; already URL-synced via ?issue=)
  //   panel   → the full cockpit tab in the project's deck (deep-linked /command-deck/<proj>/<issue>)
  const handleBacklogIssueAction = useCallback((issueId: string, mode: 'browser' | 'modal' | 'panel') => {
    const issue = (useDashboardStore.getState().issuesRaw as Issue[]).find((i) => i.identifier === issueId);
    if (mode === 'browser') {
      // Prefer the tracker's canonical URL; fall back to deriving from the
      // project's owner/repo (project.name is "owner/repo" for GitHub projects).
      const num = issueId.replace(/^[A-Za-z]+-/, '');
      const repo = issue?.project?.name;
      const url = issue?.url
        || (repo && repo.includes('/') ? `https://github.com/${repo}/issues/${num}` : null);
      if (!url) { openIssue(issueId); return; }
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (mode === 'modal') {
      openIssue(issueId);
      return;
    }
    // panel: resolve the issue's dashboard deck key (NOT the tracker repo) so the
    // cockpit opens in the deck whose conversations/tree match; fall back to the
    // overlay if we can't resolve a project key.
    const projectKey = resolveDeckKey(issueId);
    if (!projectKey) {
      openIssue(issueId);
      return;
    }
    setActiveTab('command-deck');
    setCockpitRouteState({ project: projectKey, issue: issueId });
    onCockpitChange(projectKey, issueId);
  }, [openIssue, resolveDeckKey, setActiveTab, onCockpitChange]);

  return (
    <IssueDrawerAvailableContext.Provider value>
    <div className="h-[var(--app-height,100dvh)] flex flex-col overflow-hidden bg-background pt-[env(safe-area-inset-top)]">
      {/* Event-sourced state: connects WsTransport → DashboardStore (PAN-428 B4) */}
      <EventRouter />

      {/* Mounts @keyframes for the pulsing extreme-tier cost warning badge */}
      <CostWarningStyles />

      {/* PAN-5293 §6.3: the top bar spans the full width; below it, the left
          column then the routed page. */}
      <AppChrome
        activeTab={activeTab}
        selectedProjectKey={selectedProjectKey}
        dashboardLifecycle={dashboardLifecycle}
        missingKeyTrackers={missingKeyTrackers}
        trackerBannerDismissed={trackerBannerDismissed}
        showCliproxyBanner={showCliproxyBanner}
        isRestartBackendPending={restartBackendMutation.isPending}
        isRestartCliproxyPending={restartCliproxyMutation.isPending}
        onPaletteOpen={() => { setPaletteInitialScope('all'); setIsPaletteOpen(true); }}
        onOpenSettings={() => setActiveTab('settings')}
        onDismissTrackerBanner={() => setTrackerBannerDismissed(true)}
        onRestartBackend={() => restartBackendMutation.mutate()}
        onRestartCliproxy={() => restartCliproxyMutation.mutate()}
        onProjectCreated={handleProjectCreated}
        onGoHome={() => setActiveTab('home')}
      />

      <div className="min-h-0 flex flex-1 overflow-hidden">
        <DeckNavigationProvider value={deckNavigation}>
        <PaneWindowInbox />
        <LeftColumn
          activeTab={activeTab}
          selectedProject={selectedProjectKey}
          onTabChange={setActiveTab}
          onNewProject={handleNewProject}
          onNewWorkspace={onNewWorkspace}
          onOpenUpdater={() => setIsUpdateDialogOpen(true)}
          onSelectWorkspace={onSelectWorkspace}
          onOpenShortcuts={openShortcutsSheet}
        />
        <main
          data-drawer-open={drawerOpen ? 'true' : undefined}
          className="relative flex-1 flex overflow-hidden data-[drawer-open=true]:before:pointer-events-none data-[drawer-open=true]:before:absolute data-[drawer-open=true]:before:inset-0 data-[drawer-open=true]:before:z-[80] data-[drawer-open=true]:before:bg-primary/[0.04] data-[drawer-open=true]:before:backdrop-blur-[2px]"
        >
          <ConversationLinkOpenerProvider>
          <AppRoutes
            activeTab={activeTab}
            selectedConvId={selectedConvId}
            conversationViewMode={conversationViewMode}
            selectedProjectKey={selectedProjectKey}
            pendingConversationTarget={pendingConversationTarget}
            cockpitRoute={cockpitRoute}
            workspaceRouteId={workspaceRouteId}
            onWorkspaceViewBack={onWorkspaceViewBack} onWorkspaceCreated={onWorkspaceCreated}
            onProjectCreated={handleProjectCreated}
            initialSessionKey={initialSessionKey}
            onNewProject={handleNewProject}
            onSelectProject={handleSelectProject}
            onOpenSettings={() => setActiveTab('settings')}
            onConvIdChange={setSelectedConvId}
            onConversationViewModeChange={setConversationViewMode}
            onPendingConversationTargetConsumed={() => setPendingConversationTarget(null)}
            onProjectPrefixChange={setSearchProjectPrefix}
            onCockpitChange={onCockpitChange}
            onSearchOpen={() => setIsSearchOpen(true)}
            onTabChange={setActiveTab}
            onOpenIssue={openIssue}
            onPlanDialogChange={setPlanDialogIssueId}
            onSelectAgent={setSelectedAgent}
            onBacklogIssueAction={handleBacklogIssueAction}
            keyboardShortcutsDisabled={isSearchOpen || isPaletteOpen}
            onOpenConversationMessage={handleOpenConversationMessage}
          />
          </ConversationLinkOpenerProvider>
        </main>
        <UiCommandsHost />
        <OpenPathHost />
        </DeckNavigationProvider>
      </div>

      <IssueDrawer />
      <XBriefFullscreen />
      <TasksViewerHost />
      <PrdViewerHost />
      {/* Resume-session recovery: the 409 "has a resumable session" becomes a
          real dialog (Resume / Start fresh) instead of a CLI-text alert. */}
      <ResumableSessionDialog />

      <UpdateDialog
        isOpen={isUpdateDialogOpen}
        runningAgentCount={runningAgentCount}
        onClose={() => setIsUpdateDialogOpen(false)}
      />

      <AppLiveStoreHost />

      {/* Search Modal */}
      <SearchModal
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        onSelectIssue={handleSelectIssueFromSearch}
        cycleFilter="current"
        includeCompletedFilter={false}
        projectPrefix={activeTab === 'command-deck' ? searchProjectPrefix : null}
      />

      {/* PAN-6045: the cookie-import wizard, opened from Settings, the palette, the new-tab page and New profile. */}
      <CookieImportWizardHost onNavigate={(tab) => setActiveTab(tab as Tab)} />

      {/* PAN-6050: native browser tabs' guests, mounted once so deck and pane switches keep them alive. */}
      <DesktopWebviewHost />
      <DesktopWebLinks />

      {/* Command Palette — Cmd+K / Ctrl+K */}
      <CommandPalette
        isOpen={isPaletteOpen}
        initialScope={paletteInitialScope}
        onClose={() => setIsPaletteOpen(false)}
        onNavigate={(tab, issueId) => {
          setActiveTab(tab as Tab);
          if (issueId) openIssue(issueId);
        }}
        onOpenConversationHit={handleOpenConversationHit}
        onSelectWorkspace={onSelectWorkspace}
        onNewWorkspace={() => onNewWorkspace()}
      />

      {/* Emergency STOP hotkey (Cmd/Ctrl+Shift+.) — kills all agents, freezes auto-resume */}
      <EmergencyStopOverlay />
      <ShutdownDialog />
      {shortcutsSheetOpen && <ShortcutsSheet onClose={() => setShortcutsSheetOpen(false)} />}

      {/* Toast Notifications */}
      <Toaster />
    </div>
    </IssueDrawerAvailableContext.Provider>
  );
}

/** PAN-6050 D-17: links macOS opens with the desktop app become host tabs. */
function DesktopWebLinks() {
  useDesktopWebLinks()
  return null
}
