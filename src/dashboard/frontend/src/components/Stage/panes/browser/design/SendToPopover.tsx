/**
 * The Send-to popover (PAN-6041, SPEC `send.popover`, PRD §5.8, FR-2). Lists where a note source
 * can go: conversations of the owner's scope, the scope's issue agents, a new conversation, and
 * "Attach to the composer instead". Arrow keys move the active row, Enter picks it, Esc closes.
 *
 * It imports nothing browser-specific, so the diff review notes bar reuses it.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';

import { fetchConversations } from '../../../../CommandDeck/ConversationList';
import { useCreateConversation } from '../../../../frame/deck/useCreateConversation';
import { attachNotes, type NoteDeliveryContext, type NoteSource, sendNotes, type SendTarget } from '../../../../../lib/noteDelivery';
import { buildSendTargets, type NoteOwner, type SendTargetRow } from '../../../../../lib/noteSendTargets';
import { useNow } from '../../../../../hooks/useNow';
import { selectAgents, useDashboardStore } from '../../../../../lib/store';
import styles from './SendToPopover.module.css';

/** D-10: why "Attach to the composer instead" is off. */
export const NO_ATTACH_TARGET_TITLE = 'Open a conversation in this workspace to attach notes to its composer.';

const POPOVER_WIDTH = 320;

export interface SendToPopoverProps {
  readonly source: NoteSource;
  readonly owner: NoteOwner;
  readonly deckKey: string | null;
  readonly attachTarget: { readonly name: string; readonly title: string } | null;
  readonly anchor: DOMRect | null;
  readonly onClose: () => void;
}

interface Item {
  readonly key: string;
  readonly row: SendTargetRow | null;
  readonly target: SendTarget;
}

function position(anchor: DOMRect | null): React.CSSProperties {
  if (!anchor) return { left: '50%', top: '20%', transform: 'translateX(-50%)' };
  const left = Math.max(8, Math.min(anchor.right - POPOVER_WIDTH, window.innerWidth - POPOVER_WIDTH - 8));
  // Above the anchor (the tray's foot), or below it when there is more room there (a diff bar).
  if (anchor.top < window.innerHeight - anchor.bottom) return { left, top: anchor.bottom + 6 };
  return { left, bottom: Math.max(8, window.innerHeight - anchor.top + 6) };
}

function TargetRow({ item, active, onPick, onHover }: { item: Item; active: boolean; onPick: () => void; onHover: () => void }) {
  const { row } = item;
  return (
    <button
      type="button"
      role="menuitem"
      className={`${styles.row}${active ? ` ${styles.active}` : ''}`}
      data-active={active || undefined}
      onClick={onPick}
      onMouseEnter={onHover}
    >
      {row ? (
        <>
          <span className={`${styles.dot}${row.live ? ` ${styles.live}` : ''}`} aria-hidden="true" />
          <span className={`${styles.label}${row.kind === 'agent' ? ' font-mono' : ''}`}>{row.label}</span>
          <span className={`${styles.state}${row.live ? ` ${styles.stateLive}` : ''}`}>{row.state}</span>
        </>
      ) : (
        <>
          <Plus size={13} aria-hidden="true" className="text-muted-foreground" />
          <span className={styles.label}>New conversation</span>
        </>
      )}
    </button>
  );
}

export function SendToPopover({ source, owner, deckKey, attachTarget, anchor, onClose }: SendToPopoverProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const { data: conversations = [] } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations });
  const agents = useDashboardStore(selectAgents);
  const { create } = useCreateConversation(deckKey);
  // The "starting" grace is minutes long, so a 10 s clock is fine.
  const now = useNow(10_000);

  const targets = buildSendTargets(owner, conversations, agents, now.getTime());
  const issueId = owner.kind === 'issue' ? owner.issueId : null;
  const items: Item[] = [
    ...targets.conversations.map((row): Item => ({ key: `c:${row.id}`, row, target: { kind: 'conversation', name: row.id, title: row.label } })),
    ...targets.agents.map((row): Item => ({ key: `a:${row.id}`, row, target: { kind: 'agent', agentId: row.id, label: row.label } })),
    { key: 'new', row: null, target: { kind: 'new-conversation', deckKey, issueId } },
  ];
  const context: NoteDeliveryContext = {
    deckKey,
    createConversation: (projectKey, message, extras) => create(projectKey, undefined, message, undefined, extras),
  };
  const count = source.noteIds.length;

  const pick = (item: Item) => {
    onClose();
    void sendNotes(source, item.target, context);
  };
  const attach = () => {
    if (!attachTarget) return;
    onClose();
    void attachNotes(source, attachTarget, context);
  };

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => (index + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => (index - 1 + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = items[Math.min(active, items.length - 1)];
      if (item) pick(item);
    }
  };

  const conversationItems = items.filter((item) => item.target.kind === 'conversation');
  const agentItems = items.filter((item) => item.target.kind === 'agent');
  const newItem = items[items.length - 1]!;
  const rowFor = (item: Item) => (
    <TargetRow key={item.key} item={item} active={items.indexOf(item) === active} onPick={() => pick(item)} onHover={() => setActive(items.indexOf(item))} />
  );

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Send notes"
      tabIndex={-1}
      className={styles.popover}
      style={position(anchor)}
      onKeyDown={onKeyDown}
    >
      <p className={styles.title}>{count === 1 ? 'Send 1 note to' : `Send ${count} notes to`}</p>
      <p className={styles.sub}>
        Agents working on <span className="font-mono">{targets.scopeLabel}</span>
      </p>
      <p className={styles.eyebrow}>Conversations</p>
      {conversationItems.map(rowFor)}
      {targets.emptyConversationsText ? <p className={styles.empty}>{targets.emptyConversationsText}</p> : null}
      {owner.kind === 'floating' ? null : (
        <>
          <p className={styles.eyebrow}>Issue agents</p>
          {agentItems.length > 0 ? agentItems.map(rowFor) : <p className={styles.empty}>No running agents.</p>}
        </>
      )}
      <div className={styles.separator} role="separator" />
      {rowFor(newItem)}
      <div className={styles.foot}>
        <button
          type="button"
          className={styles.link}
          disabled={!attachTarget}
          title={attachTarget ? undefined : NO_ATTACH_TARGET_TITLE}
          onClick={attach}
        >
          Attach to the composer instead
        </button>
      </div>
    </div>
  );
}
