/**
 * PAN-1990 dashboard-workspace-view: /workspace/:id — terminal, workspace-
 * filtered conversations, and the memory surface for a single workspace.
 *
 * Terminal discovery: `agents.workspace_id` does not exist yet (see
 * src/lib/overdeck/infra.ts's PAN-1990 sentinel comment) — deferred
 * intentionally until agent-to-workspace linkage is built. Issue-kind
 * workspaces resolve their terminal via the existing agent.issueId match
 * (same join Sidebar.tsx already uses for the pipeline-phase badge);
 * main/scratch workspaces have no single canonical agent terminal — their
 * sessions live on individual conversations, reachable through the
 * conversations panel below.
 *
 * Conversation filtering: conversations are scoped to this workspace by
 * `conversation.workspaceId` (FR-15/AC-11) when set. A conversation that
 * predates the PAN-1990 linkage (workspaceId null) falls back to the
 * cwd-prefix match CommandDeck/index.tsx already uses for project scoping —
 * this is the only case cwd containment should decide membership, since a
 * main workspace's path is a prefix of every issue workspace path beneath it
 * (ConversationList's `includeIds` prop already supports this — no changes
 * needed to ConversationList or ConversationPanel).
 */
import { useCallback, useContext, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Group, Panel, Separator, useDefaultLayout, type LayoutStorage } from 'react-resizable-panels';
import { ConversationList, fetchConversations, type Conversation } from '../CommandDeck/ConversationList';
import { ConversationPanel } from '../chat/ConversationPanel';
import { XTerminal } from '../XTerminal';
import { WorkspaceActionBand, rememberRunSession, useRunSession } from './WorkspaceActionBand';
import { XBriefViewer } from '../xbrief/XBriefViewer';
import type { XBriefDocument } from '../xbrief/types';
import { VerificationGates } from '../issue-view/VerificationGates';
import { useDashboardStore, selectAgents } from '../../lib/store';
import { useConfirm } from '../DialogProvider';
import { FolderPicker } from '../CommandDeck/FolderPicker';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import type { Agent } from '../../types';
import type { RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { DeckNavigationContext } from '../frame/deck/deckNavigation';
import { usePanesStore } from '../../lib/panesStore';
import { openTimelapsePane } from '../timelapse/openTimelapsePane';

export interface WorkspaceRegistryDetail {
  id: string;
  projectId: string;
  kind: 'main' | 'issue' | 'scratch';
  name: string;
  path: string;
  issueId: string | null;
  /** The worktree's branch and the branch it targets; read by the ticket page's home row (PAN-6979). */
  branchName?: string | null;
  parentBranch?: string | null;
  /** Epoch ms; the ticket page's "updated" summary (PAN-6979). */
  lastAccessedAt?: number;
  layoutConfig: string | null;
  title: string | null;
  isFavorite: boolean;
  /** PAN-3331 quick-action band inputs. */
  isGitRepository?: boolean;
  runCommand?: string | null;
  runCommandDefault?: string | null;
  runCommandOptions?: Array<{ name: string; command: string }>;
  openInEditorConfigured?: boolean;
}

interface WorkspaceMemoryStatus {
  headline: string;
  summary: string;
  phase: string;
  /** Synthesis confidence, surfaced beside the phase in the Memory header (PAN-3286 FR-12). */
  confidence?: number;
  nextSteps: string[];
}

interface WorkspaceMemoryObservation {
  id: string;
  timestamp: string;
  summary: string;
  actionStatus: string | null;
}

interface WorkspaceMemoryResponse {
  headline: string | null;
  status: WorkspaceMemoryStatus | null;
  observations: WorkspaceMemoryObservation[];
}

export interface WorkspaceViewProps {
  workspaceId: string;
  onBack?: () => void;
}

/** The explorer root a workspace's files open in (PAN-6669 D12). */
function timelapseRootIdFor(workspace: Pick<WorkspaceRegistryDetail, 'id' | 'kind' | 'issueId' | 'projectId'>): string {
  if (workspace.kind === 'issue' && workspace.issueId) return `issue:${workspace.issueId}`;
  if (workspace.kind === 'main') return `project:${workspace.projectId}`;
  return `workspace:${workspace.id}`;
}

function isUnderWorkspacePath(cwd: string, workspacePath: string): boolean {
  return cwd === workspacePath || cwd.startsWith(workspacePath.endsWith('/') ? workspacePath : `${workspacePath}/`);
}

/** `GET /api/workspace-registry/:id`; null when the row is gone. Shared with `WorkspaceRoute` (same query key). */
export async function fetchWorkspaceDetail(workspaceId: string): Promise<WorkspaceRegistryDetail | null> {
  const res = await fetch(`/api/workspace-registry/${workspaceId}`);
  if (!res.ok) return null;
  return res.json() as Promise<WorkspaceRegistryDetail>;
}

export function WorkspaceView({ workspaceId, onBack }: WorkspaceViewProps) {
  const { data: workspace } = useQuery({
    queryKey: ['workspace-registry', workspaceId],
    queryFn: () => fetchWorkspaceDetail(workspaceId),
  });

  const { data: memory } = useQuery({
    queryKey: ['workspace-registry', workspaceId, 'memory'],
    queryFn: async (): Promise<WorkspaceMemoryResponse | null> => {
      const res = await fetch(`/api/workspace-registry/${workspaceId}/memory`);
      if (!res.ok) return null;
      return res.json() as Promise<WorkspaceMemoryResponse>;
    },
    refetchInterval: 15000,
    enabled: !!workspace,
  });

  const { data: xbriefDoc } = useQuery({
    queryKey: ['workspace-plan', workspace?.issueId],
    queryFn: async (): Promise<XBriefDocument | null> => {
      if (!workspace?.issueId) return null;
      const res = await fetch(`/api/workspaces/${workspace.issueId}/plan`);
      if (!res.ok) return null;
      return res.json() as Promise<XBriefDocument>;
    },
    enabled: !!workspace?.issueId,
  });

  const { data: conversationsRaw } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    refetchInterval: 10000,
  });
  const conversations: Conversation[] = Array.isArray(conversationsRaw) ? conversationsRaw : [];

  const [showAllConversations, setShowAllConversations] = useState(false);
  const includeIds = useMemo(() => {
    if (showAllConversations || !workspace) return undefined;
    const ids = new Set<number>();
    for (const conv of conversations) {
      const matches = conv.workspaceId != null
        ? conv.workspaceId === workspaceId
        : isUnderWorkspacePath(conv.cwd, workspace.path);
      if (matches) ids.add(conv.id);
    }
    return ids;
  }, [showAllConversations, workspace, workspaceId, conversations]);

  // Read from the keyed run-session store rather than local state: this
  // component is not remounted when the route changes workspace id, so local
  // state seeded once would show the previous workspace's terminal here, and a
  // palette-started run would never appear (PAN-3331 D-5).
  const runSessionName = useRunSession(workspaceId);
  const setRunSessionName = useCallback((sessionName: string | null) => {
    rememberRunSession(workspaceId, sessionName);
  }, [workspaceId]);

  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  const selectedConversationObj = conversations.find((c) => c.name === selectedConversation) ?? null;

  const agents = useDashboardStore(selectAgents) as unknown as Agent[];
  const workspaceAgent = useMemo(() => {
    if (!workspace?.issueId) return null;
    const key = workspace.issueId.toLowerCase();
    return agents.find((a) => a.issueId?.toLowerCase() === key) ?? null;
  }, [agents, workspace]);

  const layoutStorage = useMemo<LayoutStorage>(() => {
    let cached: string | null = workspace?.layoutConfig ?? null;
    return {
      getItem: () => cached,
      setItem: (_key: string, value: string) => {
        cached = value;
        let layout: unknown;
        try {
          layout = JSON.parse(value);
        } catch {
          return;
        }
        void fetch(`/api/workspace-registry/${workspaceId}/layout`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ layout }),
        });
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- layoutConfig read only once on first successful workspace fetch, not on every change
  }, [workspaceId, workspace !== undefined]);

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `workspace-${workspaceId}`, storage: layoutStorage });

  // ─── Workspace management (PAN-3330 WI-5) ─────────────────────────────────
  // Offered for main/scratch only: issue workspaces are pipeline-owned, and the
  // writer refuses to relocate or archive them anyway.
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [relocating, setRelocating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Absent outside the app shell (tests); the pane still opens in the deck's store.
  const deckNavigation = useContext(DeckNavigationContext);

  const refreshWorkspace = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['workspace-registry'] });
    void queryClient.invalidateQueries({ queryKey: ['workspace-registry', workspaceId] });
  }, [queryClient, workspaceId]);

  const postWorkspaceAction = useCallback(async (path: string, body: unknown): Promise<boolean> => {
    setActionError(null);
    try {
      const res = await fetchWithTimeout(`/api/workspace-registry/${workspaceId}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(json.error ?? `HTTP ${res.status}`);
        return false;
      }
      refreshWorkspace();
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [workspaceId, refreshWorkspace]);

  const onToggleFavorite = useCallback(() => {
    void postWorkspaceAction('/favorite', { favorite: !workspace?.isFavorite });
  }, [postWorkspaceAction, workspace?.isFavorite]);

  const onArchive = useCallback(async () => {
    const accepted = await confirm({
      title: 'Archive workspace',
      message: `Archive '${workspace?.name}'? It disappears from the rail but its files, branch and memory are left untouched.`,
      confirmLabel: 'Archive',
      variant: 'destructive',
    });
    if (!accepted) return;
    void postWorkspaceAction('/archive', { archived: true });
  }, [confirm, postWorkspaceAction, workspace?.name]);

  // Relocating main diverges the row from projects.yaml's primary path, so the
  // writer demands `force` — mirror that weight in the UI with a typed confirm.
  const onRelocateTo = useCallback(async (path: string) => {
    setRelocating(false);
    const isMain = workspace?.kind === 'main';
    const accepted = await confirm({
      title: 'Relocate workspace',
      message: isMain
        ? `Point the main workspace at ${path}? Its path will diverge from projects.yaml's primary path.`
        : `Point '${workspace?.name}' at ${path}?`,
      confirmLabel: 'Relocate',
      ...(isMain ? { variant: 'destructive' as const, requiredText: workspace?.name ?? 'main' } : {}),
    });
    if (!accepted) return;
    void postWorkspaceAction('/relocate', isMain ? { path, force: true } : { path });
  }, [confirm, postWorkspaceAction, workspace?.kind, workspace?.name]);

  if (!workspace) {
    return <div className="p-6 text-sm text-muted-foreground" data-testid="workspace-view-loading">Loading workspace…</div>;
  }

  // PAN-6669: open this workspace's timelapse in its project's deck. Decks are
  // keyed by the project's name (else its key); the API and the root use the key.
  const onOpenTimelapse = () => {
    const projects = queryClient.getQueryData<RegisteredProject[]>(['registered-projects']);
    const project = projects?.find((p) => p.key === workspace.projectId);
    const deckKey = project ? (project.name ?? project.key) : workspace.projectId;
    usePanesStore.getState().ensureHome(deckKey);
    openTimelapsePane(deckKey, { kind: 'workspace', workspaceId: workspace.id }, timelapseRootIdFor(workspace), `Timelapse · ${workspace.name}`);
    deckNavigation?.openInDeck({ projectKey: deckKey });
  };

  return (
    <div className="flex flex-col w-full h-full overflow-hidden" data-testid="workspace-view">
      <div className="flex items-center gap-3 px-4 py-2 border-b border-border shrink-0">
        {onBack && (
          <button type="button" onClick={onBack} data-testid="workspace-view-back" className="text-muted-foreground hover:text-foreground text-sm">
            ← Back
          </button>
        )}
        <span className="text-sm font-medium text-foreground truncate">{workspace.title ?? workspace.name}</span>
        <span className="text-xs text-muted-foreground uppercase tracking-wide">{workspace.kind}</span>

        {workspace.isGitRepository !== false && (
          <button
            type="button"
            data-testid="workspace-view-timelapse"
            onClick={onOpenTimelapse}
            className="ml-auto text-xs text-muted-foreground hover:text-foreground"
          >
            Timelapse
          </button>
        )}

        {workspace.kind !== 'issue' && (
          <div className={`${workspace.isGitRepository !== false ? '' : 'ml-auto '}flex items-center gap-3`} data-testid="workspace-view-actions">
            <button
              type="button"
              data-testid="workspace-view-favorite"
              onClick={onToggleFavorite}
              aria-pressed={workspace.isFavorite}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {workspace.isFavorite ? 'Unfavorite' : 'Favorite'}
            </button>
            <button
              type="button"
              data-testid="workspace-view-relocate"
              onClick={() => setRelocating((prev) => !prev)}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Relocate
            </button>
            <button
              type="button"
              data-testid="workspace-view-archive"
              onClick={() => void onArchive()}
              className="text-xs text-destructive hover:brightness-110"
            >
              Archive
            </button>
          </div>
        )}
      </div>

      {/* Kept directly under the header so the picker and any refusal sit with
          the Relocate/Archive buttons that produced them, above the band. */}
      {relocating && workspace.kind !== 'issue' && (
        <div className="border-b border-border px-4 py-2 shrink-0" data-testid="workspace-view-relocate-picker">
          <FolderPicker onSelect={(path) => void onRelocateTo(path)} initialPath={workspace.path} />
        </div>
      )}

      {actionError && (
        <div className="border-b border-border px-4 py-2 text-xs text-destructive shrink-0" data-testid="workspace-view-action-error">
          {actionError}
        </div>
      )}

      {/* Keyed so the band remounts when the route changes workspace: it holds
          workspace-scoped state (the first-fetch ref, the expanded commit list,
          error text, and above all the run-command edit draft) and this view is
          NOT remounted on an id change. With both workspaces' detail data
          cached there is no loading gap to reset it, so an edit draft opened in
          A would otherwise still be on screen in B — and Save would write A's
          draft into B's run command (PAN-3331 review cycle 2). */}
      <WorkspaceActionBand
        key={workspaceId}
        workspaceId={workspaceId}
        kind={workspace.kind}
        issueId={workspace.issueId}
        isGitRepository={workspace.isGitRepository !== false}
        runCommand={workspace.runCommand ?? null}
        runCommandDefault={workspace.runCommandDefault ?? null}
        runCommandOptions={workspace.runCommandOptions ?? []}
        openInEditorConfigured={workspace.openInEditorConfigured === true}
        runSessionName={runSessionName}
        onRunSessionChange={setRunSessionName}
      />

      {workspace.kind === 'issue' && workspace.issueId && (
        <div className="border-b border-border p-3 space-y-3 shrink-0 max-h-64 overflow-y-auto" data-testid="workspace-view-issue-panels">
          <VerificationGates issueId={workspace.issueId} />
          <XBriefViewer doc={xbriefDoc ?? null} showTabBar={false} />
        </div>
      )}

      <Group
        orientation="horizontal"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        className="flex-1 min-h-0"
        id={`workspace-${workspaceId}`}
      >
        <Panel id="terminal" defaultSize={34} minSize={15} className="min-w-0 h-full overflow-hidden flex flex-col">
          {/* The run session (PAN-3331) shares this panel with the agent
              terminal rather than displacing it: main/scratch workspaces have
              no agent terminal, so the run session simply fills the panel. */}
          {workspaceAgent ? (
            <div className="flex-1 min-h-0">
              <XTerminal sessionName={workspaceAgent.id} embedded />
            </div>
          ) : !runSessionName ? (
            <div className="p-4 text-xs text-muted-foreground" data-testid="workspace-view-no-terminal">
              No active agent terminal for this workspace.
            </div>
          ) : null}
          {runSessionName && (
            <div className="flex-1 min-h-0 flex flex-col border-t border-border first:border-t-0" data-testid="workspace-view-run-terminal">
              <span className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground px-3 py-1 shrink-0">
                Run
              </span>
              <div className="flex-1 min-h-0">
                <XTerminal sessionName={runSessionName} embedded />
              </div>
            </div>
          )}
        </Panel>
        <Separator className="w-px bg-border" />
        <Panel id="conversations" defaultSize={33} minSize={15} className="min-w-0 h-full overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-3 py-2 border-b border-border shrink-0">
            <span className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground">Conversations</span>
            <button
              type="button"
              data-testid="workspace-view-all-conversations-toggle"
              onClick={() => setShowAllConversations((prev) => !prev)}
              className="text-[10px] text-muted-foreground hover:text-foreground"
            >
              {showAllConversations ? 'This workspace' : 'All conversations'}
            </button>
          </div>
          <div className="flex-1 overflow-y-auto">
            {selectedConversationObj ? (
              <div className="flex flex-col h-full">
                <button
                  type="button"
                  data-testid="workspace-view-conversation-back"
                  onClick={() => setSelectedConversation(null)}
                  className="text-left px-3 py-1.5 text-[11px] text-muted-foreground hover:text-foreground border-b border-border shrink-0"
                >
                  ← All conversations
                </button>
                <div className="flex-1 min-h-0">
                  <ConversationPanel conversation={selectedConversationObj} embedded />
                </div>
              </div>
            ) : (
              <ConversationList
                selectedConversation={selectedConversation}
                onSelectConversation={setSelectedConversation}
                includeIds={includeIds}
              />
            )}
          </div>
        </Panel>
        <Separator className="w-px bg-border" />
        <Panel id="memory" defaultSize={33} minSize={15} className="min-w-0 h-full overflow-y-auto p-3">
          {/* PAN-3286 FR-12: the memory-synthesized phase and its confidence sit
              in the section header, so the panel says what this workspace is
              doing before you read the headline. */}
          <p className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground mb-2">
            Memory
            {memory?.status && (
              <span className="ml-2 normal-case tracking-normal text-muted-foreground/70" data-testid="workspace-view-memory-phase">
                {memory.status.phase}
                {typeof memory.status.confidence === 'number' && ` · confidence ${memory.status.confidence}`}
              </span>
            )}
          </p>
          {memory?.status ? (
            <div className="space-y-2" data-testid="workspace-view-memory-status">
              <p className="text-sm text-foreground">{memory.status.headline}</p>
              <p className="text-xs text-muted-foreground">{memory.status.summary}</p>
              {memory.status.nextSteps.length > 0 && (
                <ul className="text-xs text-muted-foreground list-disc pl-4">
                  {memory.status.nextSteps.map((step) => <li key={step}>{step}</li>)}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground/70">No memory status yet.</p>
          )}
          <p className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground mt-4 mb-2">Observations</p>
          <ul className="space-y-2" data-testid="workspace-view-observation-timeline">
            {(memory?.observations ?? []).map((obs) => (
              <li key={obs.id} className="text-xs text-muted-foreground border-l-2 border-border pl-2">
                <span className="text-[10px] text-muted-foreground/70">{obs.timestamp}</span>
                <p className="text-foreground">{obs.actionStatus ?? obs.summary}</p>
              </li>
            ))}
          </ul>
        </Panel>
      </Group>
    </div>
  );
}
