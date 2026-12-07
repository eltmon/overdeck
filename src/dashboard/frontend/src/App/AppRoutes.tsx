import { KanbanBoard } from '../components/KanbanBoard';
import { FleetAgentsView } from '../components/Agents/FleetAgentsView';
import { HealthDashboard } from '../components/HealthDashboard';
import { SkillsList } from '../components/SkillsList';
import { ActivityPanel } from '../components/ActivityPanel';
import { MetricsSummaryRow } from '../components/MetricsSummaryRow';
import { MetricsPage } from '../components/MetricsPage';
import { UsagePage } from '../components/usage/UsagePage';
import { SettingsPage } from '../components/Settings/SettingsPage';
import { BotsPage } from '../components/bots/BotsPage';
import { CommandDeck } from '../components/CommandDeck';
import { PipelineView } from '../components/Pipeline/PipelineView';
import { LoopPage } from '../components/loop/LoopPage';
import { AwaitingMergePage } from '../components/AwaitingMergePage';
import { ResourcesPanel } from '../components/ResourcesPanel';
import { GodViewPage } from '../components/GodView';
import { DeaconActivityView } from '../components/DeaconActivityView';
import { ContextPage } from '../components/context/ContextPage';
import { KnowledgePage } from '../components/knowledge/KnowledgePage';
import { ConversationsPage } from '../components/conversations/ConversationsPage';
import { AutoPresoView } from '../components/autopreso/AutoPresoView';
import { BootstrapGate } from '../components/BootstrapGate';
import { HomeSwitch } from '../components/simple/HomeSwitch';
import { KanbanSkeleton } from '../components/skeletons/KanbanSkeleton';
import { AgentsSkeleton } from '../components/skeletons/AgentsSkeleton';
import { PipelineSkeleton } from '../components/skeletons/PipelineSkeleton';
import { GodViewSkeleton } from '../components/skeletons/GodViewSkeleton';
import { OrderBookPage } from '../pages/OrderBookPage';
import { FlywheelPage } from '../pages/FlywheelPage';
import { BacklogSequencerPage } from '../pages/BacklogSequencerPage';
import { HomePage } from '../pages/HomePage';
import { NewWorkspacePage } from '../pages/NewWorkspacePage';
import { getNewWorkspaceProjectFromSearch } from './routes';
import { NewProjectPage } from '../pages/NewProjectPage';
import { WorkspaceView } from '../components/workspace/WorkspaceView';
import type { Tab } from '../components/Header';
import type { ViewMode as ConversationViewMode } from '../components/chat/ConversationPanel';
import { BackendConnectionBoundary } from './BackendConnectionBoundary';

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
  onWorkspaceViewBack: () => void;
  onWorkspaceCreated: (workspaceId: string) => void;
  onProjectCreated: (project: { key: string; name: string; path: string }) => void;
  initialSessionKey: string | null;
  onNewProject: () => void;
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
  onPlanDialogChange: (issueId: string | null) => void;
  onSelectAgent: (agentId: string | null) => void;
  onBacklogIssueAction: (issueId: string, mode: 'browser' | 'modal' | 'panel') => void;
  /** PAN-1234: suppress j/k/Enter shortcuts in Pipeline/Board while search/command palette is open. */
  keyboardShortcutsDisabled?: boolean;
  /** PAN-5239: opens a conversation's own Command Deck pane at a given message. */
  onOpenConversationMessage: (conversationName: string, messageId: string) => void;
}

export function AppRoutes({
  activeTab,
  selectedConvId,
  conversationViewMode,
  selectedProjectKey,
  pendingConversationTarget,
  cockpitRoute,
  workspaceRouteId,
  onWorkspaceViewBack,
  onWorkspaceCreated,
  onProjectCreated,
  initialSessionKey,
  onNewProject,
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
  onPlanDialogChange,
  onSelectAgent,
  onBacklogIssueAction,
  keyboardShortcutsDisabled = false,
  onOpenConversationMessage,
}: AppRoutesProps) {
  return (
    <BackendConnectionBoundary>
      {activeTab === 'home' && (
        <div className="w-full h-full overflow-hidden">
          <HomeSwitch
            advanced={<HomePage onNewProject={onNewProject} onSelectProject={onSelectProject} onOpenSettings={onOpenSettings} />}
          />
        </div>
      )}
      {activeTab === 'command-deck' && (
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
      {activeTab === 'workspace' && workspaceRouteId && (
        <div className="w-full h-full overflow-hidden">
          <WorkspaceView workspaceId={workspaceRouteId} onBack={onWorkspaceViewBack} />
        </div>
      )}
      {activeTab === 'loop' && (
        <BootstrapGate fallback={<PipelineSkeleton />}>
          <div className="w-full h-full overflow-hidden">
            <LoopPage keyboardShortcutsDisabled={keyboardShortcutsDisabled} />
          </div>
        </BootstrapGate>
      )}
      {activeTab === 'pipeline' && (
        <BootstrapGate fallback={<PipelineSkeleton />}>
          <div className="w-full h-full overflow-hidden">
            <PipelineView onSearchOpen={onSearchOpen} onTabChange={(tab) => onTabChange(tab as Tab)} keyboardShortcutsDisabled={keyboardShortcutsDisabled} />
          </div>
        </BootstrapGate>
      )}
      {activeTab === 'awaiting-merge' && (
        <div className="w-full h-full overflow-auto">
          <AwaitingMergePage onOpenProject={onSelectProject} />
        </div>
      )}
      {activeTab === 'kanban' && (
        <BootstrapGate fallback={
          <div className="flex-1 overflow-auto p-6 w-full">
            <KanbanSkeleton />
          </div>
        }>
          <>
            <div className="flex-1 overflow-auto p-6 w-full">
              <MetricsSummaryRow />
              <KanbanBoard
                selectedIssue={null}
                onSelectIssue={(issueId) => {
                  if (issueId) onOpenIssue(issueId);
                }}
                onPlanDialogChange={onPlanDialogChange}
                keyboardShortcutsDisabled={keyboardShortcutsDisabled}
              />
            </div>
          </>
        </BootstrapGate>
      )}
      {activeTab === 'agents' && (
        <BootstrapGate fallback={<AgentsSkeleton />}>
          <div className="h-full w-full overflow-y-auto">
            <FleetAgentsView onNavigateToIssues={() => onTabChange('kanban')} />
          </div>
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
      {activeTab === 'metrics' && (
        <div className="w-full overflow-auto">
          <MetricsPage />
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
          <FlywheelPage onOpenSettings={onOpenSettings} onNavigateIssue={onOpenIssue} onOpenConversationMessage={onOpenConversationMessage} onOpenProject={onSelectProject} />
        </div>
      )}
      {activeTab === 'orders' && (
        <div className="w-full h-full overflow-hidden">
          <OrderBookPage />
        </div>
      )}
      {activeTab === 'backlog' && (
        <div className="w-full h-full overflow-hidden">
          <BacklogSequencerPage onIssueAction={onBacklogIssueAction} />
        </div>
      )}
      {activeTab === 'settings' && (
        <div className="p-6 w-full overflow-auto">
          <SettingsPage />
        </div>
      )}
      {activeTab === 'bots' && (
        <div className="w-full overflow-auto">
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
          <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <GodViewPage />
          </div>
        </BootstrapGate>
      )}
      {activeTab === 'deacon' && (
        <div className="w-full h-full overflow-hidden">
          <DeaconActivityView />
        </div>
      )}
    </BackendConnectionBoundary>
  );
}
