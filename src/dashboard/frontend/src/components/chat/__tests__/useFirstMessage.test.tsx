/** PAN-8169 WI-4: the server's kept row replaces the browser's copy of a first message. */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { readFirstMessage, rememberFirstMessage, resetFirstMessages } from '../../../lib/firstMessage';
import type { ScheduledMessage } from '../chat-types';
import { useFirstMessage } from '../useFirstMessage';

const waiting = {
  name: 'fresh', createdAt: new Date().toISOString(), sessionAlive: false, endedAt: null, spawnError: null,
  startWait: { state: 'working', line: 'Installing Claude Code', action: null },
} as Conversation;
const row = (text: string) => ({ text, status: 'pending', resetSource: 'start' }) as ScheduledMessage;

function show(conversation: Conversation, kept: { messages: ScheduledMessage[]; awaitingStart: boolean }) {
  return renderHook((props: { conversation: Conversation; kept: typeof kept }) =>
    useFirstMessage(props.conversation, [], { hasOlder: false, readPending: false, kept: props.kept }), { initialProps: { conversation, kept } });
}

beforeEach(() => {
  localStorage.clear();
  resetFirstMessages();
  rememberFirstMessage({ name: 'fresh' }, { text: 'fix the login page' });
});

describe('useFirstMessage while the conversation waits', () => {
  it('shows the copy until the queue is loaded, then leaves the text to its kept row', () => {
    const { result, rerender } = show(waiting, { messages: [], awaitingStart: false });
    expect(result.current).toMatchObject({ text: 'fix the login page', firstMessage: { status: 'starting' } });
    rerender({ conversation: waiting, kept: { messages: [row('fix the login page')], awaitingStart: true } });
    expect(result.current).toBeNull();
    expect(readFirstMessage('fresh')).not.toBeNull();
  });

  it('shows the copy again between the start and the first transcript', () => {
    const { result, rerender } = show(waiting, { messages: [row('fix the login page')], awaitingStart: true });
    // The page still has the old conversation row, but the queue says that the start is over.
    rerender({ conversation: waiting, kept: { messages: [], awaitingStart: false } });
    expect(result.current?.text).toBe('fix the login page');
  });

  it.each([
    ['cancelled', []],
    ['changed', [row('fix the sign-up page')]],
  ])('forgets the copy of a first message that was %s', (_case, messages) => {
    const { result } = show(waiting, { messages, awaitingStart: true });
    expect(result.current).toBeNull();
    expect(readFirstMessage('fresh')).toBeNull();
  });

  it('does not say that the session failed while the conversation waits', () => {
    const { result } = show({ ...waiting, spawnError: 'node-pty: posix_spawnp failed' }, { messages: [], awaitingStart: false });
    expect(result.current?.firstMessage?.status).toBe('starting');
  });
});
