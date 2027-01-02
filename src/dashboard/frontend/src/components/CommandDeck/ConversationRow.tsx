import { connectionBreakText } from '@overdeck/contracts';
import { useState, useCallback, useRef, useEffect, type CSSProperties } from 'react';
import { useDashboardStore } from '../../lib/store';
import { CheckSquare, ChevronDown, ChevronRight, Columns2, Loader2, MoreVertical, Square, Star, X } from 'lucide-react';
import { useConfirm } from '../DialogProvider';
import { useNow } from '../../hooks/useNow';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import type { Conversation } from './conversation-types';
import type { ThreadRow } from './conversation-thread';
import type { ConversationMutations } from './useConversationMutations';
import type { RegisteredProject } from './UnknownProjectState';
import { NO_PROJECT_KEY } from './projectsData';
import { ProjectMark } from '../frame/ProjectMark';
import { currentPlatform } from '../../lib/shortcuts/keys';
import { CONVERSATION_DRAG_TYPE, useConversationDragStore } from '../Stage/conversationDragStore';
import { isPageScroll } from '../shared/ContextMenu';
import { chipMachineLabel, isOfflineLinked } from './LinkedConversationRow';
import { isLinkedConversation } from '../../lib/linkedConversation';
import { useMoneyFormat } from '../../lib/displayCurrency';
import styles from './styles/command-deck.module.css';
import css from './styles/conversation-thread.module.css';
import { localSession, useConnectionBreak } from '../../lib/useConnectionBreak';
import { useHeldSession } from '../../lib/useUsageLimitHoldEntry';
import { ConversationStatusSlot } from './ConversationStatusSlot';
import { ConversationRowMenu } from './ConversationRowMenu';
import { ConversationRowContent } from './ConversationRowContent';
import { conversationRowName } from './conversationRowName';
import { detailsHoverEnd, detailsHoverStart, toggleDetailsCard } from './ConversationDetailsCard';
import { resolveConversationStatus } from './conversationStatus';

// WorkingSpinner moved to ConversationStatusSlot.tsx (PAN-6564); re-exported for existing importers.
export { WorkingSpinner } from './ConversationStatusSlot';

// ─── ConversationRow ─────────────────────────────────────────────────────────

/**
 * PAN-7110 WI-7: one row of the conversation tree, drawn from its ThreadRow
 * (conversation-thread.ts). The row is a `treeitem`; its text comes from
 * ConversationRowContent, and Settle, Stop, Favorite, Beside and the menu
 * float in a hover group over the title's right end (D-15).
 */
interface ConversationRowProps {
  row: ThreadRow<Conversation>;
  isSelected: boolean;
  onSelect: (name: string) => void;
  /** PAN-4639 D14: when present, the row's click goes here instead of onSelect
   *  (multi-select handling by the list); child rows and other callers keep onSelect. */
  onRowClick?: (event: React.MouseEvent | React.KeyboardEvent, name: string) => void;
  /** PAN-4639 D14: part of the current multi-selection (top-level rows only). */
  isMultiSelected?: boolean;
  /** Opens or closes a member (its chevron and summary button). */
  onToggle?: (row: ThreadRow<Conversation>) => void;
  /** PAN-7110 WI-11: a selection exists, so this root shows its checkbox. */
  picking?: boolean;
  /** PAN-7110 WI-11: toggle this root in the selection (the checkbox and the Select menu item). Roots only. */
  onPick?: (name: string) => void;
  mutations: ConversationMutations;
  /** Registered projects for the Move submenu (PAN-1577). Fetched once by the
   * list/container rather than per-row to avoid a duplicate request per row. */
  registeredProjects?: readonly RegisteredProject[];
  /** PAN-5343 H-D3: the row's project mark in the All projects list (NO_PROJECT_KEY renders muted). */
  markProjectKey?: string;
  markName?: string;
  /** PAN-5343 H-D18: the 1-based split leaf showing this conversation, when the deck is split. */
  paneSlot?: number;
  /** PAN-5343 H-D5: open this conversation beside the panes on screen (the Beside control and menu item). */
  onOpenBeside?: (name: string) => void;
  /** PAN-5343 H-D5: switch to the conversation's own project deck (menu item). */
  onOpenInProject?: (name: string) => void;
  /** PAN-5343 H-D8: the conversation's own project deck; when set, the row drags onto a pane. */
  dragDeckKey?: string;
}

export function ConversationRow({
  row,
  isSelected,
  onSelect,
  onRowClick,
  isMultiSelected = false,
  onToggle,
  picking = false,
  onPick,
  mutations,
  registeredProjects = [],
  markProjectKey,
  markName,
  paneSlot,
  onOpenBeside,
  onOpenInProject,
  dragDeckKey,
}: ConversationRowProps) {
  const conv = row.conv;
  const [copiedId, setCopiedId] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);
  const draftTitleRef = useRef('');
  const committingRef = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // Which control opened the overflow menu: the kebab (click/keyboard) or the
  // row itself (right-click). Focus returns to the actual opener.
  const menuOpenerRef = useRef<'row' | 'kebab'>('kebab');
  const [moveSubmenuOpen, setMoveSubmenuOpen] = useState(false);
  const confirm = useConfirm();
  const now = useNow(60_000);
  const { display } = useMoneyFormat();
  const limitEntry = useHeldSession(conv.tmuxSession); // PAN-6057: published by the hold poll; no request per row
  const connectionBreak = useConnectionBreak(localSession(conv));

  const openMenu = useCallback((e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    menuOpenerRef.current = 'kebab';
    const rect = menuBtnRef.current?.getBoundingClientRect();
    if (rect) {
      // Right-align the menu under the trigger; clamp to the viewport.
      setMenuPos({ top: rect.bottom + 4, left: Math.max(8, rect.right - 220) });
    }
    setMenuOpen(true);
  }, []);

  // Close the menu on Escape, page scroll, or resize — a portaled menu can't
  // track its trigger when the page moves, so dismiss rather than float orphaned.
  useEffect(() => {
    if (!menuOpen) { setMoveSubmenuOpen(false); return; }
    const dismiss = () => setMenuOpen(false);
    const onScroll = (e: Event) => { if (isPageScroll(e)) setMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [menuOpen]);

  const archivePending = mutations.isArchivePending(conv.name);
  const stopPending = mutations.isStopPending(conv.name);
  // PAN-4626: archive wins — it ends the session too.
  const leavingKind: 'archive' | 'stop' | null = archivePending ? 'archive' : stopPending ? 'stop' : null;
  const isCompacting = useDashboardStore((s) => s.conversationsCompactingByName?.[conv.name] ?? false);
  const isAwaitingPermission = useDashboardStore((s) => s.conversationsAwaitingPermissionByName?.[conv.name] ?? false);
  const requestAskUserQuestionReopen = useAskUserQuestionUiStore((s) => s.requestReopen);

  /** A top-level row: settle, multi-select, drag and the triage menu items are roots only. */
  const isRoot = row.kind === 'member' && row.level === 1;
  const isChild = row.kind !== 'member';
  const iconSize = isChild ? 10 : 11;
  const title = conv.title ?? conv.name;

  // PAN-4639 WI-7: settling never calls stop or archive — the session keeps running.
  const toggleSettle = useCallback(() => {
    const settled = Boolean(conv.settledAt);
    mutations.triage({
      updates: [{ name: conv.name, settled: !settled }],
      label: settled ? `Moved "${conv.title ?? conv.name}" to Inbox` : `Settled "${conv.title ?? conv.name}"`,
    });
  }, [conv.settledAt, conv.name, conv.title, mutations]);

  const beginRename = useCallback(() => {
    committingRef.current = false;
    const initial = conv.title ?? conv.name;
    draftTitleRef.current = initial;
    setEditingName(true);
    setDraftTitle(initial);
    setTimeout(() => {
      editInputRef.current?.select();
    }, 0);
  }, [conv.title, conv.name]);

  const commitRename = useCallback(() => {
    if (committingRef.current) return;
    committingRef.current = true;
    const trimmed = draftTitleRef.current.trim();
    setEditingName(false);
    if (trimmed && trimmed !== (conv.title ?? conv.name)) {
      mutations.rename({ name: conv.name, title: trimmed });
    }
  }, [mutations, conv.name, conv.title]);

  const cancelEditing = useCallback(() => {
    setEditingName(false);
    setDraftTitle('');
  }, []);

  const handleCopyLink = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const url = `${window.location.origin}/conv/${conv.id}`;
    void navigator.clipboard.writeText(url).then(() => {
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 2000);
    });
  }, [conv.id]);

  const openHandoffDoc = useCallback((e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    window.open(`/api/conversations/${encodeURIComponent(conv.name)}/handoff-doc`, '_blank', 'noopener,noreferrer');
  }, [conv.name]);

  const openHandoffTarget = useCallback((e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    if (conv.handoffTargetConvId) {
      window.location.href = `/conv/${conv.handoffTargetConvId}`;
    }
  }, [conv.handoffTargetConvId]);

  const handleArchiveClick = useCallback(async () => {
    if (mutations.isArchivePending(conv.name)) return;
    // PAN-4918 D-13: a linked row is archived on the machine that runs it; favorited rows are never linked.
    const machine = isLinkedConversation(conv) ? chipMachineLabel(conv.machineLabel ?? 'another machine') : null;
    const ok = await confirm({
      title: machine ? `Archive conversation on ${machine}` : conv.isFavorited ? 'Archive favorited conversation' : 'Archive conversation',
      message: machine
        ? `Archive "${conv.title ?? conv.name}" on ${machine}? This ends the session on ${machine} and moves it to that machine's archive.`
        : conv.isFavorited
        ? `"${conv.title ?? conv.name}" is favorited.\n\nArchiving will remove the favorite, end the session, and move it to the archive.`
        : `Archive "${conv.title ?? conv.name}"? This ends the session and moves it to the archive.`,
      confirmLabel: 'Archive',
      cancelLabel: 'Cancel',
      variant: 'destructive',
    });
    if (ok) mutations.archive(conv.name);
  }, [conv, confirm, mutations]);

  const offlineLinked = isOfflineLinked(conv); // PAN-4650: muted title, hollow dot, offline metadata
  const status = resolveConversationStatus({
    ...conv,
    isAwaitingPermission,
    isCompacting,
    usageLimited: limitEntry !== null,
    connectionBreak: connectionBreak && connectionBreakText(connectionBreak),
    offlineLinked,
    nowMs: now.getTime(),
  });

  const toggle = row.expanded !== null && onToggle ? () => onToggle(row) : undefined;
  const activate = (event: React.MouseEvent | React.KeyboardEvent) => {
    if (leavingKind) return;
    if (onRowClick) onRowClick(event, conv.name);
    else onSelect(conv.name);
  };
  const rowClass = [
    css.row,
    isChild ? css.child : '',
    row.kind === 'branch' ? css.branch : '',
    row.lineUp ? css.lineUp : '',
    row.lineDown ? css.lineDown : '',
    isChild && row.spine ? css.spine : '',
    row.barEnd ? css.barEnd : '',
    isSelected ? css.selected : '',
    isMultiSelected ? css.multi : '',
    leavingKind ? styles.conversationRowLeaving : '',
  ].filter(Boolean).join(' ');

  return (
    <>
    <div
      ref={rowRef}
      role="treeitem"
      tabIndex={0}
      aria-level={row.level}
      aria-expanded={row.expanded ?? undefined}
      aria-selected={isSelected || isMultiSelected}
      aria-label={conversationRowName(row, status, leavingKind)}
      data-conversation-name={conv.name}
      data-row-kind={row.kind}
      className={rowClass}
      style={{ '--indent': row.indent } as CSSProperties}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e); }
        // PAN-7110 WI-9: `i` opens or closes the details card.
        if (e.key === 'i' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); toggleDetailsCard(conv.name, rowRef.current); }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (leavingKind) return;
        e.currentTarget.focus();
        menuOpenerRef.current = 'row';
        setMenuPos({
          top: Math.max(8, Math.min(e.clientY, window.innerHeight - 320)),
          left: Math.max(8, Math.min(e.clientX, window.innerWidth - 230)),
        });
        setMenuOpen(true);
      }}
      draggable={dragDeckKey ? true : undefined}
      onDragStart={dragDeckKey ? (e) => {
        e.dataTransfer.setData(CONVERSATION_DRAG_TYPE, conv.name);
        e.dataTransfer.effectAllowed = 'copyMove';
        useConversationDragStore.getState().start({ name: conv.name, deckKey: dragDeckKey });
      } : undefined}
      onDragEnd={dragDeckKey ? () => useConversationDragStore.getState().end() : undefined}
      aria-busy={leavingKind ? true : undefined}
    >
      {isChild && <i className={css.bar} aria-hidden="true" />}
      {picking && onPick && (
        <button
          type="button"
          role="checkbox"
          aria-checked={isMultiSelected}
          className={css.pick}
          aria-label={`Select ${title}`}
          onClick={(e) => { e.stopPropagation(); onPick(conv.name); }}
        >
          {isMultiSelected ? <CheckSquare size={13} /> : <Square size={13} />}
        </button>
      )}
      {!isChild && (
        // A mouse target only: the keyboard uses the summary button and the arrow keys.
        <span
          className={css.chevron}
          aria-hidden="true"
          tabIndex={-1}
          data-testid="conversation-chevron"
          onClick={toggle ? (e) => { e.stopPropagation(); toggle(); } : undefined}
        >
          {row.expanded === null ? null : row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      )}
      <span className={css.mark}>
        <ConversationStatusSlot
          conv={conv}
          status={status}
          limitEntry={limitEntry}
          variant={isChild ? 'thread-small' : 'thread'}
          onReopenInput={requestAskUserQuestionReopen}
          onSelect={onSelect}
        />
      </span>
      <ConversationRowContent
        row={row}
        status={status}
        now={now}
        display={display}
        leaving={leavingKind}
        titleClassName={mutations.isRetitlePending(conv.name) ? styles.titleRegenerating : undefined}
        titleSlot={editingName ? (
          <input
            ref={editInputRef}
            className={styles.conversationNameInput}
            value={draftTitle}
            onChange={e => { setDraftTitle(e.target.value); draftTitleRef.current = e.target.value; }}
            onClick={e => e.stopPropagation()}
            onKeyDown={e => {
              e.stopPropagation();
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') cancelEditing();
            }}
            onBlur={() => commitRename()}
            aria-label={`Rename ${conv.name}`}
          />
        ) : undefined}
        projectMark={markProjectKey ? (
          <ProjectMark size="sm" name={markName ?? markProjectKey} projectKey={markProjectKey} noProject={markProjectKey === NO_PROJECT_KEY} />
        ) : undefined}
        paneSlot={paneSlot !== undefined ? (
          <span
            className="shrink-0 rounded border border-border px-1 font-mono-ui text-[10px] leading-4 text-muted-foreground"
            title={`Shown in pane ${paneSlot}`}
            data-testid="conversation-pane-slot"
          >
            {paneSlot}
          </span>
        ) : undefined}
        onOpenSource={(event) => {
          // A source in this group is in the list: select it in place. An orphan's source is not.
          if (row.parentName && (isChild || row.level > 1)) {
            event.preventDefault();
            onSelect(row.parentName);
          }
        }}
        onToggle={toggle}
        onTitleHover={(resting) => (resting ? detailsHoverStart(conv.name, rowRef.current) : detailsHoverEnd())}
      />

      {/* D-15: the hover group floats over the title's right end, so the text never moves on hover. */}
      {!editingName && (
        <span
          className={`${css.acts} ${menuOpen ? css.actsOpen : ''}`}
          data-testid="conversation-actions"
        >
          {/* Settle (PAN-4639 WI-7): top-level rows only. The session is not stopped. */}
          {isRoot && (
            <button
              type="button"
              role="checkbox"
              aria-checked={Boolean(conv.settledAt)}
              className={css.wide}
              aria-label={conv.settledAt ? `Unsettle ${title}` : `Settle ${title}`}
              title={conv.settledAt ? 'Move to Inbox' : 'Settle'}
              onClick={(e) => { e.stopPropagation(); toggleSettle(); }}
            >
              {conv.settledAt ? <CheckSquare size={iconSize} /> : <Square size={iconSize} />}
            </button>
          )}
          {conv.sessionAlive && (stopPending ? (
            <span aria-disabled="true" aria-label={`Stopping agent for ${conv.name}`} title="Stopping…">
              <Loader2 size={iconSize} className={styles.conversationLeavingSpinner} />
            </span>
          ) : (
            <button
              type="button"
              onClick={e => { e.stopPropagation(); mutations.stop(conv.name); }}
              title="Stop agent"
              aria-label={`Stop agent for ${conv.name}`}
            >
              <X size={iconSize} />
            </button>
          ))}
          <button
            type="button"
            className={`${css.wide} ${conv.isFavorited ? css.on : ''}`}
            onClick={e => {
              e.stopPropagation();
              mutations.toggleFavorite({ name: conv.name, favorited: !!conv.isFavorited });
            }}
            title={conv.isFavorited ? 'Remove from favorites' : 'Add to favorites'}
            aria-label={conv.isFavorited ? `Unfavorite ${title}` : `Favorite ${title}`}
            aria-pressed={!!conv.isFavorited}
          >
            <Star size={iconSize} style={{ fill: conv.isFavorited ? 'currentColor' : 'none' }} />
          </button>
          {/* PAN-5343 H-D5: open beside the panes on screen. */}
          {onOpenBeside && (
            <button
              type="button"
              className={css.wide}
              onClick={(e) => { e.stopPropagation(); onOpenBeside(conv.name); }}
              title={`Open beside (${currentPlatform() === 'mac' ? '⌘' : 'Ctrl'}+Click)`}
              aria-label="Open beside"
            >
              <Columns2 size={iconSize} />
            </button>
          )}
          <button
            ref={menuBtnRef}
            type="button"
            className={css.kebab}
            onClick={openMenu}
            title="More actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`More actions for ${title}`}
          >
            <MoreVertical size={iconSize} />
          </button>
        </span>
      )}
    </div>

    {/* Overflow menu — portaled to body so it doesn't clip against the scrolling conversation list. */}
    {menuOpen && menuPos && (
      <ConversationRowMenu
        conv={conv}
        mutations={mutations}
        registeredProjects={registeredProjects}
        isNested={!isRoot}
        menuPos={menuPos}
        returnFocusRef={menuOpenerRef.current === 'row' ? rowRef : menuBtnRef}
        onClose={() => setMenuOpen(false)}
        moveSubmenuOpen={moveSubmenuOpen}
        onMoveSubmenuOpenChange={setMoveSubmenuOpen}
        onOpenBeside={onOpenBeside}
        onOpenInProject={onOpenInProject}
        onCopyLink={handleCopyLink}
        copied={copiedId}
        onArchive={handleArchiveClick}
        archivePending={archivePending}
        onRename={beginRename}
        onOpenHandoffDoc={openHandoffDoc}
        onOpenHandoffTarget={openHandoffTarget}
        onShowDetails={() => toggleDetailsCard(conv.name, rowRef.current)}
        onPick={isRoot && onPick && !isMultiSelected ? () => onPick(conv.name) : undefined}
      />
    )}
    </>
  );
}
