import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import { Archive, BarChart3, Copy, Download, ExternalLink, FileDiff, FileText, GitBranchPlus, Hash, Info, LayoutGrid, Loader2, MessageSquareQuote, MonitorSmartphone, PackagePlus, Share2, Sparkles, Square, Star, Users, UsersRound, Wrench } from 'lucide-react';
import { getHarnessBehavior } from '@overdeck/contracts';
import { toast } from 'sonner';
import type { Conversation } from '../../CommandDeck/ConversationList';
import type { useConversationMutations } from '../../CommandDeck/useConversationMutations';
import { PullRequestMenuItems } from '../../CommandDeck/PullRequestMenuItems';
import { LinkIssueMenuItem } from '../LinkIssueDialog';
import { ShowFilesMenuItem } from '../ShowFilesDialog';
import { ChatTieMenuItem } from '../chatTies/ChatTieDialog';
import { useConfirm } from '../../DialogProvider';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../../shared/ContextMenu';
import { PullHereButton, runsHere } from '../ConversationMachineBanner';
import { ShareConversationMenuItem } from '../sharing/ShareDialog';
import { useProjectTeamDialog } from '../../project/team/projectTeamDialog';
import { BookmarksMenuItem } from '../bookmarks/BookmarksDrawer';
import { OpenFolderMenuItems } from './OpenFolderMenuItems';
import { continueTargetOf, openContinueOnDevice } from '../continueOnDevice/continueOnDeviceStore';
import { hasConversationChanges, openConversationDiffWindow } from '../diffWindow';
import { useConversationChangesContext } from '../conversationChanges/ConversationChangesScope';
import { fetchFullTranscript, type MessagesResponse } from '../messagesQuery';
import type { ViewMode } from '../useNeedsTerminalAutoSwitch';
import { useSkillsPanelStore } from '../../skills/sessionSkills';
import { useQuery } from '@tanstack/react-query';
import { fetchRegisteredProjects } from '../../CommandDeck/UnknownProjectState';
import { resolveEffectiveProjectKey } from '../../CommandDeck/projectsData';
import { workLink } from '../../../lib/work/workRoute';
import { useAcceptanceProject } from '../../factory-results';
import { useFeedbackEnabledProjects } from '../../feedback/feedbackApi';
import { useSharedProjectKeys } from '../../team-social/teamSocialApi';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { BotMenuItems } from '../../bots/chats-ask';
import { ArchMapMenuItem } from '../../arch-map/ArchMapMenuItem';

type DeliveryMethod = 'auto' | 'tmux';

async function updateConversationDeliveryMethod(
  name: string,
  deliveryMethod: DeliveryMethod,
): Promise<void> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/delivery-method`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deliveryMethod }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to update delivery method (${res.status})${body ? `: ${body}` : ''}`);
  }
}

function copyText(text: string, done: string): void {
  void navigator.clipboard.writeText(text).then(
    () => { toast.success(done); },
    () => { toast.error('Could not copy to the clipboard'); },
  );
}

/**
 * PAN-6510 (D-11, D-17): open Work's Board with the conversation's project and issue, so the
 * App's popstate handler switches to Work and the issue drawer opens. The project is the row's
 * projectKey, else the key resolveEffectiveProjectKey derives from it (what the project resolver
 * returns for this conversation), read from the registered-projects query the header shares.
 */
function OpenInWorkMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []);
  if (!conversation.issueId && !project) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-open-in-work"
      onClick={() => {
        onDone();
        window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project, issue: conversation.issueId }));
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
    >
      <LayoutGrid size={14} />
      Open in Work
    </MenuItemButton>
  );
}

/**
 * PAN-6519 D-15: Work → Analytics delivery metrics for the conversation's project, with its issue.
 * Shown whenever a project resolves: with Experimental features off, Analytics shows its
 * unavailable panel with Open Settings.
 */
function DeliveryMetricsMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []) ?? null;
  if (!project) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-delivery-metrics"
      onClick={() => {
        onDone();
        window.history.pushState({ tab: 'metrics' }, '', workLink('analytics', { project, issue: conversation.issueId }));
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
    >
      <BarChart3 size={14} />
      Delivery metrics
    </MenuItemButton>
  );
}

/** PAN-6515 D-12: the issue's acceptance results in Work, for an opted-in project. */
function AcceptanceResultsMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []) ?? null;
  const { enabled } = useAcceptanceProject(conversation.issueId ? project : null);
  if (!conversation.issueId || !project || !enabled) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-acceptance"
      onClick={() => {
        onDone();
        window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project, issue: conversation.issueId, tab: 'acceptance' }));
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
    >
      <FileText size={14} />
      Acceptance results
    </MenuItemButton>
  );
}

/** PAN-6521 D-14: opens the conversation's issue on Work's Team tab, shown only when its project is shared with a team. */
function TeamNotesMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []) ?? null;
  // Asks GET /api/team/me only for a conversation that has an issue and a project, like the Acceptance item.
  const shared = useSharedProjectKeys(Boolean(conversation.issueId && project));
  if (!conversation.issueId || !project || !shared.has(project)) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-team-notes"
      onClick={() => {
        onDone();
        window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project, issue: conversation.issueId, tab: 'team' }));
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
    >
      <UsersRound size={14} />
      Team notes
    </MenuItemButton>
  );
}

/** PAN-6522 D-23: the project's customer feedback in Work, for a project with feedback on. */
function FeedbackMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []) ?? null;
  const { projects } = useFeedbackEnabledProjects(!!project);
  if (!project || !projects.some((entry) => entry.projectKey === project)) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-feedback"
      onClick={() => {
        onDone();
        window.history.pushState({ tab: 'feedback' }, '', workLink('feedback', { project, issue: conversation.issueId }));
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
    >
      <MessageSquareQuote size={14} />
      Customer feedback
    </MenuItemButton>
  );
}

export interface ConversationHeaderMenuProps {
  /** The menu stays mounted so its delivery-method state outlives a close; only the surface is gated. */
  open: boolean;
  conversation: Conversation;
  agentId?: string;
  viewMode: ViewMode;
  convMutations: ReturnType<typeof useConversationMutations>;
  archivePending: boolean;
  /** Present when the panel may archive; runs the panel's archive handler after the confirm. */
  onArchive?: () => void;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** The phone app (PAN-4837): hide what its phone token cannot do. */
  native: boolean;
  aboutOpen: boolean;
  onToggleAbout: () => void;
  hideToolCalls: boolean;
  onToggleHideToolCalls: () => void;
  subagentCount: number;
  onToggleSubagents: () => void;
  /** Regenerate title — the mutation lives in the header, whose title shows its pending state. */
  retitlePending: boolean;
  onRetitle: () => void;
  /** The conversation's project (PAN-2608 FR-3): shows "Project team…" when set and not on the phone. */
  projectKey?: string | null;
  projectName?: string | null;
  /** Draws the open menu's entries in the caller's surface, e.g. the phone's sheet (PAN-8340), in place of the overlay menu. */
  renderSurface?: (items: ReactNode) => ReactNode;
  /** Opens another conversation inside the caller's page; without it, its `/conv/<id>` page loads. */
  onOpenConversation?: (id: number) => void;
}

/** The header's ⋯ menu (PAN-5291 D1-3): view toggles, the conversation's actions, Advanced, and the end-of-life actions. */
export function ConversationHeaderMenu({
  open,
  conversation,
  agentId,
  viewMode,
  convMutations,
  archivePending,
  onArchive,
  onClose,
  triggerRef,
  native,
  aboutOpen,
  onToggleAbout,
  hideToolCalls,
  onToggleHideToolCalls,
  subagentCount,
  onToggleSubagents,
  retitlePending,
  onRetitle,
  projectKey = null,
  projectName = null,
  renderSurface,
  onOpenConversation,
}: ConversationHeaderMenuProps) {
  const confirm = useConfirm();
  // The diff window's Open file actions use the panel's explorer root (PAN-5295 WI-5).
  const changesRootId = useConversationChangesContext()?.rootId ?? null;
  // An older record can hold `channels`, a transport that is gone; it means `auto` (PAN-8474).
  const storedDeliveryMethod = conversation.deliveryMethod === 'channels' ? 'auto' : conversation.deliveryMethod;
  const [deliveryMethod, setDeliveryMethod] = useState(storedDeliveryMethod ?? 'auto');
  const [deliveryMethodSaving, setDeliveryMethodSaving] = useState(false);

  useEffect(() => {
    if (storedDeliveryMethod && storedDeliveryMethod !== deliveryMethod) {
      setDeliveryMethod(storedDeliveryMethod);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedDeliveryMethod]);

  const handleDeliveryMethodChange = useCallback(async (method: DeliveryMethod) => {
    setDeliveryMethodSaving(true);
    try {
      await updateConversationDeliveryMethod(conversation.name, method);
      setDeliveryMethod(method);
    } catch (err) {
      console.error('[ConversationPanel] Failed to update delivery method:', err);
    } finally {
      setDeliveryMethodSaving(false);
    }
  }, [conversation.name]);

  const handleExportTranscript = useCallback(async () => {
    // PAN-4558: the panel holds a window; export reads the whole transcript.
    let messages: MessagesResponse['messages'];
    try {
      messages = (await fetchFullTranscript(conversation.name, agentId)).messages;
    } catch {
      toast.error('Failed to export transcript');
      return;
    }
    if (messages.length === 0) {
      toast.error('No messages to export yet');
      return;
    }
    const md = messages
      .map((m) => `## ${m.role}\n\n${m.text ?? ''}\n`)
      .join('\n');
    const header = `# ${conversation.title ?? conversation.name}\n\n`;
    const blob = new Blob([header + md], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(conversation.title ?? conversation.name).replace(/[^\w.-]+/g, '-')}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast.success('Transcript exported');
  }, [agentId, conversation.title, conversation.name]);

  // The session id, kept reachable now that the status line no longer shows it (D1-4).
  // Reads claudeSessionId (what /api/conversations rows actually carry, PAN-5334),
  // falling back to the session file basename for rows that only have that.
  const sessionId = conversation.claudeSessionId ?? conversation.sessionFile?.split('/').pop()?.replace('.jsonl', '') ?? null;

  const handleCopyLink = useCallback(() => {
    const params = new URLSearchParams();
    if (viewMode === 'terminal') {
      params.set('view', 'terminal');
    }
    const query = params.toString();
    copyText(`${window.location.origin}/conv/${conversation.id}${query ? `?${query}` : ''}`, 'Copied link');
  }, [conversation.id, viewMode]);

  // Open the conversation in a new browser window (formerly the header's
  // Detach button). Mirrors Stage's drag-off-to-detach so both entry points
  // land on the same /popout/conversation/<id> route — a bare conversation
  // view with no dashboard chrome (sidebar, awareness rail, etc.).
  const handleOpenInNewWindow = useCallback(() => {
    const params = new URLSearchParams();
    if (viewMode === 'terminal') params.set('view', 'terminal');
    const query = params.toString();
    const url = `/popout/conversation/${conversation.id}${query ? `?${query}` : ''}`;
    window.open(url, '_blank', 'popup=yes,width=920,height=1040');
  }, [conversation.id, viewMode]);

  const openHandoffDoc = useCallback(() => {
    window.open(`/api/conversations/${encodeURIComponent(conversation.name)}/handoff-doc`, '_blank', 'noopener,noreferrer');
  }, [conversation.name]);

  const openHandoffTarget = useCallback(() => {
    if (!conversation.handoffTargetConvId) return;
    if (onOpenConversation) onOpenConversation(conversation.handoffTargetConvId);
    else window.location.href = `/conv/${conversation.handoffTargetConvId}`;
  }, [conversation.handoffTargetConvId, onOpenConversation]);

  if (!open) return null;

  const items = (
    <>
        {/* Group 1 — what the pane shows (visible in the phone app too). */}
        <MenuItemButton
          role="menuitemcheckbox"
          aria-checked={aboutOpen}
          onClick={() => { onToggleAbout(); onClose(); }}
        >
          <Info size={14} />
          About this conversation
        </MenuItemButton>
        <BookmarksMenuItem onDone={onClose} />
        <MenuItemButton
          role="menuitemcheckbox"
          aria-checked={!hideToolCalls}
          onClick={() => { onToggleHideToolCalls(); onClose(); }}
        >
          <Wrench size={14} />
          <span>Show tool calls</span>
          <span className="ml-auto text-muted-foreground">{hideToolCalls ? 'off' : 'on'}</span>
        </MenuItemButton>
        {subagentCount > 0 && (
          <MenuItemButton onClick={() => { onToggleSubagents(); onClose(); }}>
            <Users size={14} />
            <span>Subagents</span>
            <span className="ml-auto tabular-nums text-muted-foreground">{subagentCount}</span>
          </MenuItemButton>
        )}

        {/* Group 2 — copy and open (visible in the phone app too). */}
        <MenuSeparator />
        {!native && <ShowFilesMenuItem conversation={conversation} onDone={onClose} />}
        {!native && <OpenFolderMenuItems conversation={conversation} onDone={onClose} />}
        <MenuItemButton onClick={() => { copyText(conversation.name, 'Copied conversation id'); onClose(); }}>
          <Hash size={14} />
          <span>Copy conversation id</span>
          <span className="ml-auto font-mono text-[11px] text-muted-foreground">{conversation.name}</span>
        </MenuItemButton>
        {sessionId && sessionId !== conversation.name && (
          <MenuItemButton onClick={() => { copyText(sessionId, 'Copied session id'); onClose(); }}>
            <Hash size={14} />
            <span>Copy session id</span>
            <span className="ml-auto font-mono text-[11px] text-muted-foreground">{sessionId.slice(0, 8)}</span>
          </MenuItemButton>
        )}
        <MenuItemButton onClick={() => { handleCopyLink(); onClose(); }}>
          <Copy size={14} />
          Copy link
        </MenuItemButton>
        <MenuItemButton onClick={() => { handleOpenInNewWindow(); onClose(); }}>
          <ExternalLink size={14} />
          Open in new window
        </MenuItemButton>
        {!native && !window.location.pathname.startsWith('/popout/') && (
          <>
            <OpenInWorkMenuItem conversation={conversation} onDone={onClose} />
            <AcceptanceResultsMenuItem conversation={conversation} onDone={onClose} />
            <TeamNotesMenuItem conversation={conversation} onDone={onClose} />
            <DeliveryMetricsMenuItem conversation={conversation} onDone={onClose} />
            <ArchMapMenuItem conversation={conversation} onDone={onClose} />
            <FeedbackMenuItem conversation={conversation} onDone={onClose} />
          </>
        )}
        {hasConversationChanges(conversation) && (
          <MenuItemButton onClick={() => { openConversationDiffWindow(conversation, { rootId: changesRootId }); onClose(); }}>
            <FileDiff size={14} />
            Full diff in a new window
          </MenuItemButton>
        )}
        {!native && projectKey && (
          <MenuItemButton onClick={() => { useProjectTeamDialog.getState().show({ projectKey, projectName, issueId: conversation.issueId }); onClose(); }}>
            <UsersRound size={14} />
            Project team…
          </MenuItemButton>
        )}

        {!native && (<>
        {/* Group 3 — the conversation's own state. */}
        <MenuSeparator />
        <MenuItemButton
          active={conversation.isFavorited}
          onClick={() => { convMutations.toggleFavorite({ name: conversation.name, favorited: !!conversation.isFavorited }); onClose(); }}
        >
          <Star size={14} style={{ fill: conversation.isFavorited ? 'currentColor' : 'none' }} />
          {conversation.isFavorited ? 'Unfavorite' : 'Favorite'}
        </MenuItemButton>
        <MenuItemButton
          onClick={() => { onRetitle(); onClose(); }}
          disabled={retitlePending}
        >
          {retitlePending
            ? <Loader2 size={14} className={styles.spinnerIcon} />
            : <Sparkles size={14} />}
          Regenerate title
        </MenuItemButton>
        <PullRequestMenuItems conversation={conversation} mutations={convMutations} onClose={onClose} />
        <LinkIssueMenuItem conversation={conversation} onClose={onClose} />
        <ChatTieMenuItem conversation={conversation} onClose={onClose} />

        {/* Group 4 — hand the work somewhere else. */}
        <MenuSeparator />
        {conversation.claudeSessionId && (
          <MenuItemButton
            onClick={() => { convMutations.openForkModal(conversation, { mode: 'handoff' }); onClose(); }}
          >
            <Share2 size={14} />
            Hand off to new conversation
          </MenuItemButton>
        )}
        <BotMenuItems conversation={conversation} onDone={onClose} />
        {conversation.claudeSessionId && conversation.harness !== 'pi' && (
          <MenuItemButton
            onClick={() => { convMutations.openForkModal(conversation); onClose(); }}
          >
            <GitBranchPlus size={14} />
            Create summary fork
          </MenuItemButton>
        )}
        {getHarnessBehavior(conversation.harness).capabilities.conversationSkillApply !== null && (
          <MenuItemButton
            onClick={() => {
              useSkillsPanelStore.getState().open({ kind: 'conversation', name: conversation.name, label: conversation.title ?? conversation.name });
              onClose();
            }}
          >
            <PackagePlus size={14} />
            Skills…
          </MenuItemButton>
        )}
        <MenuItemButton
          onClick={() => { void handleExportTranscript(); onClose(); }}
        >
          <Download size={14} />
          Export transcript
        </MenuItemButton>
        <PullHereButton conversation={conversation} menu onDone={onClose} />
        {runsHere(conversation) && (
          <MenuItemButton onClick={() => { openContinueOnDevice(continueTargetOf(conversation, viewMode === 'terminal' ? 'terminal' : 'conversation')); onClose(); }}>
            <MonitorSmartphone size={14} />
            Continue on another device
          </MenuItemButton>
        )}
        <ShareConversationMenuItem conversation={conversation} onDone={onClose} />
        {conversation.handoffDocPath && (
          <MenuItemButton
            onClick={() => { openHandoffDoc(); onClose(); }}
          >
            <FileText size={14} />
            Open handoff doc
          </MenuItemButton>
        )}
        {conversation.handoffTargetConvId && (
          <MenuItemButton
            onClick={() => { openHandoffTarget(); onClose(); }}
          >
            <ExternalLink size={14} />
            Open handoff target
          </MenuItemButton>
        )}

        {/* Group 5 — Advanced: the message transport, unchanged (parent PRD D-6). */}
        {conversation.harness === 'claude-code' && (<>
          <MenuSeparator />
          <div className="eyebrow px-3 pb-0.5 pt-1">Advanced</div>
          <div className={styles.headerMenuDeliveryRow}>
            <span>Delivery method</span>
            <select
              className={styles.deliveryMethodSelect}
              value={deliveryMethod}
              onChange={(e) => handleDeliveryMethodChange(e.target.value as DeliveryMethod)}
              disabled={deliveryMethodSaving}
              title="Message delivery method"
              aria-label="Message delivery method"
            >
              <option value="auto">Auto</option>
              <option value="tmux">Tmux</option>
            </select>
          </div>
        </>)}
        </>)}

        {/* Group 6 — end the conversation. */}
        {((onArchive && !native) || conversation.sessionAlive) && (
          <MenuSeparator />
        )}
        {onArchive && !native && (
          <MenuItemButton
            destructive
            disabled={archivePending}
            onClick={async () => {
              onClose();
              const ok = await confirm({
                title: conversation.isFavorited ? 'Archive favorited conversation' : 'Archive conversation',
                message: conversation.isFavorited
                  ? `"${conversation.title ?? conversation.name}" is favorited.\n\nArchiving will remove the favorite, end the session, and move it to the archive.`
                  : `Archive "${conversation.title ?? conversation.name}"? This ends the session and moves it to the archive.`,
                confirmLabel: 'Archive',
                cancelLabel: 'Cancel',
                variant: 'destructive',
              });
              if (ok) onArchive();
            }}
          >
            {archivePending ? <Loader2 size={14} className={styles.spinnerIcon} /> : <Archive size={14} />}
            {archivePending ? 'Archiving…' : 'Archive conversation'}
          </MenuItemButton>
        )}
        {conversation.sessionAlive && (
          <MenuItemButton
            onClick={() => { convMutations.stop(conversation.name); onClose(); }}
          >
            <Square size={14} />
            Stop the agent
          </MenuItemButton>
        )}
    </>
  );
  if (renderSurface) return renderSurface(items);

  return (
    <>
      <MenuOverlay onClick={onClose} />
      <MenuSurface
        aria-label="Conversation actions"
        onClose={onClose}
        returnFocusRef={triggerRef}
        className="absolute right-0 top-full z-[1000] mt-1 min-w-[220px]"
      >
        {items}
      </MenuSurface>
    </>
  );
}
