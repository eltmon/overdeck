import { useCallback, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileX, Globe, Loader2, MoreHorizontal, Pencil, Square, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { updateConversationTitle } from '../../CommandDeck/ConversationList';
import type { useConversationMutations } from '../../CommandDeck/useConversationMutations';
import { describeConversationProject } from '../../CommandDeck/projectsData';
import { fetchRegisteredProjects } from '../../CommandDeck/UnknownProjectState';
import { ViewToggle } from '../../shared/ViewToggle';
import { isNativeShell } from '../../../lib/nativeShell';
import { useEditorOpenFavoriteShortcut } from '../../../lib/keybindings';
import { conversationMachineState, isLiveMachineState, RemoteHeaderActions } from '../ConversationMachineBanner';
import type { ViewMode } from '../useNeedsTerminalAutoSwitch';
import { ConversationTitleHeading } from '../headingLevels';
import { ConversationHeaderMenu } from './ConversationHeaderMenu';
import { ConversationStatusLine } from './ConversationStatusLine';
import { HeaderDockButtons, StageHeaderChanges, type HeaderChanges } from './headerChanges';
import { useStageDeck } from '../../Stage/StageDeckContext';
import { SkillsButton } from '../../skills/SkillsButton';
import { BookmarksButton } from '../bookmarks/BookmarksButton';
import { QuestionsButton } from '../questions/QuestionsButton';
import styles from '../../CommandDeck/styles/command-deck.module.css';

export interface ConversationHeaderProps {
  conversation: Conversation;
  agentId?: string;
  viewMode: ViewMode;
  effectiveViewMode: ViewMode;
  onViewMode: (mode: ViewMode) => void;
  showTerminal: boolean;
  isWorking: boolean;
  working: { label: string; Icon: LucideIcon; iconClass: string };
  status: { color: string; label: string; hollow: boolean };
  machineState: ReturnType<typeof conversationMachineState>;
  aboutOpen: boolean;
  onToggleAbout: () => void;
  hideToolCalls: boolean;
  onToggleHideToolCalls: () => void;
  convMutations: ReturnType<typeof useConversationMutations>;
  archivePending: boolean;
  /** Present when the panel may archive (today's `onArchived`); runs `handleArchive`. */
  onArchive?: () => void;
  /** Subagents the rail lists; ⋯ → Subagents shows only when > 0 (D1-6). */
  subagentCount: number;
  onToggleSubagents: () => void;
}

/**
 * What both headers of a conversation do (PAN-8340): the desktop's below and the phone's
 * (`mobile/PhoneConversationHeader.tsx`). Only Pi and Oh My Pi can stop a turn, so only they get `canAbort`.
 */
export function useConversationHeaderActions(conversation: Conversation, isWorking: boolean) {
  const queryClient = useQueryClient();
  // PAN-6385: three-state project value (D-8) — undefined while registered
  // projects have no array data (loading, refused, or failed), so the header
  // shows no project part rather than a false "No project".
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  const project = Array.isArray(registeredProjects) ? describeConversationProject(conversation, registeredProjects) : undefined;
  const native = isNativeShell(); // The phone app (PAN-4837): hide what its phone token cannot do.
  const canAbort = isWorking && (conversation.harness === 'ohmypi' || conversation.harness === 'pi');

  const abort = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversation.name)}/abort`, {
        method: 'POST',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `Failed to stop turn (${res.status})`);
      }
    },
    onError: (err: Error) => {
      toast.error(err.message, { duration: 6000 });
    },
  });

  const rename = useMutation({
    mutationFn: (title: string) => updateConversationTitle(conversation.name, title),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  // Regenerate the title from the whole conversation (not just the first message).
  const retitle = useMutation({
    mutationFn: async () => {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(conversation.name)}/retitle`,
        { method: 'POST' },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || 'Failed to regenerate title');
      return data as { title: string };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['conversations'] });
      toast.success(`Renamed to "${data.title}"`, { duration: 4000 });
    },
    onError: (err: Error) => {
      toast.error(err.message, { duration: 6000 });
    },
  });

  return { project, native, canAbort, abort, rename, retitle };
}

/**
 * The conversation header (hidden in embedded mode). Three-tier layout:
 * row 1 = title + primary actions, row 2 = read-only metadata, long-tail /
 * config / destructive actions live in the ⋯ menu.
 */
export function ConversationHeader({
  conversation,
  agentId,
  viewMode,
  effectiveViewMode,
  onViewMode,
  showTerminal,
  isWorking,
  working,
  status,
  machineState,
  aboutOpen,
  onToggleAbout,
  hideToolCalls,
  onToggleHideToolCalls,
  convMutations,
  archivePending,
  onArchive,
  subagentCount,
  onToggleSubagents,
}: ConversationHeaderProps) {
  const { project, native, canAbort, abort, rename, retitle } = useConversationHeaderActions(conversation, isWorking);
  // ⌘⇧O / Ctrl+Shift+O opens the folder in the favorite editor with the ⋯ menu closed (D1-5).
  useEditorOpenFavoriteShortcut(native || conversation.origin === 'linked' || conversation.origin === 'vault' ? null : (conversation.cwd ?? null));
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const draftTitleRef = useRef('');
  const committingRef = useRef(false);

  const startEditingTitle = useCallback(() => {
    committingRef.current = false;
    const initial = conversation.title ?? conversation.name;
    draftTitleRef.current = initial;
    setDraftTitle(initial);
    setEditingTitle(true);
    setTimeout(() => {
      titleInputRef.current?.select();
    }, 0);
  }, [conversation.title, conversation.name]);

  const commitTitleRename = useCallback(() => {
    if (committingRef.current) return;
    committingRef.current = true;
    const trimmed = draftTitleRef.current.trim();
    const original = conversation.title ?? conversation.name;
    setEditingTitle(false);
    if (trimmed && trimmed !== original) {
      rename.mutate(trimmed);
    }
  }, [conversation.title, conversation.name, rename]);

  const cancelTitleEditing = useCallback(() => {
    setEditingTitle(false);
    setDraftTitle('');
  }, []);

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const WorkingIcon = working.Icon;

  const deck = useStageDeck();
  const renderRows = (changes: HeaderChanges | null) => (
    <>
      {/* Row 1 — title + primary actions */}
      <div className={styles.conversationHeaderPrimary}>
        <span className={styles.conversationTerminalTitle}>
          {isWorking && (
            <span title={working.label} style={{ display: 'contents' }}>
              <WorkingIcon
                size={14}
                className={working.iconClass}
                aria-label={working.label}
              />
            </span>
          )}
          {editingTitle ? (
            <input
              ref={titleInputRef}
              className={styles.conversationTitleInput}
              value={draftTitle}
              onChange={e => { setDraftTitle(e.target.value); draftTitleRef.current = e.target.value; }}
              onKeyDown={e => {
                if (e.key === 'Enter') commitTitleRename();
                if (e.key === 'Escape') cancelTitleEditing();
              }}
              onBlur={commitTitleRename}
              aria-label={`Rename ${conversation.name}`}
            />
          ) : (
            <>
              <ConversationTitleHeading className={`${styles.conversationTerminalTitleText} ${retitle.isPending ? styles.titleRegenerating : ''}`}>
                {conversation.title ?? conversation.name}
              </ConversationTitleHeading>
              {conversation.transcriptMissing && (
                <span
                  title="Transcript missing — this conversation had activity, but its history file no longer exists on disk. The history cannot be recovered."
                  aria-label="Transcript missing"
                  style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--warning-foreground)', flexShrink: 0 }}
                >
                  <FileX size={13} />
                </span>
              )}
              <button
                className={styles.conversationTitleEditBtn} hidden={native || !isLiveMachineState(machineState)}
                onClick={startEditingTitle}
                title="Rename conversation"
                aria-label={`Rename ${conversation.name}`}
              >
                <Pencil size={12} />
              </button>
            </>
          )}
        </span>

        <div className={styles.conversationHeaderActions}>
          {/* View toggle — only when session is live */}
          {showTerminal && isLiveMachineState(machineState) && (
            <ViewToggle
              ariaLabel="Conversation view"
              value={effectiveViewMode}
              onChange={onViewMode}
              options={[
                { id: 'conversation', label: 'Conversation' },
                { id: 'terminal', label: 'Terminal' },
              ]}
            />
          )}

          <RemoteHeaderActions conversation={conversation} />
          {canAbort && (
            <button
              className={`${styles.conversationAboutToggle} ${abort.isPending ? styles.conversationAboutToggleActive : ''}`}
              onClick={() => abort.mutate()}
              disabled={abort.isPending}
              title="Stop current turn"
              aria-label="Stop current turn"
            >
              {abort.isPending ? <Loader2 size={14} className={styles.spinnerIcon} /> : <Square size={14} />}
              <span>{abort.isPending ? 'Stopping…' : 'Stop'}</span>
            </button>
          )}

          {(archivePending || convMutations.isStopPending(conversation.name)) && (
            <span className={styles.conversationAboutToggle} role="status" aria-live="polite" aria-label={archivePending ? 'Archiving conversation' : 'Stopping conversation'}>
              <Loader2 size={14} className={styles.spinnerIcon} /><span>{archivePending ? 'Archiving…' : 'Stopping…'}</span>
            </span>
          )}
          {changes && <HeaderDockButtons changes={changes} />}
          {/* PAN-6239 FR-1: the Skills button; an agent view targets the agent, others the conversation. */}
          {conversation.id > 0 && conversation.origin !== 'linked' && conversation.origin !== 'vault' && (
            <SkillsButton
              target={
                agentId
                  ? { kind: 'agent', id: agentId, label: conversation.title ?? conversation.name }
                  : { kind: 'conversation', name: conversation.name, label: conversation.title ?? conversation.name }
              }
            />
          )}
          {/* PAN-6038 D-13: the conversation's own browser, beside it. Only in a Stage. */}
          {deck?.openBrowserBeside && (
            <button
              className={styles.conversationAboutToggle}
              onClick={() => deck.openBrowserBeside?.({ owner: { kind: 'conversation', name: conversation.name } })}
              title="Open this conversation's browser beside it"
              aria-label="Browser"
            >
              <Globe size={14} />
              <span>Browser</span>
            </button>
          )}

          <QuestionsButton />
          <BookmarksButton />

          {/* Overflow menu — long-tail / prefs / config / destructive */}
          <div className={styles.headerMenuWrap}>
            <button
              ref={menuTriggerRef}
              className={styles.copyLinkButton}
              onClick={() => setMenuOpen(v => !v)}
              title="More actions"
              aria-label="More conversation actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <MoreHorizontal size={16} />
            </button>
            <ConversationHeaderMenu
              open={menuOpen}
              conversation={conversation}
              agentId={agentId}
              viewMode={viewMode}
              convMutations={convMutations}
              archivePending={archivePending}
              onArchive={onArchive}
              onClose={closeMenu}
              triggerRef={menuTriggerRef}
              native={native}
              aboutOpen={aboutOpen}
              onToggleAbout={onToggleAbout}
              hideToolCalls={hideToolCalls}
              onToggleHideToolCalls={onToggleHideToolCalls}
              subagentCount={subagentCount}
              onToggleSubagents={onToggleSubagents}
              retitlePending={retitle.isPending}
              onRetitle={() => retitle.mutate()}
              projectKey={project?.key ?? null}
              projectName={project?.name ?? null}
            />
          </div>
        </div>
      </div>

      {/* Row 2 — read-only metadata */}
      <ConversationStatusLine conversation={conversation} status={status} native={native} changes={changes} project={project} />
    </>
  );

  return (
    <div
      className={`${styles.conversationHeaderShell} ${styles.conversationHeaderContainer}`} data-machine-state={machineState}
      onContextMenu={(e) => {
        // Right-click the header → open the ⋯ menu. Skip while renaming so
        // the native copy/paste menu still works in the title input.
        if (editingTitle) return;
        e.preventDefault();
        setMenuOpen(true);
      }}
    >
      {deck?.openDock
        ? <StageHeaderChanges conversation={conversation} openDock={deck.openDock}>{renderRows}</StageHeaderChanges>
        : renderRows(null)}
    </div>
  );
}
