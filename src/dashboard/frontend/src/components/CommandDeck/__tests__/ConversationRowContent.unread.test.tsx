/** PAN-7135 WI-5: the unread mark on a conversation row. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../conversation-types';
import type { ThreadRow } from '../conversation-thread';
import { resolveConversationStatus } from '../conversationStatus';
import { ConversationRowContent, type ConversationRowContentProps } from '../ConversationRowContent';
import css from '../styles/conversation-thread.module.css';
import { threadRowOf } from './threadRowFixture';

const NOW = new Date('2026-12-23T12:00:00Z');

function draw(conv: Partial<Conversation>, row: Partial<ThreadRow<Conversation>> = {}, props: Partial<ConversationRowContentProps> = {}) {
  const full: Conversation = {
    id: 7, name: 'conv-seven', title: 'Build the export queue', tmuxSession: 'conv-seven', status: 'ended', cwd: '/p', issueId: null,
    createdAt: '2026-12-23T10:00:00Z', endedAt: null, lastAttachedAt: null, lastActivityAt: '2026-12-23T11:00:00Z', sessionAlive: false, ...conv,
  };
  const status = resolveConversationStatus({ ...full, isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false, nowMs: NOW.getTime() });
  return render(<ConversationRowContent row={threadRowOf(full, row)} status={status} now={NOW} {...props} />).container;
}

describe('the unread mark (PAN-7135)', () => {
  it.each([
    ['member', 'list'], ['member', 'phone'], ['branch', 'list'], ['branch', 'phone'],
  ] as const)('a %s row at %s density: the mark, its hidden text, then the strong title', (kind, density) => {
    const container = draw({ unread: true }, { kind }, { density });
    const mark = screen.getByTestId('unread-mark');
    expect(mark).toHaveTextContent('Unread');
    expect(mark).toHaveAttribute('title', 'Unread');
    expect(mark.nextElementSibling).toBe(screen.getByTestId('conversation-title'));
    expect(container.firstElementChild).toHaveClass(css.isUnread!);
  });

  it.each([
    ['a read row', { unread: false }, { kind: 'member' }],
    ['a row from a server without the field', {}, { kind: 'member' }],
    ['a lane', { unread: true, laneKey: 'ui', laneRole: 'builder' }, { kind: 'lane' }],
    ['an archived row', { unread: true }, { kind: 'archived' }],
  ] as const)('%s has none', (_name, conv, row) => {
    const container = draw(conv, row);
    expect(screen.queryByTestId('unread-mark')).toBeNull();
    expect(container.firstElementChild).not.toHaveClass(css.isUnread!);
  });

  it('is not drawn while the rename input replaces the title', () => {
    draw({ unread: true }, {}, { titleSlot: <input aria-label="Rename" /> });
    expect(screen.getByLabelText('Rename')).toBeInTheDocument();
    expect(screen.queryByTestId('unread-mark')).toBeNull();
  });

  it('a closed member with news inside: the inside mark, and no strong title', () => {
    const container = draw({ unread: false }, { unreadInside: true });
    expect(screen.getByTestId('unread-inside-mark')).toHaveTextContent('Unread conversation inside');
    expect(screen.queryByTestId('unread-mark')).toBeNull();
    expect(container.firstElementChild).not.toHaveClass(css.isUnread!);
  });

  it('a member that is unread itself draws one mark, its own', () => {
    draw({ unread: true }, { unreadInside: true });
    expect(screen.getByTestId('unread-mark')).toBeInTheDocument();
    expect(screen.queryByTestId('unread-inside-mark')).toBeNull();
  });
});
