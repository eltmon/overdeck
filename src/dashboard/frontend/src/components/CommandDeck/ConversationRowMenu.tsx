/**
 * PAN-7110 WI-2: the overflow menu of one conversation row, moved out of
 * ConversationRow unchanged. The row owns the open state and its position;
 * every item, its order and its conditions are as they were.
 */
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Archive, Check, Columns2, Info, SquareCheck, Star, X, Copy, ExternalLink, FileText, FolderInput, GitBranchPlus, Loader2, Mail, MailOpen, MonitorSmartphone, Pencil, Share2, Sparkles } from 'lucide-react';
import { continueTargetOf, openContinueOnDevice } from '../chat/continueOnDevice/continueOnDeviceStore';
import { ScheduleMenuItem } from '../chat/ConversationScheduleDialog';
import { LinkIssueMenuItem } from '../chat/LinkIssueDialog';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';
import type { Conversation } from './conversation-types';
import { LinkedRowMenuItems } from './LinkedConversationRow';
import { resolveEffectiveProjectKey } from './projectsData';
import { PullRequestMenuItems } from './PullRequestMenuItems';
import { TriageMenuItems } from './TriageMenuItems';
import type { RegisteredProject } from './UnknownProjectState';
import type { ConversationMutations } from './useConversationMutations';
import { VaultRowSyncMenuItem } from './VaultRowSyncMenuItem';
import styles from './styles/command-deck.module.css';

export interface ConversationRowMenuProps {
  conv: Conversation;
  mutations: ConversationMutations;
  registeredProjects: readonly RegisteredProject[];
  isNested: boolean;
  menuPos: { top: number; left: number };
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  moveSubmenuOpen: boolean;
  onMoveSubmenuOpenChange: (open: boolean) => void;
  onOpenBeside?: (name: string) => void;
  onOpenInProject?: (name: string) => void;
  onCopyLink: (e: React.MouseEvent) => void;
  copied: boolean;
  onArchive: () => Promise<void>;
  archivePending: boolean;
  onRename: () => void;
  onOpenHandoffDoc: (e: React.MouseEvent) => void;
  onOpenHandoffTarget: (e: React.MouseEvent) => void;
  /** PAN-7110 WI-9: open the details card, pinned. */
  onShowDetails?: () => void;
  /** PAN-7110 WI-11: add this root to the selection (the Select item, after Snooze). */
  onPick?: () => void;
}

export function ConversationRowMenu({
  conv,
  mutations,
  registeredProjects,
  isNested,
  menuPos,
  returnFocusRef,
  onClose,
  moveSubmenuOpen,
  onMoveSubmenuOpenChange,
  onOpenBeside,
  onOpenInProject,
  onCopyLink,
  copied,
  onArchive,
  archivePending,
  onRename,
  onOpenHandoffDoc,
  onOpenHandoffTarget,
  onShowDetails,
  onPick,
}: ConversationRowMenuProps) {
  const canBeMarked = (conv.origin ?? 'local') === 'local' && !conv.laneKey && !conv.criticOfConversationId;
  return createPortal(
    <>
      <MenuOverlay onClick={onClose} />
      <MenuSurface
        aria-label={`Actions for ${conv.title ?? conv.name}`}
        onClose={onClose}
        returnFocusRef={returnFocusRef}
        className="fixed z-[1000] min-w-[220px]"
        style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, right: 'auto' }}
      >
        {onShowDetails && conv.origin !== 'linked' && (
          <MenuItemButton onClick={(e) => { e.stopPropagation(); onClose(); onShowDetails(); }}>
            <Info size={14} />
            Full name and details
          </MenuItemButton>
        )}
        {onOpenBeside && (
          <MenuItemButton onClick={(e) => { e.stopPropagation(); onClose(); onOpenBeside(conv.name); }}>
            <Columns2 size={14} />
            Open beside
          </MenuItemButton>
        )}
        {onOpenInProject && (
          <MenuItemButton onClick={(e) => { e.stopPropagation(); onClose(); onOpenInProject(conv.name); }}>
            <FolderInput size={14} />
            Open in its project
          </MenuItemButton>
        )}
        {(onOpenBeside || onOpenInProject) && <MenuSeparator />}
        {conv.origin === 'linked' ? <LinkedRowMenuItems conv={conv} onCopyLink={onCopyLink} onClose={onClose} onArchive={() => { onClose(); void onArchive(); }} archivePending={archivePending} /> : <>
        {conv.parentConversationId != null && !conv.laneKey && conv.origin !== 'vault' && !conv.releasedTo && (
          <MenuItemButton
            disabled={mutations.isDetachPending(conv.name)}
            onClick={() => { onClose(); mutations.detach(conv.name); }}
          >
            <FolderInput size={14} />Move to main list
          </MenuItemButton>
        )}
        {(conv.directSuccessorCount ?? 0) > 0 && conv.origin !== 'vault' && !conv.releasedTo && (
          <MenuItemButton
            aria-description="Move direct successors, including archived conversations, to the main list."
            disabled={mutations.isDetachPending(conv.name)}
            onClick={() => { onClose(); mutations.detach(conv.name, 'detach-successors'); }}
          >
            <FolderInput size={14} />Detach all successors
          </MenuItemButton>
        )}
        <MenuItemButton
          onClick={() => { onRename(); onClose(); }}
        >
          <Pencil size={14} />
          Rename
        </MenuItemButton>
        <MenuItemButton
          onClick={() => { mutations.retitle(conv.name); onClose(); }}
          disabled={mutations.isRetitlePending(conv.name)}
        >
          {mutations.isRetitlePending(conv.name)
            ? <Loader2 size={14} className={styles.conversationWorkingSpinner} />
            : <Sparkles size={14} />}
          Regenerate title
        </MenuItemButton>
        {registeredProjects.length > 0 && (
          <span style={{ position: 'relative', display: 'block' }}>
            <MenuItemButton
              aria-haspopup="menu"
              aria-expanded={moveSubmenuOpen}
              onClick={() => onMoveSubmenuOpenChange(!moveSubmenuOpen)}
            >
              <FolderInput size={14} />
              Move
            </MenuItemButton>
            {moveSubmenuOpen && (
              <>
                <MenuOverlay onClick={() => onMoveSubmenuOpenChange(false)} />
                <MenuSurface
                  aria-label="Move conversation"
                  onClose={() => onMoveSubmenuOpenChange(false)}
                  className="absolute left-full top-0 z-[1001] ml-1 min-w-[180px]"
                >
                  {registeredProjects.map((project) => {
                    const isCurrent = resolveEffectiveProjectKey(conv, registeredProjects) === project.key;
                    const projectName = project.name ?? project.key;
                    return (
                      <MenuItemButton
                        key={project.key}
                        disabled={isCurrent}
                        onClick={() => {
                          if (isCurrent) return;
                          mutations.move({ name: conv.name, projectKey: project.key, projectName });
                          onMoveSubmenuOpenChange(false);
                          onClose();
                        }}
                      >
                        {projectName}
                        {isCurrent && <Check size={14} className="ml-auto text-primary" />}
                      </MenuItemButton>
                    );
                  })}
                </MenuSurface>
              </>
            )}
          </span>
        )}
        {!isNested && <TriageMenuItems conversation={conv} mutations={mutations} onClose={onClose} />}
        {!isNested && onPick && (
          <MenuItemButton onClick={() => { onClose(); onPick(); }}>
            <SquareCheck size={14} />
            Select
          </MenuItemButton>
        )}
        {/* PAN-7135: linked rows have their own menu above. */}
        {canBeMarked && !conv.unread && (conv.newAnswerCount ?? 0) > 0 && (
          // PAN-7670: opening a conversation makes it read, but its answers stay new until they were on screen.
          <MenuItemButton onClick={() => { onClose(); mutations.setUnread({ name: conv.name, unread: false }); }}>
            <MailOpen size={14} />
            Mark as read
          </MenuItemButton>
        )}
        {canBeMarked && (
          <MenuItemButton onClick={() => { onClose(); mutations.setUnread({ name: conv.name, unread: !conv.unread }); }}>
            {conv.unread ? <MailOpen size={14} /> : <Mail size={14} />}
            {conv.unread ? 'Mark as read' : 'Mark as unread'}
          </MenuItemButton>
        )}
        {/* PAN-7110: at 245 px or less, and on touch screens, the hover group hides Favorite and Stop; the menu keeps them. */}
        <MenuItemButton onClick={() => { onClose(); mutations.toggleFavorite({ name: conv.name, favorited: !!conv.isFavorited }); }}>
          <Star size={14} />
          {conv.isFavorited ? 'Remove from favorites' : 'Add to favorites'}
        </MenuItemButton>
        {conv.sessionAlive && (
          <MenuItemButton disabled={mutations.isStopPending(conv.name)} onClick={() => { onClose(); mutations.stop(conv.name); }}>
            <X size={14} />
            Stop agent
          </MenuItemButton>
        )}
        <PullRequestMenuItems conversation={conv} mutations={mutations} onClose={onClose} />
        <ScheduleMenuItem conversation={conv} onClose={onClose} />
        <LinkIssueMenuItem conversation={conv} onClose={onClose} />
        {conv.claudeSessionId && !conv.forkStatus && (
          <MenuItemButton
            onClick={() => { mutations.openForkModal(conv, { mode: 'handoff' }); onClose(); }}
          >
            <Share2 size={14} />
            Hand off to new conversation
          </MenuItemButton>
        )}
        {conv.claudeSessionId && !conv.forkStatus && (
          <MenuItemButton
            onClick={() => { mutations.openForkModal(conv); onClose(); }}
          >
            <GitBranchPlus size={14} />
            Create summary fork
          </MenuItemButton>
        )}
        {conv.handoffDocPath && (
          <MenuItemButton
            onClick={(e) => { onOpenHandoffDoc(e); onClose(); }}
          >
            <FileText size={14} />
            Open handoff doc
          </MenuItemButton>
        )}
        {conv.handoffTargetConvId && (
          <MenuItemButton
            onClick={(e) => { onOpenHandoffTarget(e); onClose(); }}
          >
            <ExternalLink size={14} />
            Open handoff target
          </MenuItemButton>
        )}
        <MenuSeparator />
        {conv.origin === 'vault' && <VaultRowSyncMenuItem onDone={onClose} />}
        {conv.origin !== 'vault' && (
          <MenuItemButton onClick={(e) => { e.stopPropagation(); openContinueOnDevice(continueTargetOf(conv)); onClose(); }}>
            <MonitorSmartphone size={14} />
            Continue on another device
          </MenuItemButton>
        )}
        <MenuItemButton
          onClick={(e) => { onCopyLink(e); onClose(); }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          Copy link
        </MenuItemButton>
        <MenuSeparator />
        <MenuItemButton
          destructive
          disabled={archivePending}
          onClick={() => { onClose(); void onArchive(); }}
        >
          {archivePending ? <Loader2 size={14} className={styles.conversationWorkingSpinner} /> : <Archive size={14} />}
          {archivePending ? 'Archiving…' : 'Archive'}
        </MenuItemButton>
        </>}
      </MenuSurface>
    </>,
    document.body,
  );
}
