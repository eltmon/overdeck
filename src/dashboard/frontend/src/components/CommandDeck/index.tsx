import { useCallback, useRef, useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stage } from '../Stage';
import { ProjectHome } from '../Stage/ProjectHome';
import { IssueOverview } from '../Stage/IssueOverview';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY, NO_PROJECT_LABEL } from './projectsData';
import { showConversationInAllDeck } from '../Stage/openConversationInDeck';
import type { Conversation } from './ConversationList';
import { openConversationTab } from './openConversationTab';
import { type ViewMode } from '../chat/ConversationPanel';
import type { Issue } from '../../types';
import { useDashboardStore } from '../../lib/store';
import { usePanesStore } from '../../lib/panesStore';
import { useAgentSetInvalidation } from '../../lib/useAgentSetInvalidation';
import { agentIdsByIssueKey, issueCreatedAtById, issueTitlesByKey } from './agentIdsByIssueKey';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import styles from './styles/command-deck.module.css';
import { fetchRegisteredProjects, ProjectRegistryErrorState, UnknownProjectState } from './UnknownProjectState';
import { DeckEmptyState } from './DeckEmptyState';
import { useDefaultDeckSelection } from './useDefaultDeckSelection';
import { usePriorityConversation } from './usePriorityConversation';
import { LoadingBoundary } from '../primitives/LoadingBoundary';
import { useDeckProjects } from '../frame/deck/useDeckProjects';
import { useIssueCosts } from '../frame/deck/useIssueCosts';
import { useProjectScope } from '../frame/deck/useProjectScope';
import { fetchConversations } from '../../lib/conversationListFetch';
import { useOpenClaim } from '../../lib/openProjects';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { openIssueTabIn, useIssueSessionActions } from '../frame/deck/useIssueSessionActions';
import { useCreateConversation } from '../frame/deck/useCreateConversation';
import { readDeckHistoryEntry, withDeckHistoryMode, writeDeckDestination } from '../../lib/deckHistory';
import { followIssueLink, revealLeftList } from '../../lib/leftLists';
import { getCockpitRouteFromPath, getConversationRouteState } from '../../App/routes';
import { useReconnectQueryRefresh } from './useReconnectQueryRefresh';

interface CommandDeckProps {
  /** Deep-link conversation ID — selects this conversation on mount */
  convId?: string | null;
  conversationViewMode?: ViewMode;
  pendingConversationTarget?: {
    conversationName: string;
    messageId: string;
    messageIndex?: number;
    nonce: number;
    label: string;
    subagentId?: string;
  } | null;
  onPendingConversationTargetConsumed?: () => void;
  /** Called when the selected conversation changes so App can sync the URL */
  onConvIdChange?: (id: string | null) => void;
  onConversationViewModeChange?: (mode: ViewMode) => void;
  /** PAN-1561: the project whose deck is shown, driven by the App sidebar. */
  selectedProject?: string | null;
  /** PAN-1561: switch the active project (e.g. when a conversation resolves to
   * a different project than the one currently shown). */
  onSelectProject?: (projectName: string | null, opts?: { updateUrl?: boolean }) => void;
  /** PAN-1593: report the selected project's issue prefix (e.g. "PAN") so the
   * app-bar search can scope to it. Null when no single prefix is resolvable. */
  onProjectPrefixChange?: (prefix: string | null) => void;
  /** PAN-2005: cockpit deep-link — open this issue's cockpit tab on mount/popstate. */
  cockpitIssue?: { project: string; issue: string } | null;
  /** PAN-2005: called when the selected issue changes so App can sync the URL
   * to /command-deck/<project>/<issue>. */
  onCockpitChange?: (projectKey: string | null, issueId: string | null) => void;
}

function ProjectPendingState({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="status" className="flex items-center justify-center p-8">
      <LoadingBoundary label="The project" timeoutMs={8000} onRetry={onRetry}><span>Loading project…</span></LoadingBoundary>
    </div>
  )
}

// PAN-5293 F-D1: the left column and the deck share selection through this store.
const setSelectedFeature = (id: string | null) => useCommandDeckSelection.getState().setSelectedFeature(id);
const setSelectedConversation = (name: string | null) => useCommandDeckSelection.getState().setSelectedConversation(name);

export function CommandDeck({
  convId,
  pendingConversationTarget = null,
  onPendingConversationTargetConsumed,
  selectedProject = null,
  onSelectProject,
  onProjectPrefixChange,
  cockpitIssue = null,
  conversationViewMode,
}: CommandDeckProps) {
  useOpenClaim(selectedProject ? { deck: selectedProject } : null);
  const selectedFeature = useCommandDeckSelection((s) => s.selectedFeature);
  const selectedConversation = useCommandDeckSelection((s) => s.selectedConversation);
  const queryClient = useQueryClient();
  // PAN-2893: agent spawn/stop events refetch the projects pane immediately.
  useAgentSetInvalidation(queryClient);

  // PAN-5293 F-D4: the left column's DeckDataHost owns the session-tree subscription.
  const { projectsWithSessions } = useDeckProjects();
  const { issueCosts, issueCostDetails } = useIssueCosts();

  // isLoadingError, not isError: each project list read refetches this query, and a failed refetch keeps the
  // list. The Stage must stay then, with its tabs and unsaved text (PAN-7369).
  const { data: registeredProjects = [], isFetched: registeredProjectsFetched, isLoadingError: registeredProjectsError, refetch: refetchRegisteredProjects } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
  });
  useDefaultDeckSelection({ selectedProject, registeredProjects, onSelectProject: (key) => withDeckHistoryMode('replace', () => onSelectProject?.(key)), convId, loaded: registeredProjectsFetched && !registeredProjectsError });

  useEffect(() => {
    // A pending conversation deep-link (convId) must win over auto-select:
    // onSelectProject's default path clears the conversation route, which would
    // drop the deep-link before the effect below applies it.
    if (selectedProject || !onSelectProject || convId) return;
    const projectsWithFeatures = projectsWithSessions.filter((project) => project.features.length > 0);
    if (projectsWithFeatures.length === 1) {
      withDeckHistoryMode('replace', () => onSelectProject(projectsWithFeatures[0]!.name));
    }
  }, [convId, onSelectProject, projectsWithSessions, selectedProject]);

  // PAN-4560: flat lookup maps instead of the whole agent and issue slices, so
  // the deck re-renders only when an entry it reads changes. Handlers read the
  // store at call time.
  const agentIdByIssue = useDashboardStore(useShallow((s) => agentIdsByIssueKey(s.agentsById)));
  const issueTitles = useDashboardStore(useShallow((s) => issueTitlesByKey(s.issuesRaw as Issue[])));
  const createdAtByIssue = useDashboardStore(useShallow((s) => issueCreatedAtById(s.issuesRaw as Issue[])));


  const { data: conversationList = [] } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    ...usePageStatusPolling('conversations', 10_000),
  });

  const showsUnregisteredSession = usePanesStore((s) => Object.values(s.panesByWorkspace)
    .some((panes) => panes.some((pane) => pane.conversationId === convId && pane.unregisteredSession)));
  const { conversations, error: conversationRouteError } = usePriorityConversation(convId, conversationList, showsUnregisteredSession);

  const { handleSelectFeature } = useIssueSessionActions(selectedProject);
  const {
    projectConvs, projectIssueIds, selectedProjectData, visibleFeatures,
    selectedRegisteredProject, resolveConversationProjectName, membership, sessionTreesLoaded,
  } = useProjectScope(selectedProject, conversations);
  const isProjectValidationPending = membership.pending;
  const showUnknownProject = membership.unknown;

  // Track the last deep-link ID we applied so we only navigate for *new* deep-links
  // (e.g. popstate), not on every conversations refetch.
  const appliedConvId = useRef<string | null>(null);
  // PAN-2005: same idea for the issue cockpit deep-link (/command-deck/<proj>/<issue>).
  const appliedCockpit = useRef<string | null>(null);

  const openConversationTabIn = useCallback((projectKey: string, name: string, label: string, target?: {
    messageId: string;
    messageIndex?: number;
    nonce: number;
    subagentId?: string;
  }, viewMode?: ViewMode) => openConversationTab(projectKey, name, label, target, viewMode), []);

  // On mount or when convId changes (popstate), apply the deep-link: switch to
  // the conversation's project and open it as an agent tab in that deck.
  useEffect(() => {
    if (!convId) { appliedConvId.current = null; return; }
    if (!registeredProjectsFetched || registeredProjectsError) return;
    if (getConversationRouteState().convId !== convId) return;
    const saved = readDeckHistoryEntry();
    if (saved && !pendingConversationTarget) return;
    // The view mode is part of the deep link: switching ?view=terminal on an
    // already-open conversation must re-apply, not be skipped as "unchanged".
    const deepLinkKey = `${convId}::${conversationViewMode ?? 'conversation'}`;
    if (deepLinkKey === appliedConvId.current) return;
    const conv = conversations.find((c) => String(c.id) === convId || c.name === convId);
    if (!conv) return;
    withDeckHistoryMode('restore', () => {
    setSelectedConversation(conv.name);
    setSelectedFeature(null);
    const projectName = resolveConversationProjectName(conv) ?? NO_PROJECT_KEY;
    const target = pendingConversationTarget?.conversationName === conv.name
      ? {
          messageId: pendingConversationTarget.messageId,
          messageIndex: pendingConversationTarget.messageIndex,
          nonce: pendingConversationTarget.nonce,
          subagentId: pendingConversationTarget.subagentId,
        }
      : undefined;
    const label = pendingConversationTarget?.label ?? conv.title ?? 'Agent';
    const viewMode = conversationViewMode === 'terminal' ? 'terminal' : undefined;
    if (selectedProject === ALL_PROJECTS_KEY) {
      // PAN-5343 H-D12: the All projects deck keeps the conversation in its own
      // deck instead of switching to the conversation's project.
      showConversationInAllDeck(conv.name, label, target, viewMode);
      revealLeftList(ALL_PROJECTS_KEY, 'conversations');
    } else {
      // Opening a conversation: the /conv/<id> route owns the URL, so switch the
      // deck's project without writing /command-deck/<project> over it.
      onSelectProject?.(projectName, { updateUrl: false });
      openConversationTabIn(projectName, conv.name, label, target, viewMode);
      // PAN-7480 D-6: only here is the project of a /conv/<id> link known.
      revealLeftList(projectName, 'conversations');
    }
    if (target) onPendingConversationTargetConsumed?.();
    appliedConvId.current = deepLinkKey;
    });
  }, [convId, conversations, registeredProjectsFetched, registeredProjectsError, resolveConversationProjectName, onSelectProject, openConversationTabIn, pendingConversationTarget, onPendingConversationTargetConsumed, conversationViewMode, selectedProject]);

  // Auto-select first conversation on initial load if no deep-link and no feature selected.
  // An `?issue=` deep-link (issue cockpit/drawer, e.g. ?issue=PAN-1908&tab=conversation)
  // is ALSO a deep-link: without this guard, auto-select grabbed conversations[0] and
  // navigated to /conv/<id>, bouncing the operator off the issue's work-agent view onto an
  // unrelated conversation on every page load/reload.
  const hasAutoSelected = useRef(false);
  useEffect(() => {
    if (hasAutoSelected.current) return;
    const hasIssueDeepLink = new URLSearchParams(window.location.search).has('issue');
    if (conversations.length === 0 || convId || hasIssueDeepLink || selectedConversation !== null || selectedFeature !== null || selectedProject !== null) return;
    setSelectedConversation(conversations[0].name);
    hasAutoSelected.current = true;
  }, [conversations, convId, selectedConversation, selectedFeature, selectedProject]);

  // PAN-2005: apply the cockpit deep-link (/command-deck/<proj>/<issue>) on mount
  // and popstate — select the project and open (or focus) the issue's cockpit tab.
  useEffect(() => {
    if (!cockpitIssue) { appliedCockpit.current = null; return; }
    if (readDeckHistoryEntry()) return;
    const currentCockpit = getCockpitRouteFromPath();
    if (currentCockpit?.project !== cockpitIssue.project || currentCockpit.issue !== cockpitIssue.issue) return;
    // Wait until deck keys are loaded so the project segment normalizes correctly
    // on the FIRST apply (else we'd lock onto the raw repo key and never re-resolve).
    if (registeredProjects.length === 0) return;
    const key = `${cockpitIssue.project}/${cockpitIssue.issue}`;
    if (key === appliedCockpit.current) return;
    appliedCockpit.current = key;
    // Normalize the URL's project segment to a real dashboard deck key — a stale
    // or hand-built link may carry the tracker repo ("eltmon/overdeck")
    // instead of the deck key ("od-registry"). Replace the alias after resolution.
    const seg = cockpitIssue.project;
    const tail = seg.includes('/') ? seg.split('/').pop()! : seg;
    const rp = registeredProjects.find(
      (p) => p.key === seg || p.name === seg || p.key === tail || p.name === tail,
    );
    const deckKey = rp ? (rp.name ?? rp.key) : seg;
    withDeckHistoryMode('restore', () => {
    setSelectedFeature(cockpitIssue.issue);
    setSelectedConversation(null);
    onSelectProject?.(deckKey, { updateUrl: false });
    openIssueTabIn(deckKey, cockpitIssue.issue, cockpitIssue.issue);
    });
    if (deckKey !== seg) {
      writeDeckDestination(`/command-deck/${encodeURIComponent(deckKey)}/${encodeURIComponent(cockpitIssue.issue)}`, undefined, 'replace');
    }
    followIssueLink(deckKey, cockpitIssue.issue); // for an alias, only here is the deck known
  }, [cockpitIssue, onSelectProject, registeredProjects]);

  // PAN-5293 F-D1: clear the store on unmount or the next mount's URL sync sees a leftover;
  // resetting the deep-link guards lets StrictMode's second effect pass re-apply the link.
  useEffect(() => () => {
    const selection = useCommandDeckSelection.getState();
    selection.setSelectedConversation(null);
    selection.setSelectedFeature(null);
    appliedConvId.current = null;
    appliedCockpit.current = null;
    hasAutoSelected.current = false;
  }, []);

  // Reverse sync from the Stage: clicking an issue pane tab bypasses
  // handleSelectFeature, so mirror the selection here to keep the cockpit URL
  // (/command-deck/<project>/<issue>) following the visible view.
  const handleActiveIssuePane = useCallback((issueId: string) => {
    setSelectedFeature(issueId);
    setSelectedConversation(null);
  }, []);

  // Resolve a session id → its live SessionNode for Stage's session-backed agent panes.
  const resolveSession = useCallback((sessionId: string) =>
    projectsWithSessions
      .flatMap((p) => p.features)
      .flatMap((f) => f.sessions ?? [])
      .find((s) => s.sessionId === sessionId),
  [projectsWithSessions]);


  // Create a conversation (optionally scoped to a project) and open it as an
  // agent tab in the deck. The deck's own refs follow the new conversation so
  // its deep-link and URL-sync effects do not re-apply it.
  const onConversationCreated = useCallback((conv: Conversation) => {
    appliedConvId.current = `${String(conv.id)}::${conversationViewMode ?? 'conversation'}`;
  }, [conversationViewMode]);
  const { create: createInDeck, createForAgent: createDeckConversation } = useCreateConversation(selectedProject, onConversationCreated);

  // Re-fetch all query caches when the WebSocket transport reconnects after
  // a dashboard restart. Without this, the Command Deck operates on stale
  // data — conversations vanish, session trees freeze, costs go stale.
  useReconnectQueryRefresh(queryClient);

  // ── Project-scoped deck data (PAN-1561) ── from useProjectScope above.
  const isNoProject = selectedProject === NO_PROJECT_KEY;

  // PAN-1593: the selected project's single issue prefix (e.g. "PAN"), derived
  // from its issue ids — the same signal ProjectOverview uses. Reported up so the
  // app-bar search can scope to this project. Null when ambiguous/empty.
  const selectedProjectPrefix = useMemo(() => {
    const prefixes = new Set(
      projectIssueIds.map((id) => id.split('-')[0]?.toUpperCase()).filter(Boolean),
    );
    return prefixes.size === 1 ? [...prefixes][0]! : null;
  }, [projectIssueIds]);
  useEffect(() => {
    onProjectPrefixChange?.(selectedProjectPrefix);
  }, [selectedProjectPrefix, onProjectPrefixChange]);

  // Resolve the per-issue data an issue tab's IssueOverview needs.
  const resolveIssue = useCallback(
    (issueId: string) => {
      const key = issueId.toLowerCase();
      const title = issueTitles[key] || issueTitles[issueId] || issueId;
      const createdAt = createdAtByIssue[issueId];
      const branch = selectedProjectData?.features.find(f => f.issueId === issueId)?.branch;
      const agentId = agentIdByIssue[key];
      return { title, createdAt, branch, agentId };
    },
    [issueTitles, createdAtByIssue, selectedProjectData, agentIdByIssue],
  );

  // PAN-8432: the page's one main heading names the project, because a deck can show several panes.
  const deckName = !selectedProject ? 'Projects'
    : isNoProject ? NO_PROJECT_LABEL
    : selectedProject === ALL_PROJECTS_KEY ? 'All projects'
    : `Project ${selectedRegisteredProject?.name ?? selectedProject}`;

  return (
    <div className={styles.commandDeck}>
      <h1 className="sr-only">{deckName}</h1>
      <div className={styles.layout}>
        {/* Content Area — the project-scoped deck (PAN-1561) */}
        <div className={styles.content}>
          {conversationRouteError && <p role="alert">{conversationRouteError.message}</p>}
          {isProjectValidationPending ? <ProjectPendingState onRetry={() => void refetchRegisteredProjects()} />
          : registeredProjectsError ? <ProjectRegistryErrorState onRetry={() => void refetchRegisteredProjects()} />
          : showUnknownProject ? (
            <UnknownProjectState project={selectedProject!} registeredProjects={registeredProjects} onSelectProject={onSelectProject} />
          ) : selectedProject ? (
            <Stage
              key={selectedProject}
              deckKey={selectedProject}
              conversations={conversations}
              resolveSession={resolveSession}
              onCreateConversation={createDeckConversation}
              onActiveConversationChange={setSelectedConversation}
              onActiveIssueChange={handleActiveIssuePane}
              terminalCwd={selectedRegisteredProject?.path}
              renderHome={(api) => (
                <ProjectHome
                  projectName={isNoProject ? NO_PROJECT_LABEL : selectedProject}
                  projectKey={selectedRegisteredProject?.key}
                  conversations={projectConvs}
                  features={visibleFeatures}
                  issueCosts={issueCosts}
                  issueCostDetails={issueCostDetails}
                  onSelectFeature={(feature) => handleSelectFeature(feature.issueId)}
                  onNewConversation={(projectKey, message, extras) => createInDeck(projectKey, undefined, message, undefined, extras)}
                  agentDataPending={!sessionTreesLoaded}
                  scan={selectedProjectData?.scan}
                  keptAt={selectedProjectData?.keptAt}
                  nextTryAt={selectedProjectData?.nextTryAt}
                  api={api}
                />
              )}
              renderIssue={(issueId, api) => {
                const info = resolveIssue(issueId);
                return (
                  <IssueOverview
                    issueId={issueId}
                    title={info.title}
                    branch={info.branch}
                    projectName={selectedProject ?? undefined}
                    createdAt={info.createdAt}
                    agentId={info.agentId}
                    conversations={conversations}
                    onCreateConversation={createDeckConversation}
                    api={api}
                  />
                );
              }}
            />
          ) : (
            <DeckEmptyState onStartWithoutProject={() => onSelectProject?.(NO_PROJECT_KEY)} />
          )}
        </div>
      </div>
    </div>
  );
}
