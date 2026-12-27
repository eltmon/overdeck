/** PAN-7670 WI-4: the count of new answers on a conversation row. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../conversation-types';
import type { ThreadRow } from '../conversation-thread';
import { resolveConversationStatus } from '../conversationStatus';
import { ConversationRowContent, type ConversationRowContentProps } from '../ConversationRowContent';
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

const itemsOf = (container: HTMLElement) => [...container.querySelectorAll('[data-meta]')].map((item) => item.getAttribute('data-meta'));
const textOf = (container: HTMLElement) => container.querySelector('[data-meta="new-answers"]')?.textContent ?? null;

describe('the count of new answers (PAN-7670)', () => {
  it.each([
    [1, 'list', '1 new answer'], [3, 'list', '3 new answers'], [3, 'phone', '3 new answers'], [0, 'list', null], [undefined, 'list', null],
  ] as const)('%s at %s density: %s', (newAnswerCount, density, text) => {
    expect(textOf(draw({ newAnswerCount }, {}, { density }))).toBe(text);
  });

  it('is the first item, also before Latest', () => {
    expect(itemsOf(draw({ newAnswerCount: 2 }, { latest: true })).slice(0, 2)).toEqual(['new-answers', 'latest']);
  });

  it.each([
    ['an archived row', {}, { kind: 'archived' }, {}],
    ['a lane', { laneKey: 'ui', laneRole: 'builder' }, { kind: 'lane' }, {}],
    ['a row that is archiving', {}, {}, { leaving: 'archive' }],
  ] as const)('%s has none', (_name, conv, row, props) => {
    draw({ newAnswerCount: 2, ...conv }, row, props);
    expect(screen.queryByText('2 new answers')).toBeNull();
  });
});
