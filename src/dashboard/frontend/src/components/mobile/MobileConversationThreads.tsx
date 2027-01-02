/**
 * PAN-7110 WI-12 (FR-11, D-17): one project section of the phone list drawn
 * as threads, with the desktop's layout (conversation-thread.ts), open state,
 * archived read and row content at phone density. A row opens its
 * conversation on tap; a member's chevron and summary open or close it. The
 * phone keeps no row menu, so a row has no ⋮ and no long press.
 */
import type { CSSProperties } from 'react';
import { connectionBreakText } from '@overdeck/contracts';
import { Archive, ChevronDown, ChevronRight } from 'lucide-react';
import type { Conversation } from '../CommandDeck/conversation-types';
import { buildConversationTree } from '../CommandDeck/conversation-tree';
import { layoutThread, type ArchivedChildren, type ThreadRow } from '../CommandDeck/conversation-thread';
import { ConversationRowContent } from '../CommandDeck/ConversationRowContent';
import { conversationRowName } from '../CommandDeck/conversationRowName';
import { ConversationStatusSlot } from '../CommandDeck/ConversationStatusSlot';
import { resolveConversationStatus } from '../CommandDeck/conversationStatus';
import { isOfflineLinked } from '../CommandDeck/LinkedConversationRow';
import type { ThreadOpenState } from '../CommandDeck/useThreadOpenState';
import { conversationRouteKey } from '../../lib/linkedConversation';
import { localSession, useConnectionBreaks } from '../../lib/useConnectionBreak';
import css from '../CommandDeck/styles/conversation-thread.module.css';

export interface MobileConversationThreadsProps {
  /** The section's rows, newest first. */
  rows: readonly Conversation[];
  openState: ThreadOpenState;
  archivedChildren: ReadonlyMap<string, ArchivedChildren<Conversation>>;
  onRetryArchived: (parentName: string) => void;
  onOpen: (routeKey: string) => void;
  now: Date;
  label: string;
  listId: string;
}

function rowClass(row: ThreadRow<Conversation>): string {
  const child = row.kind !== 'member';
  return [
    css.row,
    css.phone,
    child ? css.child : '',
    row.kind === 'archive-line' ? css.phoneArchiveLine : '',
    row.lineUp ? css.lineUp : '',
    row.lineDown ? css.lineDown : '',
    child && row.spine ? css.spine : '',
    row.barEnd ? css.barEnd : '',
  ].filter(Boolean).join(' ');
}

export function MobileConversationThreads({ rows, openState, archivedChildren, onRetryArchived, onOpen, now, label, listId }: MobileConversationThreadsProps) {
  const breaks = useConnectionBreaks();
  const threadRows = buildConversationTree([...rows]).flatMap((node) => layoutThread(node, {
    isOpen: openState.isOpen,
    selectedName: null,
    showArchived: true,
    archivedOpen: openState.archivedOpen,
    archivedChildren,
  }));
  return (
    <div id={listId} role="tree" aria-label={label} className={css.rowsContainer}>
      {threadRows.map((row) => {
        const style = { '--indent': row.indent } as CSSProperties;
        const family = `${row.familyStart ? css.familyStart : ''} ${row.familyEnd ? css.familyEnd : ''}`;
        if (row.kind === 'archive-line') {
          return (
            <div key={row.key} role="presentation" className={family}>
              <button
                type="button"
                role="treeitem"
                aria-level={row.level}
                aria-expanded={row.expanded ?? false}
                aria-selected={false}
                data-row-kind="archive-line"
                className={rowClass(row)}
                style={style}
                onClick={() => openState.toggleArchived(row.conv.name)}
              >
                <i className={css.bar} aria-hidden="true" />
                <span className={css.chevron} aria-hidden="true">{row.expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
                <span className={`${css.main} ${css.muted}`}>
                  <span className={css.summary}>{`${row.archivedCount} archived ${row.archivedCount === 1 ? 'conversation' : 'conversations'}`}</span>
                </span>
              </button>
            </div>
          );
        }
        if (row.kind === 'archive-state') {
          const failed = archivedChildren.get(row.conv.name)?.state === 'error';
          return (
            <div key={row.key} role="presentation" className={family}>
              <div role="treeitem" aria-level={row.level} aria-selected={false} data-row-kind="archive-state" className={rowClass(row)} style={style}>
                <i className={css.bar} aria-hidden="true" />
                <span className={`${css.main} ${css.note}`} role="status">
                  {failed ? (
                    <span>
                      Couldn’t load archived conversations.{' '}
                      <button type="button" className={`${css.summary} min-h-touch min-w-touch`} onClick={() => onRetryArchived(row.conv.name)}>Retry</button>
                    </span>
                  ) : <span>Loading archived conversations…</span>}
                </span>
              </div>
            </div>
          );
        }
        const conv = row.conv;
        const broken = breaks.get(localSession(conv) ?? '');
        const status = resolveConversationStatus({
          ...conv, isAwaitingPermission: false, isCompacting: false, usageLimited: false,
          connectionBreak: broken ? connectionBreakText(broken) : null,
          offlineLinked: isOfflineLinked(conv), nowMs: now.getTime(),
        });
        const toggle = row.expanded !== null ? () => openState.toggle(conv.name, row.expanded === true) : undefined;
        return (
          <div key={row.key} role="presentation" className={family}>
            <div
              role="treeitem"
              tabIndex={0}
              aria-level={row.level}
              aria-expanded={row.expanded ?? undefined}
              aria-selected={false}
              aria-label={conversationRowName(row, status)}
              data-conversation-name={conv.name}
              data-row-kind={row.kind}
              className={rowClass(row)}
              style={style}
              onClick={() => onOpen(conversationRouteKey(conv))}
              onKeyDown={(event) => {
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  onOpen(conversationRouteKey(conv));
                }
              }}
            >
              {row.kind !== 'member' && <i className={css.bar} aria-hidden="true" />}
              {row.kind === 'member' && (toggle ? (
                // A touch target only when the summary button is there for assistive tech and the keyboard;
                // a member with only archived children has no summary, so its chevron is the toggle.
                <button
                  type="button"
                  className={`${css.chevron} ${css.phoneChevron}`}
                  aria-hidden={row.summary ? true : undefined}
                  tabIndex={row.summary ? -1 : 0}
                  aria-label={row.summary ? undefined : `${row.expanded ? 'Hide' : 'Show'} ${row.archivedCount} archived ${row.archivedCount === 1 ? 'conversation' : 'conversations'} of ${conv.title?.trim() || conv.name}`}
                  aria-expanded={row.summary ? undefined : row.expanded === true}
                  data-testid="conversation-chevron"
                  onClick={(event) => { event.stopPropagation(); toggle(); }}
                >
                  {row.expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
              ) : <span className={css.chevron} aria-hidden="true" />)}
              <span className={css.mark}>
                {row.kind === 'archived' ? (
                  <>
                    <Archive size={12} aria-hidden="true" data-testid="archived-mark" />
                    <span className="sr-only">Archived</span>
                  </>
                ) : (
                  // No button on the phone: a 14 px target is too small, and the row's own tap opens the conversation, where the question waits.
                  <ConversationStatusSlot conv={conv} status={status} limitEntry={null} variant={row.kind === 'member' ? 'thread' : 'thread-small'}
                    interactive={false} onReopenInput={() => onOpen(conversationRouteKey(conv))} onSelect={() => onOpen(conversationRouteKey(conv))} />
                )}
              </span>
              <ConversationRowContent
                row={row}
                status={status}
                now={now}
                density="phone"
                onToggle={toggle}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
