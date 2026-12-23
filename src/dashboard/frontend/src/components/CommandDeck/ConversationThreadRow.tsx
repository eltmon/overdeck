/**
 * PAN-7110 WI-7: the list's wrapper of one ThreadRow. It carries the row's
 * section and family padding, and draws the ConversationRow.
 *
 * ConversationList wraps it as `memo(ConversationThreadRowImpl,
 * threadRowPropsEqual)`. The comparison is shallow over every key of `row`
 * and of the other props, never a hand-written field list: a forgotten field
 * would leave a stale line after a poll.
 */
import type { ComponentProps } from 'react';
import type { Conversation } from './conversation-types';
import type { ThreadRow } from './conversation-thread';
import type { ConversationSectionId } from './conversation-triage';
import { ConversationRow } from './ConversationRow';
import css from './styles/conversation-thread.module.css';

type RowProps = ComponentProps<typeof ConversationRow>;

export interface ConversationThreadRowProps extends Omit<RowProps, 'row' | 'onSelect'> {
  row: ThreadRow<Conversation>;
  /** PAN-4639: which section the row's group renders in (D6). */
  section: ConversationSectionId;
  onSelectConversation: (name: string) => void;
}

export function ConversationThreadRowImpl({ row, section, onSelectConversation, ...rest }: ConversationThreadRowProps) {
  const family = `${row.familyStart ? css.familyStart : ''} ${row.familyEnd ? css.familyEnd : ''}`;
  return (
    <div data-section={section} role="presentation" className={family}>
      <ConversationRow row={row} onSelect={onSelectConversation} {...rest} />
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
