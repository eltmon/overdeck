/**
 * PAN-7110 WI-7, WI-8: the list's wrapper of one ThreadRow. It carries the
 * row's section and family padding, and draws a ConversationRow, or for the
 * archived kinds the archived line, an archived row, or the line's loading or
 * error row.
 *
 * ConversationList wraps it as `memo(ConversationThreadRowImpl,
 * threadRowPropsEqual)`. The comparison is shallow over every key of `row`
 * and of the other props, never a hand-written field list: a forgotten field
 * would leave a stale line after a poll. The archived handlers reach only the
 * row kind that uses them, so a new handler identity never re-renders the rest.
 */
import { useRef, type ComponentProps, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Archive, ChevronDown, ChevronRight } from 'lucide-react';
import type { Conversation } from './conversation-types';
import type { ThreadRow } from './conversation-thread';
import type { ConversationSectionId } from './conversation-triage';
import { ConversationRow } from './ConversationRow';
import { ConversationRowContent } from './ConversationRowContent';
import { conversationRowName } from './conversationRowName';
import { resolveConversationStatus } from './conversationStatus';
import { useNow } from '../../hooks/useNow';
import { detailsHoverEnd, detailsHoverStart, toggleDetailsCard } from './ConversationDetailsCard';
import css from './styles/conversation-thread.module.css';

type RowProps = ComponentProps<typeof ConversationRow>;

export interface ConversationThreadRowProps extends Omit<RowProps, 'row' | 'onSelect'> {
  row: ThreadRow<Conversation>;
  /** PAN-4639: which section the row's group renders in (D6). */
  section: ConversationSectionId;
  onSelectConversation: (name: string) => void;
  /** Archived line only: open or close it. */
  onToggleArchived?: (parentName: string) => void;
  /** Archive-state row only: read the archived children again. */
  onRetryArchived?: (parentName: string) => void;
  /** Archived rows only. Without it, a click goes to /conv/<id>. */
  onOpenArchived?: (conv: Conversation) => void;
}

const childClasses = (row: ThreadRow<Conversation>) => [
  css.row,
  css.child,
  row.spine ? css.spine : '',
  row.barEnd ? css.barEnd : '',
].filter(Boolean).join(' ');

const onActivateKey = (action: () => void) => (event: ReactKeyboardEvent) => {
  if (event.target !== event.currentTarget) return;
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action(); }
};

function ArchiveLine({ row, onToggle }: { row: ThreadRow<Conversation>; onToggle?: (name: string) => void }) {
  const toggle = () => onToggle?.(row.conv.name);
  const label = `${row.archivedCount} archived ${row.archivedCount === 1 ? 'conversation' : 'conversations'}`;
  return (
    <div
      role="treeitem"
      tabIndex={0}
      aria-level={row.level}
      aria-expanded={row.expanded ?? false}
      aria-selected={false}
      data-row-kind="archive-line"
      data-archive-parent={row.conv.name}
      className={childClasses(row)}
      style={{ '--indent': row.indent } as CSSProperties}
      onClick={toggle}
      onKeyDown={onActivateKey(toggle)}
    >
      <i className={css.bar} aria-hidden="true" />
      <span className={css.chevron} aria-hidden="true">{row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      <span className={`${css.main} ${css.muted}`}><span className={css.summary}>{label}</span></span>
    </div>
  );
}

function ArchiveState({ row, onRetry }: { row: ThreadRow<Conversation>; onRetry?: (name: string) => void }) {
  // The layout draws this row while the read is in flight or after it failed.
  const failed = Boolean(onRetry);
  return (
    <div role="treeitem" tabIndex={-1} aria-level={row.level} aria-selected={false} data-row-kind="archive-state"
      className={childClasses(row)} style={{ '--indent': row.indent } as CSSProperties}>
      <i className={css.bar} aria-hidden="true" />
      <span className={`${css.main} ${css.note}`} role="status">
        {failed ? (
          <span>
            Couldn’t load archived conversations.{' '}
            <button type="button" className={css.summary} onClick={(event) => { event.stopPropagation(); onRetry!(row.conv.name); }}>Retry</button>
          </span>
        ) : <span>Loading archived conversations…</span>}
      </span>
    </div>
  );
}

function ArchivedRow({ row, isSelected, onOpen }: { row: ThreadRow<Conversation>; isSelected: boolean; onOpen?: (conv: Conversation) => void }) {
  const now = useNow(60_000);
  const rowRef = useRef<HTMLDivElement>(null);
  const status = resolveConversationStatus({ ...row.conv, isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false, nowMs: now.getTime() });
  const open = () => {
    if (onOpen) onOpen(row.conv);
    else window.location.assign(`/conv/${row.conv.id}`);
  };
  return (
    <div
      role="treeitem"
      tabIndex={0}
      aria-level={row.level}
      aria-selected={isSelected}
      aria-label={conversationRowName(row, status)}
      ref={rowRef}
      data-row-kind="archived"
      data-conversation-name={row.conv.name}
      className={`${childClasses(row)} ${isSelected ? css.selected : ''}`}
      style={{ '--indent': row.indent } as CSSProperties}
      onClick={open}
      onKeyDown={(event) => {
        onActivateKey(open)(event);
        if (event.target === event.currentTarget && event.key === 'i') toggleDetailsCard(row.conv.name, rowRef.current);
      }}
    >
      <i className={css.bar} aria-hidden="true" />
      <span className={css.mark}>
        <Archive size={11} aria-hidden="true" data-testid="archived-mark" />
        <span className="sr-only">Archived</span>
      </span>
      <ConversationRowContent row={row} status={status} now={now}
        onTitleHover={(resting) => (resting ? detailsHoverStart(row.conv.name, rowRef.current) : detailsHoverEnd())} />
    </div>
  );
}

export function ConversationThreadRowImpl({
  row,
  section,
  onSelectConversation,
  onToggleArchived,
  onRetryArchived,
  onOpenArchived,
  ...rest
}: ConversationThreadRowProps) {
  const family = `${row.familyStart ? css.familyStart : ''} ${row.familyEnd ? css.familyEnd : ''}`;
  return (
    <div data-section={section} role="presentation" className={family}>
      {row.kind === 'archive-line' ? <ArchiveLine row={row} onToggle={onToggleArchived} />
        : row.kind === 'archive-state' ? <ArchiveState row={row} onRetry={onRetryArchived} />
          : row.kind === 'archived' ? <ArchivedRow row={row} isSelected={rest.isSelected} onOpen={onOpenArchived} />
            : <ConversationRow row={row} onSelect={onSelectConversation} {...rest} />}
    </div>
  );
}

function shallowEqual(a: object, b: object): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function threadRowPropsEqual(a: ConversationThreadRowProps, b: ConversationThreadRowProps): boolean {
  const { row: rowA, ...restA } = a;
  const { row: rowB, ...restB } = b;
  return shallowEqual(rowA, rowB) && shallowEqual(restA, restB);
}
