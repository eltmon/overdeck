/**
 * PAN-7143 WI-3: a new conversation's first message renders from the browser's
 * record as a user row with a status line, Copy and (once it will not arrive by
 * itself) Discard, and no send or edit controls.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage, FirstMessageStatus } from '../../chat-types';
import { UserMessageRow } from '../messageRows';
import { readFirstMessage, rememberFirstMessage, resetFirstMessages } from '../../../../lib/firstMessage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const TEXT = 'First line of the prompt\nSecond line\nThird line';

function firstMessage(status: FirstMessageStatus, text = TEXT): ChatMessage {
  return {
    id: 'optimistic-first-conv-a',
    role: 'user',
    text,
    createdAt: '2026-12-23T10:00:00.000Z',
    deliveryState: 'first-message',
    firstMessage: { conversationName: 'conv-a', status },
  };
}

function renderRow(message: ChatMessage) {
  return render(
    <UserMessageRow
      message={message}
      bookmarkable
      citeConversationName="conv-a"
      sendNowConversationName="conv-a"
      editFromHereConversationName="conv-a"
    />,
  );
}

const LABELS: Record<FirstMessageStatus, string> = {
  starting: 'Sends when the session starts',
  waiting: 'Not in the transcript yet',
  unsent: "Not submitted. Check the agent's terminal",
  failed: 'The session failed to start',
  missing: 'Not in the transcript',
};

describe('FirstMessageRow (PAN-7143)', () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    resetFirstMessages();
    writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    resetFirstMessages();
  });

  it('renders every line of the text inside the userMessageText element, line breaks kept', () => {
    const { container } = renderRow(firstMessage('starting'));
    const row = screen.getByTestId('first-message-row');
    const textElement = row.querySelector('.userMessageText') ?? row.querySelector('[class*="userMessageText"]');
    expect(textElement).not.toBeNull();
    const rendered = (textElement as HTMLElement).innerHTML;
    expect(textElement!.textContent).toContain('First line of the prompt');
    expect(textElement!.textContent).toContain('Second line');
    expect(textElement!.textContent).toContain('Third line');
    // Each line break survives, as a <br> or as a newline the pre-wrap style keeps.
    const breaks = (rendered.match(/<br\s*\/?>/g) ?? []).length + ((textElement!.textContent ?? '').match(/\n/g) ?? []).length;
    expect(breaks).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain('Sending…');
  });

  it.each(['starting', 'waiting'] as const)('status %s shows its label and Copy, no Discard', (status) => {
    renderRow(firstMessage(status));
    const row = screen.getByTestId('first-message-row');
    expect(within(row).getByText(LABELS[status], { exact: false })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Discard' })).toBeNull();
  });

  it.each(['unsent', 'failed', 'missing'] as const)('status %s shows its label, Copy and Discard', (status) => {
    renderRow(firstMessage(status));
    const row = screen.getByTestId('first-message-row');
    expect(within(row).getByText(LABELS[status], { exact: false })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Discard' })).toBeInTheDocument();
  });

  it('Copy writes the whole text to the clipboard', async () => {
    renderRow(firstMessage('starting'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    });
    expect(writeText).toHaveBeenCalledWith(TEXT);
  });

  it('Discard removes the stored record', () => {
    rememberFirstMessage({ name: 'conv-a' }, { text: TEXT });
    expect(readFirstMessage('conv-a')).not.toBeNull();
    renderRow(firstMessage('failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(readFirstMessage('conv-a')).toBeNull();
  });

  it('shows no Sending…, Resend, Send now, bookmark or Edit from here control', () => {
    const { container } = renderRow(firstMessage('waiting'));
    const row = screen.getByTestId('first-message-row');
    expect(container.textContent).not.toMatch(/Sending…|Resend|Send now|Edit from here/);
    expect(within(row).queryByRole('button', { name: /resend|send now|edit from here|bookmark/i })).toBeNull();
    expect(container.querySelector('[aria-label*="ookmark"]')).toBeNull();
  });
});
