/** PAN-7651: the row's line for a broken connection to Claude, and Continue. */
import type { ConnectionBreakEntry } from '@overdeck/contracts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/composerSend', async (original) => ({ ...(await original<object>()), sendConversationMessage: vi.fn(async () => null) }));

import { MessageSendError, sendConversationMessage } from '../../../lib/composerSend';
import { publishConnectionBreaks } from '../../../lib/useConnectionBreak';
import { CONTINUE_MESSAGE } from '../ConnectionBreakNote';
import type { Conversation } from '../conversation-types';
import { resolveConversationStatus } from '../conversationStatus';
import { ConversationRowContent } from '../ConversationRowContent';

const NOW = new Date('2026-12-29T12:00:00Z');
const send = vi.mocked(sendConversationMessage);

function publish(state: ConnectionBreakEntry['state'], since = '2026-12-29T11:59:00.000Z'): void {
  act(() => publishConnectionBreaks({ entries: [{
    session: 'conv-talk', id: 'talk', kind: 'conversation', label: 'Talk', issueId: null, role: null, since, tries: 0, state, reason: null,
  }] }));
}

function draw(extra: Partial<Conversation> = {}, props: { kind?: string; density?: 'phone'; onClick?: () => void } = {}) {
  const conv = {
    id: 7, name: 'talk', title: 'Talk', tmuxSession: 'conv-talk', status: 'active', cwd: '/p', issueId: null, createdAt: '2026-12-29T10:00:00Z',
    endedAt: null, lastAttachedAt: null, lastActivityAt: null, sessionAlive: true, harness: 'claude-code', model: 'claude-opus-5-5', ...extra,
  } as Conversation;
  const status = resolveConversationStatus({ ...conv, isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false, nowMs: NOW.getTime() });
  const row = { key: 'conv-7', kind: props.kind ?? 'member', conv, level: 1, indent: 0, expanded: null, lead: 'none', parentId: null, parentTitle: null, summary: '' } as never;
  return render(<div onClick={props.onClick}><ConversationRowContent row={row} status={status} now={NOW} density={props.density} /></div>);
}

beforeEach(() => { send.mockReset().mockResolvedValue(null); });
afterEach(() => { cleanup(); act(() => publishConnectionBreaks({ entries: [] })); });

describe('ConnectionBreakNote', () => {
  it('says that a session goes on by itself, as visible text and without a button', () => {
    publish('continuing');
    draw();
    expect(screen.getByText('Connection to Claude broke, goes on by itself')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });

  it('says it on a lane row too', () => {
    publish('continuing');
    draw({ laneKey: 'lane-1', laneRole: 'builder' } as Partial<Conversation>, { kind: 'lane' });
    expect(screen.getByText('Connection to Claude broke, goes on by itself')).toBeVisible();
  });

  it.each(['operator', 'gave-up'] as const)('sends one message for one or two presses on Continue (%s), and does not open the row', (state) => {
    publish(state);
    const onClick = vi.fn();
    draw({}, { onClick });
    const button = screen.getByRole('button', { name: 'Continue' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]!.slice(0, 2)).toEqual(['talk', CONTINUE_MESSAGE]);
    expect(button).toBeDisabled();
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not offer Continue again while nobody knows whether the message arrived', async () => {
    publish('operator');
    draw();
    send.mockRejectedValue(new MessageSendError('no answer', {}));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Not known whether it arrived');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('offers Continue again after a new break, and says when the message was not sent', async () => {
    publish('operator');
    draw();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    publish('operator', '2026-12-29T12:00:30.000Z');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    send.mockRejectedValue(new MessageSendError('refused', { status: 409, deliveryUnknown: false }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  it('shows the text without a button on the phone', () => {
    publish('operator');
    draw({}, { density: 'phone' });
    expect(screen.getByText('Connection to Claude broke')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });

  it('shows nothing for a session of another machine, or once the break is over', () => {
    publish('operator');
    const { unmount } = draw({ origin: 'linked' } as Partial<Conversation>);
    expect(screen.queryByText(/Connection to Claude/)).toBeNull();
    unmount();
    draw();
    act(() => publishConnectionBreaks({ entries: [] }));
    expect(screen.queryByText(/Connection to Claude/)).toBeNull();
  });
});
