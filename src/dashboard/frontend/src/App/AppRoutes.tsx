import { lazy, Suspense } from 'react';
import { BootstrapGate } from '../components/BootstrapGate';
import { AgentsSkeleton } from '../components/skeletons/AgentsSkeleton';
import { GodViewSkeleton } from '../components/skeletons/GodViewSkeleton';
import { HomePage } from '../pages/HomePage';
import type { SimpleConversationState } from './useSimpleConversation';
import { getNewWorkspaceProjectFromSearch } from './routes';
import { isWorkTab, WORK_VIEW_BY_TAB } from '../lib/work/workRoute';
import type { Tab } from '../components/Header';
import type { ViewMode as ConversationViewMode } from '../components/chat/ConversationPanel';
import { BackendConnectionBoundary } from './BackendConnectionBoundary';

const SimpleConversation = lazy(() => import('../components/home/simple/SimpleConversation').then((m) => ({ default: m.SimpleConversation })));
const FleetAgentsView = lazy(() => import('../components/Agents/FleetAgentsView').then((m) => ({ default: m.FleetAgentsView })));
const HealthDashboard = lazy(() => import('../components/HealthDashboard').then((m) => ({ default: m.HealthDashboard })));
const SkillsList = lazy(() => import('../components/SkillsList').then((m) => ({ default: m.SkillsList })));
const ActivityPanel = lazy(() => import('../components/ActivityPanel').then((m) => ({ default: m.ActivityPanel })));
const UsagePage = lazy(() => import('../components/usage/UsagePage').then((m) => ({ default: m.UsagePage })));
const SettingsPage = lazy(() => import('../components/Settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const BotsPage = lazy(() => import('../components/bots/BotsPage').then((m) => ({ default: m.BotsPage })));
const CommandDeck = lazy(() => import('../components/CommandDeck').then((m) => ({ default: m.CommandDeck })));
const WorkView = lazy(() => import('./factory-work').then((m) => ({ default: m.WorkView })));
const ResourcesPanel = lazy(() => import('../components/ResourcesPanel').then((m) => ({ default: m.ResourcesPanel })));
const GodViewPage = lazy(() => import('../components/GodView').then((m) => ({ default: m.GodViewPage })));
const DeaconActivityView = lazy(() => import('../components/DeaconActivityView').then((m) => ({ default: m.DeaconActivityView })));
const ContextPage = lazy(() => import('../components/context/ContextPage').then((m) => ({ default: m.ContextPage })));
const KnowledgePage = lazy(() => import('../components/knowledge/KnowledgePage').then((m) => ({ default: m.KnowledgePage })));
const ConversationsPage = lazy(() => import('../components/conversations/ConversationsPage').then((m) => ({ default: m.ConversationsPage })));
const AutoPresoView = lazy(() => import('../components/autopreso/AutoPresoView').then((m) => ({ default: m.AutoPresoView })));
const OrderBookPage = lazy(() => import('../pages/OrderBookPage').then((m) => ({ default: m.OrderBookPage })));
const FlywheelPage = lazy(() => import('../pages/FlywheelPage').then((m) => ({ default: m.FlywheelPage })));
const BacklogSequencerPage = lazy(() => import('../pages/BacklogSequencerPage').then((m) => ({ default: m.BacklogSequencerPage })));
const NewWorkspacePage = lazy(() => import('../pages/NewWorkspacePage').then((m) => ({ default: m.NewWorkspacePage })));
const NewProjectPage = lazy(() => import('../pages/NewProjectPage').then((m) => ({ default: m.NewProjectPage })));
const ProjectsPage = lazy(() => import('../pages/ProjectsPage').then((m) => ({ default: m.ProjectsPage })));
const BrowseOrganizationPage = lazy(() => import('../pages/BrowseOrganizationPage').then((m) => ({ default: m.BrowseOrganizationPage })));
const TicketWorkspacesPage = lazy(() => import('../components/workspace/TicketWorkspacesPage').then((m) => ({ default: m.TicketWorkspacesPage })));
const EpicPage = lazy(() => import('../components/epics/EpicPage').then((m) => ({ default: m.EpicPage })));
const WorkspaceRoute = lazy(() => import('../components/workspace/WorkspaceRoute').then((m) => ({ default: m.WorkspaceRoute })));

export interface PendingConversationTarget {
  conversationName: string;
  messageId: string;
  messageIndex?: number;
  nonce: number;
  label: string;
  /** Bare subagent id when the target lives in a subagent transcript (PAN-3982). */
  subagentId?: string;
}

type SelectProjectHandler = (projectName: string | null, opts?: { updateUrl?: boolean }) => void;

interface AppRoutesProps {
  activeTab: Tab;
  selectedConvId: string | null;
  conversationViewMode: ConversationViewMode;
  selectedProjectKey: string | null;
  pendingConversationTarget: PendingConversationTarget | null;
  cockpitRoute: { project: string; issue: string } | null;
  /** PAN-1990: the workspace-registry id restored from /workspace/<id>. */
  workspaceRouteId: string | null;
  /** Bumped when a workspace row is picked again: the route remounts on its first view. */
  workspaceVisit?: number;
  /** PAN-7139: the ticket key of /epics/<key>. */
  epicRouteKey: string | null;
  onWorkspaceViewBack: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onNewWorkspace: (projectKey?: string) => void;
  onWorkspaceCreated: (workspaceId: string) => void;
  onProjectCreated: (project: { key: string; name: string; path: string }) => void;
  initialSessionKey: string | null;
  onSelectProject: SelectProjectHandler;
  onOpenSettings: () => void;
  onConvIdChange: (id: string | null) => void;
  onConversationViewModeChange: (viewMode: ConversationViewMode) => void;
  onPendingConversationTargetConsumed: () => void;
  onProjectPrefixChange: (prefix: string | null) => void;
  onCockpitChange: (projectKey: string | null, issueId: string | null) => void;
  onSearchOpen: () => void;
  onTabChange: (tab: Tab) => void;
  onOpenIssue: (issueId: string) => void;
  onSelectAgent: (agentId: string | null) => void;
  /** PAN-1234: suppress j/k/Enter shortcuts in Pipeline/Board while search/command palette is open. */
  keyboardShortcutsDisabled?: boolean;
  /** PAN-8315: a page without the frame is on. It says itself when Overdeck does not answer. */
  simplePage?: boolean;
  /** PAN-8319: the conversation shows in the simple view, or it is not known yet. Null: the full page. */
  simpleConversation?: SimpleConversationState;
}

function RouteLoadingFallback() {
  return (
    <div
      data-testid="route-loading-fallback"
      className="flex h-full w-full items-center justify-center text-sm text-muted-foreground"
    >
      Loading…
    </div>
  );
}

export function AppRoutes({
  activeTab,
  selectedConvId,
  conversationViewMode,
  selectedProjectKey,
  pendingConversationTarget,
  cockpitRoute,
  workspaceRouteId,
  workspaceVisit = 0,
  epicRouteKey,
  onWorkspaceViewBack,
  onSelectWorkspace,
  onNewWorkspace,
  onWorkspaceCreated,
  onProjectCreated,
  initialSessionKey,
  onSelectProject,
  onOpenSettings,
  onConvIdChange,
  onConversationViewModeChange,
  onPendingConversationTargetConsumed,
  onProjectPrefixChange,
  onCockpitChange,
  onSearchOpen,
  onTabChange,
  onOpenIssue,
  onSelectAgent,
  keyboardShortcutsDisabled = false,
  simplePage = false,
  simpleConversation = null,
}: AppRoutesProps) {
  return (
    <BackendConnectionBoundary ownNotice={simplePage}>
      <Suspense fallback={<RouteLoadingFallback />}>
      {activeTab === 'home' && (
        <div className="w-full h-full overflow-hidden">
          <HomePage onOpenSettings={onOpenSettings} />
        </div>
      )}
      {simpleConversation !== null && simpleConversation !== 'pending' && (
        <Suspense fallback={null}><SimpleConversation key={simpleConversation.conversation.name} {...simpleConversation} /></Suspense>
      )}
      {activeTab === 'command-deck' && simpleConversation === null && (
        <div className="w-full h-full">
          <CommandDeck
            convId={selectedConvId}
            conversationViewMode={conversationViewMode}
            onConvIdChange={onConvIdChange}
            onConversationViewModeChange={onConversationViewModeChange}
            pendingConversationTarget={pendingConversationTarget}
            onPendingConversationTargetConsumed={onPendingConversationTargetConsumed}
            selectedProject={selectedProjectKey}
            onSelectProject={onSelectProject}
            onProjectPrefixChange={onProjectPrefixChange}
            cockpitIssue={cockpitRoute}
            onCockpitChange={onCockpitChange}
          />
        </div>
      )}
      {activeTab === 'workspace-new' && (
        <div className="w-full h-full overflow-hidden">
          {/* Keyed on ?project=: adding a project from a chip pushes it, and the
              page's project preset is read once on mount (PAN-4281 WI-6). */}
          <NewWorkspacePage
            key={getNewWorkspaceProjectFromSearch() ?? ''}
            onCancel={() => onTabChange('home')}
            onCreated={onWorkspaceCreated}
          />
        </div>
      )}
      {activeTab === 'project-new' && (
        <div className="w-full h-full overflow-hidden">
          <NewProjectPage
            onCancel={() => onTabChange('home')}
            onCreated={onProjectCreated}
          />
        </div>
      )}
      {activeTab === 'projects' && (
        <div className="w-full h-full overflow-hidden">
          <ProjectsPage onOpenProject={onSelectProject} />
        </div>
      )}
      {activeTab === 'project-browse' && (
        <div className="w-full h-full overflow-hidden">
          <BrowseOrganizationPage />
        </div>
      )}
      {activeTab === 'workspaces' && (
        <div className="w-full h-full overflow-hidden">
          <TicketWorkspacesPage onSelectWorkspace={onSelectWorkspace} onNewWorkspace={() => onNewWorkspace()} />
        </div>
      )}
      {activeTab === 'workspace' && workspaceRouteId && (
        <div className="w-full h-full overflow-hidden">
          <WorkspaceRoute key={`${workspaceRouteId}:${workspaceVisit}`} workspaceId={workspaceRouteId} onBack={onWorkspaceViewBack} />
        </div>
      )}
      {activeTab === 'epic' && (
        <div className="w-full h-full overflow-hidden">
          {epicRouteKey
            ? <EpicPage key={epicRouteKey} epicKey={epicRouteKey} onOpenAllWorkspaces={() => onTabChange('workspaces')} />
            : <TicketWorkspacesPage onSelectWorkspace={onSelectWorkspace} onNewWorkspace={() => onNewWorkspace()} />}
        </div>
      )}
      {/* PAN-6510: Board, List, Merge, Analytics and Feedback are the views of one Work page. */}
      {isWorkTab(activeTab) && (
        <div className="w-full h-full overflow-hidden">
          <WorkView
            view={WORK_VIEW_BY_TAB[activeTab]}
            onTabChange={onTabChange}
            onSearchOpen={onSearchOpen}
            onOpenIssue={onOpenIssue}
            onOpenProject={onSelectProject}
            onOpenSettings={onOpenSettings}
            keyboardShortcutsDisabled={keyboardShortcutsDisabled}
          />
        </div>
      )}
      {activeTab === 'agents' && (
        <BootstrapGate fallback={<AgentsSkeleton />}>
          <Suspense fallback={<AgentsSkeleton />}>
            <div className="h-full w-full overflow-y-auto">
              <FleetAgentsView onNavigateToIssues={() => onTabChange('kanban')} />
            </div>
          </Suspense>
        </BootstrapGate>
      )}
      {activeTab === 'resources' && (
        <div className="w-full h-full overflow-hidden">
          <ResourcesPanel
            onNavigateToAgents={(agentId) => {
              onSelectAgent(agentId);
              onTabChange('agents');
            }}
          />
        </div>
      )}
      {activeTab === 'knowledge' && (
        <div className="w-full h-full overflow-hidden">
          <KnowledgePage projectKey={selectedProjectKey} />
        </div>
      )}
      {activeTab === 'skills' && (
        <div className="p-6 w-full overflow-auto">
          <SkillsList />
        </div>
      )}
      {activeTab === 'context' && (
        <div className="w-full h-full overflow-hidden">
          <ContextPage />
        </div>
      )}
      {activeTab === 'health' && (
        <div className="p-6 w-full overflow-auto">
          <HealthDashboard onOpenSettings={onOpenSettings} />
        </div>
      )}
      {activeTab === 'activity' && (
        <div className="w-full h-full">
          <ActivityPanel onClose={() => onTabChange('kanban')} selectedProjectKey={selectedProjectKey} />
        </div>
      )}
      {activeTab === 'usage' && (
        <div className="w-full overflow-auto">
          <UsagePage />
        </div>
      )}
      {activeTab === 'autopreso' && (
        <div className="w-full h-full overflow-hidden">
          <AutoPresoView />
        </div>
      )}
      {activeTab === 'flywheel' && (
        <div className="w-full h-full overflow-hidden">
          <FlywheelPage onOpenSettings={onOpenSettings} onNavigateIssue={onOpenIssue} onOpenProject={onSelectProject} />
        </div>
      )}
      {activeTab === 'orders' && (
        <div className="w-full h-full overflow-hidden">
          <OrderBookPage />
        </div>
      )}
      {activeTab === 'backlog' && (
        <div className="w-full h-full overflow-hidden">
          <BacklogSequencerPage />
        </div>
      )}
      {activeTab === 'settings' && (
        <div className="p-6 w-full overflow-auto">
          <SettingsPage />
        </div>
      )}
      {activeTab === 'bots' && (
        <div className="h-full w-full overflow-hidden">
          <BotsPage />
        </div>
      )}
      {activeTab === 'sessions' && (
        <div className="w-full h-full overflow-hidden">
          <ConversationsPage initialSessionKey={initialSessionKey} />
        </div>
      )}
      {activeTab === 'god-view' && (
        <BootstrapGate fallback={
          <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <GodViewSkeleton />
          </div>
        }>
          <Suspense fallback={
            <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <GodViewSkeleton />
            </div>
          }>
            <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <GodViewPage />
            </div>
          </Suspense>
        </BootstrapGate>
      )}
      {activeTab === 'deacon' && (
        <div className="w-full h-full overflow-hidden">
          <DeaconActivityView />
        </div>
      )}
      </Suspense>
    </BackendConnectionBoundary>
  );
}
